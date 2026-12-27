import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import express from 'express'
import { OAuth2Client } from 'google-auth-library'
import { Pool } from 'pg'
import { TOTP } from 'otpauth'
import { createIdentity, safeNext } from '../src/production/identity.js'
import { createCrypto, newTotpSecret, totpStep } from '../src/production/identity-crypto.js'

test('El retorno de identidad se limita al mismo origen', () => {
    for (const target of [undefined, 'https://other.invalid/', '//other.invalid/', '/\\other.invalid', '/..//other.invalid',
        '/\n/other.invalid', '/space here', { path: '/panel' }]) {
        assert.equal(safeNext(target), '/')
    }
    assert.equal(safeNext('/connect?ticket=unejemplo'), '/connect?ticket=unejemplo')
})

test('El cifrado de identidad separa propósitos y valida usos anteriores de TOTP', () => {
    const crypto = createCrypto('a'.repeat(32))
    const secret = newTotpSecret()
    const sealed = crypto.seal('account:1', secret)
    assert.equal(crypto.open('account:1', sealed), secret)
    assert.throws(() => crypto.open('account:2', sealed))
    assert.notDeepEqual(crypto.digest('session', 'token'), crypto.digest('invite', 'token'))
    const timestamp = 1_872_000_000_000
    const code = new TOTP({ secret }).generate({ timestamp })
    assert.equal(totpStep(secret, code, timestamp), timestamp / 30000)
    assert.equal(totpStep(secret, code, timestamp + 90000), null)
})

const database = process.env.WA_IDENTITY_TEST_DATABASE
test('Invitación, sesión web y segundo factor en PostgreSQL', { skip: !database }, async t => {
    const pool = new Pool({ connectionString: database })
    t.after(() => pool.end())
    const origin = 'https://wa.example.test'
    const clientId = 'fake.apps.googleusercontent.com'
    const identity = createIdentity({
        pool, origin, secret: 'k'.repeat(32), render: (_title, body) => body,
        googleClientId: clientId, googleClientSecret: 'fake',
    })
    let requestToGoogle
    let idClaims
    t.mock.method(OAuth2Client.prototype, 'getToken', async options => {
        assert.equal(options.redirect_uri, origin + '/auth/google/callback')
        assert.equal(createHash('sha256').update(options.codeVerifier).digest('base64url'),
            requestToGoogle.searchParams.get('code_challenge'))
        return { tokens: { id_token: 'prueba' } }
    })
    t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async options => {
        assert.equal(options.audience, clientId)
        assert.equal(options.idToken, 'prueba')
        return { getPayload: () => idClaims }
    })
    const app = express()
    app.use(identity.router)
    app.get('/who', async (req, res) => res.json(await identity.user(req)))
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => server.close(resolve)))
    const host = 'http://127.0.0.1:' + server.address().port
    const jar = new Map()
    async function request(path, fields, browserOrigin = origin) {
        const headers = { Cookie: [...jar].map(([key, value]) => key + '=' + value).join('; ') }
        if (fields) headers.Origin = browserOrigin
        const options = { method: fields ? 'POST' : 'GET', redirect: 'manual', headers }
        if (fields) options.body = new URLSearchParams({ csrf: jar.get('__Host-wa-csrf'), ...fields })
        const response = await fetch(host + path, options)
        for (const entry of response.headers.getSetCookie()) {
            const [cookie, valueAndParams] = entry.split('=')
            const value = valueAndParams.split(';')[0]
            assert.match(entry, /; Secure/)
            assert.match(entry, /; HttpOnly/)
            if (value) jar.set(cookie, value)
            else jar.delete(cookie)
        }
        return response
    }
    const email = 'prueba-' + randomUUID() + '@example.test'
    const password = 'Frase de prueba 1 con espacios'
    const obsolete = new URL(await identity.invite(email))
    const welcome = new URL(await identity.invite(email, true))
    assert.equal((await request(obsolete.pathname + obsolete.search)).status, 403)
    assert.equal((await request('/login?next=%2Fconnect%3Fticket%3Ddemo')).status, 200)
    let response = await request(welcome.pathname + welcome.search)
    assert.equal(response.headers.get('location'), '/invite')
    response = await request('/invite')
    assert.match(await response.text(), /name="next" value="\/connect\?ticket=demo"/)
    response = await request('/invite', { password, next: '/connect?ticket=demo' }, 'https://evil.example.test')
    assert.equal(response.status, 403)
    response = await request('/invite', { password, next: '/connect?ticket=demo' })
    assert.equal(response.headers.get('location'), '/connect?ticket=demo')
    const user = await (await request('/who')).json()
    assert.equal(user.email, email)
    assert.equal(user.isAdmin, true)
    assert.match(user.id, /^[0-9a-f-]{36}$/)
    response = await request('/security/2fa/setup', {})
    const enrollment = await response.text()
    assert.match(enrollment, /data:image\/png;base64/)
    const secret = enrollment.match(/<code>([A-Z2-7]+)<\/code>/)[1]
    const code = new TOTP({ secret }).generate()
    response = await request('/security/2fa/confirm', { code })
    const recovery = (await response.text()).match(/[a-f0-9]{8}-[a-f0-9]{8}/g)
    assert.equal(recovery.length, 8)
    await request('/logout', {})
    assert.equal(await (await request('/who')).json(), null)
    assert.equal((await request(welcome.pathname + welcome.search)).status, 403)
    await request('/login')
    response = await request('/login', { email, password, next: '/connect?ticket=demo' })
    assert.equal(response.headers.get('location'), '/login/2fa')
    assert.equal(await (await request('/who')).json(), null)
    assert.equal((await request('/login/2fa', { code })).status, 401)
    response = await request('/login/2fa', { code: recovery[0] })
    assert.equal(response.headers.get('location'), '/connect?ticket=demo')
    assert.deepEqual(await (await request('/who')).json(), user)
    await request('/logout', {})
    await request('/login')
    assert.equal((await request('/login', { email, password })).headers.get('location'), '/login/2fa')
    assert.equal((await request('/login/2fa', { code: recovery[0] })).status, 401)
    assert.equal((await request('/login/2fa', { code: recovery[1] })).status, 303)
    async function beginGoogle(mode, email, subject) {
        const response = await request('/auth/google/start', { mode, next: '/connect?ticket=demo' })
        assert.equal(response.status, 303)
        requestToGoogle = new URL(response.headers.get('location'))
        assert.equal(requestToGoogle.host, 'accounts.google.com')
        assert.equal(requestToGoogle.searchParams.get('code_challenge_method'), 'S256')
        idClaims = { email, sub: subject, nonce: requestToGoogle.searchParams.get('nonce'), email_verified: true }
        return '/auth/google/callback?code=prueba&state=' + requestToGoogle.searchParams.get('state')
    }

    let callback = await beginGoogle('link', email, 'subject-linked')
    assert.equal((await request(callback)).headers.get('location'), '/security')
    await request('/logout', {})
    await request('/login')
    callback = await beginGoogle('', email, 'different-subject')
    assert.equal((await request(callback)).status, 403)
    callback = await beginGoogle('', email, 'subject-linked')
    assert.equal((await request(callback)).headers.get('location'), '/login/2fa')
    assert.equal((await request(callback)).status, 403)
    assert.equal(await (await request('/who')).json(), null)

    const googleEmail = 'google-' + randomUUID() + '@example.test'
    const googleInvite = new URL(await identity.invite(googleEmail))
    assert.equal((await request(googleInvite.pathname + googleInvite.search)).status, 303)
    await request('/invite')
    callback = await beginGoogle('invite', googleEmail, 'subject-invite')
    const browserCsrf = jar.get('__Host-wa-csrf')
    jar.delete('__Host-wa-csrf')
    assert.equal((await request(callback)).status, 403)
    jar.set('__Host-wa-csrf', browserCsrf)
    const nonce = idClaims.nonce
    idClaims.nonce = 'incorrect'
    assert.equal((await request(callback)).status, 403)
    idClaims.nonce = nonce
    assert.equal((await request(callback)).status, 403)
    callback = await beginGoogle('invite', googleEmail, 'subject-invite')
    assert.equal((await request(callback)).headers.get('location'), '/connect?ticket=demo')
    assert.equal((await (await request('/who')).json()).email, googleEmail)
    await identity.prune()
})
