import { createHash, randomBytes } from 'node:crypto'
import express from 'express'
import { OAuth2Client } from 'google-auth-library'
import QRCode from 'qrcode'
import {
    PasswordBusy, checkPassword, createCrypto, equalToken, hashPassword, isToken,
    newTotpSecret, token, totpStep, totpUrl, validPassword,
} from './identity-crypto.js'
import {
    enrollmentView, html, inviteView, loginView, mfaView, recoveryView, securityView,
} from './identity-views.js'
import { audit, revokeIdentityGrants, transaction } from './oauth.js'

const browserCookies = {
    session: '__Host-wa-user',
    csrf: '__Host-wa-csrf',
    invite: '__Host-wa-invite',
    next: '__Host-wa-next',
    challenge: '__Host-wa-mfa',
}
const cookies = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' }
const minute = 60 * 1000
const recentWindow = 15 * minute
const sessionAge = 14 * 24 * 60 * minute
const csrfSymbol = Symbol('csrf-token')

function readCookie(req, name) {
    const matches = String(req.headers.cookie ?? '').split(';')
        .map(part => part.trim()).filter(part => part.startsWith(name + '='))
    if (matches.length === 1) return matches[0].slice(name.length + 1)
}

export function safeNext(value) {
    if (typeof value !== 'string' || value.length > 1024 || !/^\/(?!\/)/.test(value) ||
        /[\\\u0000-\u0020\u007f]/.test(value)) return '/'
    const parsed = new URL(value, 'https://whatsapp.invalid')
    if (parsed.origin !== 'https://whatsapp.invalid' || parsed.pathname.startsWith('//')) return '/'
    return parsed.pathname + parsed.search + parsed.hash
}

function normalizeEmail(value) {
    const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
    return email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z0-9-]+$/.test(email)
        ? email : null
}

export function createIdentity({ pool, origin, secret, googleClientId, googleClientSecret, render }) {
    const site = new URL(origin)
    if (site.protocol !== 'https:' || site.origin !== origin) {
        throw new Error('Configura el origen HTTPS canónico para la identidad.')
    }
    if (Boolean(googleClientId) !== Boolean(googleClientSecret)) {
        throw new Error('Configura juntas las dos credenciales de Google.')
    }
    const redirectUri = origin + '/auth/google/callback'
    const google = googleClientId ? new OAuth2Client(googleClientId, googleClientSecret, redirectUri) : null
    const crypto = createCrypto(secret)
    const router = express.Router()
    router.use(['/login', '/invite', '/security', '/auth/google', '/logout'], (_req, res, next) => {
        res.set('Cache-Control', 'no-store')
        res.set('Pragma', 'no-cache')
        res.set('Referrer-Policy', 'same-origin')
        next()
    })
    const parse = express.urlencoded({ limit: '8kb', extended: false, inflate: false, parameterLimit: 12 })

    function getToken(req, name) {
        const value = readCookie(req, browserCookies[name])
        return isToken(value) ? value : null
    }

    function csrf(req, res) {
        if (req[csrfSymbol]) return req[csrfSymbol]
        const existing = getToken(req, 'csrf')
        if (existing) return existing
        const fresh = token()
        req[csrfSymbol] = fresh
        res.cookie(browserCookies.csrf, fresh, { ...cookies, maxAge: 24 * 60 * minute })
        return fresh
    }

    function verifyCsrf(req) {
        return req.headers.origin === origin && equalToken(getToken(req, 'csrf'), req.body?.csrf)
    }

    function page(res, title, body, status = 200) {
        return res.status(status).type('html').send(render(title, body))
    }

    function errorPage(res, status, message) {
        return page(res, 'Acceso', '<section class="card"><h1>Acceso</h1><p role="alert">' +
            html(message) + '</p><p><a href="/login">Volver a iniciar sesión</a></p></section>', status)
    }

    function post(path, handler) {
        router.post(path, parse, (req, res, next) => {
            if (!verifyCsrf(req)) return errorPage(res, 403, 'Abre el formulario de nuevo en el mismo navegador.')
            next()
        }, async (req, res, next) => {
            try {
                await handler(req, res)
            } catch (error) {
                if (error instanceof PasswordBusy) {
                    res.set('Retry-After', '3')
                    return errorPage(res, 503, 'El acceso está ocupado. Espera unos segundos y vuelve a intentarlo.')
                }
                next(error)
            }
        })
    }

    function rememberNext(req, res, raw) {
        if (typeof raw !== 'string') return nextPath(req)
        const path = safeNext(raw)
        const payload = JSON.stringify({ path, expires: Date.now() + recentWindow })
        res.cookie(browserCookies.next, crypto.seal('return-path', payload), { ...cookies, maxAge: recentWindow })
        return path
    }

    function nextPath(req) {
        const value = readCookie(req, browserCookies.next)
        if (!value || value.length > 2048) return '/'
        try {
            const payload = JSON.parse(crypto.open('return-path', value))
            return payload.expires > Date.now() ? safeNext(payload.path) : '/'
        } catch {
            return '/'
        }
    }

    function sessionKey(req) {
        const value = getToken(req, 'session')
        return value ? crypto.digest('session', value) : null
    }

    async function session(req, db = pool) {
        const key = sessionKey(req)
        if (!key) return null
        const { rows } = await db.query(`
            SELECT u.id, u.email, u.is_admin AS "isAdmin", u.password_hash,
                u.google_subject, u.totp_secret, s.created_at
            FROM wa_identity.sessions s JOIN wa_identity.users u ON u.id=s.user_id
            WHERE s.token=$1 AND s.expires_at>now() AND u.disabled_at IS NULL
        `, [key])
        return rows[0] ?? null
    }

    async function user(req, db = pool) {
        const active = await session(req, db)
        return active ? { id: active.id, email: active.email, isAdmin: active.isAdmin } : null
    }

    function recent(active) {
        return active && Date.now() - active.created_at.getTime() < recentWindow
    }

    async function invite(email, isAdmin = false) {
        const address = normalizeEmail(email)
        if (!address) throw new Error('Correo electrónico no válido.')
        const code = token()
        const { rowCount } = await pool.query(`
            INSERT INTO wa_identity.invites (token,email,is_admin,expires_at)
            SELECT $1,$2,$3,now()+interval '48 hours'
            WHERE NOT EXISTS (SELECT FROM wa_identity.users WHERE email=$2)
            ON CONFLICT (email) DO UPDATE SET token=excluded.token,
                is_admin=excluded.is_admin,expires_at=excluded.expires_at
        `, [crypto.digest('invite', code), address, isAdmin === true])
        if (!rowCount) throw new Error('Ese correo ya tiene una cuenta.')
        return origin + '/invite?token=' + code
    }

    function invitationKey(req) {
        const value = getToken(req, 'invite')
        return value ? crypto.digest('invite', value) : null
    }

    async function pendingInvitation(key) {
        if (!key) return null
        const { rows } = await pool.query(`
            SELECT email FROM wa_identity.invites WHERE token=$1 AND expires_at>now()
        `, [key])
        return rows[0] ?? null
    }

    async function logout(req, res) {
        const key = sessionKey(req)
        if (key) await pool.query('DELETE FROM wa_identity.sessions WHERE token=$1', [key])
        for (const name of Object.values(browserCookies)) res.clearCookie(name, cookies)
    }

    async function allowed(req, res, kind, address, perAccount = 10) {
        const scope = kind + ':network:' + (req.ip ?? 'local')
        const limits = [{ key: crypto.digest('rate', scope), max: 100 }]
        if (address) limits.push({ key: crypto.digest('rate', kind + ':account:' + address), max: perAccount })
        for (const { key, max } of limits) {
            const { rows } = await pool.query(`
                INSERT INTO wa_identity.rate_limits (key,period,hits)
                VALUES ($1,date_bin('15 minutes',now(),TIMESTAMPTZ '2000-01-01'),1)
                ON CONFLICT (key,period) DO UPDATE SET hits=wa_identity.rate_limits.hits+1
                RETURNING hits
            `, [key])
            if (rows[0].hits <= max) continue
            res.set('Retry-After', '900')
            errorPage(res, 429, 'Hay demasiados intentos. Espera unos minutos antes de volver a probar.')
            return false
        }
        return true
    }

    async function issueSession(client, req, id) {
        const prior = sessionKey(req)
        if (prior) await client.query('DELETE FROM wa_identity.sessions WHERE token=$1', [prior])
        const value = token()
        await client.query(`
            INSERT INTO wa_identity.sessions (token,user_id,expires_at) VALUES ($1,$2,now()+interval '14 days')
        `, [crypto.digest('session', value), id])
        return value
    }

    function setSession(res, value) {
        res.cookie(browserCookies.session, value, { ...cookies, maxAge: sessionAge })
        for (const key of ['invite', 'next', 'challenge']) res.clearCookie(browserCookies[key], cookies)
    }

    function finishSession(res, value, next) {
        setSession(res, value)
        return res.redirect(303, safeNext(next))
    }

    async function lockUser(client, id) {
        const { rows } = await client.query(`
            SELECT id,email,password_hash,google_subject,totp_secret,totp_last_step
            FROM wa_identity.users WHERE id=$1 AND disabled_at IS NULL FOR UPDATE
        `, [id])
        return rows[0]
    }

    async function holdsRecentSession(client, req, id) {
        const { rowCount } = await client.query(`
            SELECT FROM wa_identity.sessions
            WHERE token=$1 AND user_id=$2 AND expires_at>now() AND created_at>now()-interval '15 minutes'
        `, [sessionKey(req), id])
        return Boolean(rowCount)
    }

    async function afterCredential(req, res, id, valid, next) {
        const result = await transaction(pool, async client => {
            const account = await lockUser(client, id)
            if (!account || !valid(account)) return null
            if (!account.totp_secret) return { session: await issueSession(client, req, id) }
            const challenge = token()
            await client.query(`
                INSERT INTO wa_identity.mfa_challenges (token,csrf_binding,next_path,user_id,expires_at)
                VALUES ($1,$2,$3,$4,now()+interval '10 minutes')
            `, [crypto.digest('mfa', challenge), crypto.digest('csrf', csrf(req, res)), next, id])
            return { challenge }
        })
        if (!result) return errorPage(res, 403, 'No se pudo iniciar sesión. Inténtalo de nuevo.')
        if (result.session) return finishSession(res, result.session, next)
        res.cookie(browserCookies.challenge, result.challenge, { ...cookies, maxAge: 10 * minute })
        return res.redirect(303, '/login/2fa')
    }

    async function activate(req, res, invitation, credentials, next) {
        const sessionToken = await transaction(pool, async client => {
            const result = await client.query(`
                SELECT email,is_admin FROM wa_identity.invites
                WHERE token=$1 AND expires_at>now() AND ($2::text IS NULL OR email=$2)
                FOR UPDATE
            `, [invitation, credentials.email ?? null])
            const invited = result.rows[0]
            if (!invited) return null
            const activation = await client.query(`
                INSERT INTO wa_identity.users (email,is_admin,password_hash,google_subject)
                VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id
            `, [invited.email, invited.is_admin, credentials.password ?? null, credentials.subject ?? null])
            if (!activation.rowCount) return null
            await client.query('DELETE FROM wa_identity.invites WHERE token=$1', [invitation])
            return issueSession(client, req, activation.rows[0].id)
        })
        if (!sessionToken) return errorPage(res, 403, 'La invitación ya no está disponible.')
        return finishSession(res, sessionToken, next)
    }

    router.get('/login', async (req, res) => {
        const next = rememberNext(req, res, req.query.next)
        if (await user(req)) return res.redirect(303, next)
        return page(res, 'Iniciar sesión', loginView(csrf(req, res), next, Boolean(google), Boolean(invitationKey(req))))
    })

    post('/login', async (req, res) => {
        const address = normalizeEmail(req.body?.email)
        const next = rememberNext(req, res, req.body?.next)
        if (!await allowed(req, res, 'login', address)) return
        const { rows } = await pool.query(`
            SELECT id,password_hash FROM wa_identity.users WHERE email=$1 AND disabled_at IS NULL
        `, [address])
        const account = rows[0]
        if (await checkPassword(req.body?.password, account?.password_hash)) {
            return afterCredential(req, res, account.id, locked => locked.password_hash === account.password_hash, next)
        }
        return page(res, 'Iniciar sesión', loginView(csrf(req, res), next, Boolean(google),
            Boolean(invitationKey(req)), 'El correo o la contraseña no coinciden.'), 401)
    })

    router.get('/invite', async (req, res) => {
        const next = rememberNext(req, res, req.query.next)
        const code = req.query.token
        if (code !== undefined) {
            if (!isToken(code) || !await pendingInvitation(crypto.digest('invite', code))) {
                return errorPage(res, 403, 'La invitación es incorrecta o ha caducado.')
            }
            res.cookie(browserCookies.invite, code, { ...cookies, maxAge: 30 * minute })
            return res.redirect(303, '/invite')
        }
        const invitation = await pendingInvitation(invitationKey(req))
        if (!invitation) return errorPage(res, 403, 'Abre de nuevo el enlace privado de tu invitación.')
        if (await user(req)) return errorPage(res, 409, 'Cierra la sesión activa antes de usar otra invitación.')
        return page(res, 'Activar mi cuenta', inviteView(csrf(req, res), next, invitation.email, Boolean(google)))
    })

    post('/invite', async (req, res) => {
        const key = invitationKey(req)
        const invitation = await pendingInvitation(key)
        if (!invitation) return errorPage(res, 403, 'La invitación es incorrecta o ha caducado.')
        if (await user(req)) return errorPage(res, 409, 'Cierra la sesión activa antes de usar otra invitación.')
        if (!await allowed(req, res, 'invite', invitation.email)) return
        const next = rememberNext(req, res, req.body?.next)
        if (!validPassword(req.body?.password)) {
            return page(res, 'Activar mi cuenta', inviteView(csrf(req, res), next, invitation.email,
                Boolean(google), 'Introduce una contraseña de al menos 12 caracteres.'), 400)
        }
        const password = await hashPassword(req.body.password)
        return activate(req, res, key, { password }, next)
    })

    router.get('/login/2fa', (req, res) => {
        if (!getToken(req, 'challenge')) return res.redirect(303, '/login')
        return page(res, 'Segundo factor', mfaView(csrf(req, res)))
    })

    post('/login/2fa', async (req, res) => {
        const code = getToken(req, 'challenge')
        if (!code) return res.redirect(303, '/login')
        const key = crypto.digest('mfa', code)
        const binding = crypto.digest('csrf', getToken(req, 'csrf'))
        const { rows } = await pool.query(`
            SELECT user_id,next_path FROM wa_identity.mfa_challenges
            WHERE token=$1 AND csrf_binding=$2 AND expires_at>now()
        `, [key, binding])
        const pending = rows[0]
        if (!pending) return errorPage(res, 403, 'La verificación ha caducado. Inicia sesión de nuevo.')
        if (!await allowed(req, res, 'mfa', pending.user_id)) return
        const result = await transaction(pool, async client => {
            const account = await lockUser(client, pending.user_id)
            if (!account?.totp_secret) return null
            // lockUser serializa la validación con otras sesiones y los cierres de emergencia.
            const challenge = await client.query(`
                SELECT 1 FROM wa_identity.mfa_challenges
                WHERE token=$1 AND csrf_binding=$2 AND user_id=$3 AND expires_at>clock_timestamp()
            `, [key, binding, account.id])
            if (!challenge.rowCount) return null
            const input = req.body?.code
            const step = totpStep(crypto.open('totp:' + account.id, account.totp_secret), input)
            if (step !== null && (account.totp_last_step === null || step > Number(account.totp_last_step))) {
                await client.query('UPDATE wa_identity.users SET totp_last_step=$1 WHERE id=$2', [step, account.id])
            } else if (typeof input === 'string' && /^[a-fA-F0-9]{8}-[a-fA-F0-9]{8}$/.test(input)) {
                const { rowCount } = await client.query(`
                    DELETE FROM wa_identity.recovery_codes WHERE user_id=$1 AND code=$2
                `, [account.id, crypto.digest('recovery:' + account.id, input.toLowerCase())])
                if (!rowCount) return null
            } else {
                return null
            }
            await client.query('DELETE FROM wa_identity.mfa_challenges WHERE token=$1', [key])
            return issueSession(client, req, account.id)
        })
        if (!result) return page(res, 'Segundo factor', mfaView(csrf(req, res), 'El código no es válido o ya se ha utilizado.'), 401)
        return finishSession(res, result, pending.next_path)
    })

    post('/logout', async (req, res) => {
        await logout(req, res)
        res.redirect(303, '/login')
    })

    post('/auth/google/start', async (req, res) => {
        if (!google) return errorPage(res, 404, 'El acceso con Google no está disponible.')
        if (!await allowed(req, res, 'google')) return
        const mode = req.body?.mode
        const next = mode === 'link' ? '/security' : rememberNext(req, res, req.body?.next)
        const state = token()
        const nonce = token()
        const verifier = token()
        let invitation = null
        let accountId = null
        if (mode === 'invite') {
            if (await user(req)) return errorPage(res, 409, 'Cierra la sesión activa antes de usar otra invitación.')
            invitation = invitationKey(req)
            if (!await pendingInvitation(invitation)) return errorPage(res, 403, 'La invitación ha caducado.')
        } else if (mode === 'link') {
            const active = await session(req)
            if (!recent(active) || active.google_subject) {
                return errorPage(res, 403, 'Vuelve a iniciar sesión antes de vincular Google.')
            }
            accountId = active.id
        }
        const saveFlow = db => db.query(`
            INSERT INTO wa_identity.google_flows
                (token,csrf_binding,next_path,pkce,nonce,invite_token,link_user_id,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '10 minutes')
        `, [crypto.digest('google', state), crypto.digest('csrf', csrf(req, res)), next,
            crypto.seal('google-pkce', verifier), nonce, invitation, accountId])
        if (accountId) {
            const saved = await transaction(pool, async client => {
                const locked = await lockUser(client, accountId)
                if (!locked || locked.google_subject || !await holdsRecentSession(client, req, accountId)) return false
                await saveFlow(client)
                return true
            })
            if (!saved) return errorPage(res, 403, 'Vuelve a iniciar sesión antes de vincular Google.')
        } else {
            await saveFlow(pool)
        }
        const location = new URL(google.generateAuthUrl({
            scope: ['openid', 'email'],
            prompt: 'select_account',
            state,
            code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        }))
        location.searchParams.set('nonce', nonce)
        return res.redirect(303, location.href)
    })

    router.get('/auth/google/callback', async (req, res) => {
        if (!google) return errorPage(res, 404, 'El acceso con Google no está disponible.')
        const { state, code } = req.query
        const binding = getToken(req, 'csrf')
        if (!isToken(state) || !binding || typeof code !== 'string' || code.length > 4096) {
            return errorPage(res, 403, 'La autenticación con Google no se completó.')
        }
        const { rows } = await pool.query(`
            DELETE FROM wa_identity.google_flows WHERE token=$1 AND csrf_binding=$2 AND expires_at>now() RETURNING *
        `, [crypto.digest('google', state), crypto.digest('csrf', binding)])
        const pending = rows[0]
        if (!pending) return errorPage(res, 403, 'La autenticación con Google ha caducado.')
        let claims
        try {
            const verifier = crypto.open('google-pkce', pending.pkce)
            const { tokens } = await google.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri })
            const verified = await google.verifyIdToken({ idToken: tokens.id_token, audience: googleClientId })
            claims = verified.getPayload()
        } catch {
            return errorPage(res, 403, 'Google no confirmó el acceso. Vuelve a intentarlo.')
        }
        const address = normalizeEmail(claims?.email)
        if (!address || claims.email_verified !== true || claims.nonce !== pending.nonce ||
            typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) {
            return errorPage(res, 403, 'Google no confirmó tu identidad.')
        }
        if (pending.invite_token) {
            if (await user(req)) return errorPage(res, 409, 'Cierra la sesión activa antes de usar otra invitación.')
            const invitation = await pendingInvitation(pending.invite_token)
            if (invitation?.email !== address) return errorPage(res, 403, 'Utiliza la cuenta de Google del correo invitado.')
            return activate(req, res, pending.invite_token, { email: address, subject: claims.sub }, pending.next_path)
        }
        if (pending.link_user_id) {
            const active = await session(req)
            if (!recent(active) || active.id !== pending.link_user_id || active.email !== address) {
                return errorPage(res, 403, 'Utiliza la cuenta de Google que coincide con tu correo en el panel.')
            }
            try {
                const linked = await transaction(pool, async client => {
                    const locked = await lockUser(client, active.id)
                    if (!locked || locked.google_subject || !await holdsRecentSession(client, req, active.id)) return false
                    await client.query('UPDATE wa_identity.users SET google_subject=$1 WHERE id=$2', [claims.sub, active.id])
                    return true
                })
                if (linked) return res.redirect(303, '/security')
            } catch (error) {
                if (error.code !== '23505') throw error
            }
            return errorPage(res, 409, 'No se pudo vincular esa cuenta de Google.')
        }
        const account = await pool.query(`
            SELECT id FROM wa_identity.users WHERE google_subject=$1 AND email=$2 AND disabled_at IS NULL
        `, [claims.sub, address])
        if (!account.rowCount) return errorPage(res, 403, 'Esa cuenta no tiene acceso. Usa tu enlace de invitación o vincula Google en el panel.')
        return afterCredential(req, res, account.rows[0].id, locked => locked.google_subject === claims.sub, pending.next_path)
    })

    async function connectedApps(db, id) {
        const { rows } = await db.query(`
            SELECT client_id, min(redirect_uri) AS redirect_uri FROM (
                SELECT g.client_id,g.redirect_uri FROM wa_control.oauth_grants g
                JOIN wa_control.links l ON l.profile=g.profile
                JOIN wa_identity.users owner ON owner.id=l.owner_id
                WHERE g.actor=$1 AND g.revoked_at IS NULL AND g.expires_at>now() AND l.revision=g.revision
                    AND l.enabled AND l.linked AND l.consent_at IS NOT NULL AND owner.disabled_at IS NULL
                UNION ALL
                SELECT payload->>'clientId',payload->'params'->>'redirectUri' FROM wa_control.oauth
                WHERE ticket_actor=$1 AND expires>now()
            ) connections GROUP BY client_id ORDER BY min(redirect_uri),client_id
        `, [id])
        return rows.map(({ client_id, redirect_uri }) => {
            const target = new URL(redirect_uri)
            return { id: client_id, callback: target.host + target.pathname }
        })
    }

    async function closeIdentity(db, id) {
        await db.query('DELETE FROM wa_identity.sessions WHERE user_id=$1', [id])
        await db.query('DELETE FROM wa_identity.mfa_challenges WHERE user_id=$1', [id])
        await db.query('DELETE FROM wa_identity.google_flows WHERE link_user_id=$1', [id])
        await revokeIdentityGrants(db, id)
    }

    async function showSecurity(req, res, active, message, status = 200) {
        if (!active) return res.redirect(303, '/login?next=%2Fsecurity')
        return page(res, 'Seguridad de mi cuenta', securityView({
            csrf: csrf(req, res),
            email: active.email,
            passwordSet: Boolean(active.password_hash),
            googleEnabled: Boolean(google),
            googleLinked: Boolean(active.google_subject),
            secondFactor: Boolean(active.totp_secret),
            recent: recent(active),
            apps: await connectedApps(pool, active.id),
            appClosed: req.query.revocada === 'yes',
            message,
        }), status)
    }

    router.get('/security', async (req, res) => showSecurity(req, res, await session(req)))
    post('/security/emergency', async (req, res) => {
        const active = await session(req)
        if (!active) return errorPage(res, 403, 'Vuelve a iniciar sesión para cerrar tus accesos.')
        if (req.body?.confirm !== 'yes') {
            return showSecurity(req, res, active, 'Confirma que quieres cerrar todas tus sesiones y aplicaciones.', 400)
        }
        const closed = await transaction(pool, async client => {
            if (!await lockUser(client, active.id) || (await session(req, client))?.id !== active.id) return false
            await closeIdentity(client, active.id)
            await audit(client, active.id, null, 'cierre de emergencia')
            return true
        })
        if (!closed) return errorPage(res, 403, 'Vuelve a iniciar sesión para cerrar tus accesos.')
        for (const name of Object.values(browserCookies)) res.clearCookie(name, cookies)
        res.clearCookie('__Host-wa-auth', cookies)
        return res.redirect(303, '/login')
    })

    post('/security/application', async (req, res) => {
        const active = await session(req)
        if (!active) return errorPage(res, 403, 'Vuelve a iniciar sesión para cerrar tus accesos.')
        const clientId = req.body?.client_id
        if (typeof clientId !== 'string' || !/^[a-f0-9-]{36}$/.test(clientId)) {
            return showSecurity(req, res, active, 'La aplicación no está disponible.', 400)
        }
        const closed = await transaction(pool, async client => {
            if (!await lockUser(client, active.id) || (await session(req, client))?.id !== active.id) return false
            const apps = await connectedApps(client, active.id)
            if (!apps.some(app => app.id === clientId)) return false
            await revokeIdentityGrants(client, active.id, clientId)
            await audit(client, active.id, null, 'revocar aplicación MCP')
            return true
        })
        if (!closed) return showSecurity(req, res, await session(req), 'La aplicación no está disponible.', 403)
        return res.redirect(303, '/security?revocada=yes')
    })

    post('/security/password', async (req, res) => {
        const active = await session(req)
        if (!recent(active)) return errorPage(res, 403, 'Vuelve a iniciar sesión antes de cambiar la contraseña.')
        if (!await allowed(req, res, 'change-password', active.id)) return
        if (!validPassword(req.body?.password)) {
            return showSecurity(req, res, active, 'Utiliza al menos 12 caracteres en la nueva contraseña.', 400)
        }
        if (active.password_hash && !await checkPassword(req.body?.current, active.password_hash)) {
            return showSecurity(req, res, active, 'La contraseña actual no coincide.', 401)
        }
        const password = await hashPassword(req.body.password)
        const result = await transaction(pool, async client => {
            const locked = await lockUser(client, active.id)
            if (!locked || locked.password_hash !== active.password_hash ||
                !await holdsRecentSession(client, req, active.id)) return null
            await client.query('UPDATE wa_identity.users SET password_hash=$1 WHERE id=$2', [password, active.id])
            await closeIdentity(client, active.id)
            return issueSession(client, req, active.id)
        })
        if (!result) return errorPage(res, 409, 'La contraseña ya cambió. Vuelve a iniciar sesión.')
        return finishSession(res, result, '/security')
    })

    async function showEnrollment(req, res, active, value, message, status = 200) {
        const qr = await QRCode.toDataURL(totpUrl(value, active.email), { width: 220, margin: 2 })
        return page(res, 'Configurar segundo factor', enrollmentView(csrf(req, res), value, qr, message), status)
    }

    post('/security/2fa/setup', async (req, res) => {
        const active = await session(req)
        if (!recent(active) || active.totp_secret) {
            return errorPage(res, 403, 'Vuelve a iniciar sesión antes de configurar el segundo factor.')
        }
        if (!await allowed(req, res, 'mfa-setup', active.id)) return
        const value = newTotpSecret()
        const key = sessionKey(req)
        const started = await transaction(pool, async client => {
            const locked = await lockUser(client, active.id)
            if (!locked || locked.totp_secret || !await holdsRecentSession(client, req, active.id)) return false
            await client.query('DELETE FROM wa_identity.mfa_enrollments WHERE session_token=$1', [key])
            await client.query(`
                INSERT INTO wa_identity.mfa_enrollments (session_token,secret,expires_at) VALUES ($1,$2,now()+interval '10 minutes')
            `, [key, crypto.seal('totp:' + active.id, value)])
            return true
        })
        if (!started) return errorPage(res, 403, 'Vuelve a iniciar sesión antes de configurar el segundo factor.')
        return showEnrollment(req, res, active, value)
    })

    post('/security/2fa/confirm', async (req, res) => {
        const active = await session(req)
        if (!recent(active) || active.totp_secret) {
            return errorPage(res, 403, 'Vuelve a iniciar sesión antes de configurar el segundo factor.')
        }
        if (!await allowed(req, res, 'mfa-confirm', active.id)) return
        const key = sessionKey(req)
        const response = await transaction(pool, async client => {
            const locked = await lockUser(client, active.id)
            if (!locked || locked.totp_secret || !await holdsRecentSession(client, req, active.id)) return null
            const { rows } = await client.query(`
                SELECT secret FROM wa_identity.mfa_enrollments
                WHERE session_token=$1 AND expires_at>now()
            `, [key])
            if (!rows[0]) return null
            const encrypted = rows[0].secret
            const value = crypto.open('totp:' + active.id, encrypted)
            const step = totpStep(value, req.body?.code)
            if (step === null) return { invalid: value }
            await client.query(`
                UPDATE wa_identity.users SET totp_secret=$1,totp_last_step=$2 WHERE id=$3
            `, [encrypted, step, active.id])
            await closeIdentity(client, active.id)
            const codes = []
            for (let i = 0; i < 8; i++) {
                const raw = randomBytes(8).toString('hex')
                const code = raw.slice(0, 8) + '-' + raw.slice(8)
                await client.query('INSERT INTO wa_identity.recovery_codes (user_id,code) VALUES ($1,$2)',
                    [active.id, crypto.digest('recovery:' + active.id, code)])
                codes.push(code)
            }
            return { codes, session: await issueSession(client, req, active.id) }
        })
        if (!response) return errorPage(res, 403, 'La configuración ha caducado. Iníciala de nuevo desde Seguridad.')
        if (response.invalid) return showEnrollment(req, res, active, response.invalid, 'El código no coincide.', 400)
        setSession(res, response.session)
        return page(res, 'Segundo factor activado', recoveryView(response.codes))
    })

    async function prune() {
        await pool.query(`
            DELETE FROM wa_identity.sessions WHERE expires_at<=now();
            DELETE FROM wa_identity.google_flows WHERE expires_at<=now();
            DELETE FROM wa_identity.invites WHERE expires_at<=now();
            DELETE FROM wa_identity.mfa_challenges WHERE expires_at<=now();
            DELETE FROM wa_identity.mfa_enrollments WHERE expires_at<=now();
            DELETE FROM wa_identity.rate_limits WHERE period<now()-interval '30 minutes';
            DELETE FROM wa_control.oauth_grants
                WHERE coalesce(revoked_at, expires_at)<now()-interval '90 days';
            DELETE FROM wa_control.oauth_client_revocations WHERE revoked_at<now()-interval '1 day';
        `)
    }

    return { router, user, invite, logout, csrf, verifyCsrf, prune }
}
