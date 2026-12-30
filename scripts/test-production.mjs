// Ejecutar con scripts/test-production.sh. Datos de prueba, sin dependencias externas.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat } from 'node:fs/promises'
import { createServer } from 'node:https'
import { createRequire } from 'node:module'
import pg from 'pg'
import { TOTP } from 'otpauth'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createArchive } from '../src/production/archive.js'
import { createBridge } from '../src/production/bridge.js'
import { createIdentity } from '../src/production/identity.js'
import { client, serveSocket } from '../src/production/ipc.js'
import { render } from '../src/production/views.js'
import { ingestHandler, productionApp } from '../src/production/web.js'

const directory = process.env.WA_PRODUCTION_TEST_DIR ?? ''
assert.match(directory, /^\/tmp\/wa-production-test\.[a-zA-Z0-9]{8}$/)
assert.equal((await lstat(directory + '/pg/.s.PGSQL.5432')).isSocket(), true)
assert.ok(process.env.CHROMIUM_PATH)
process.env.WA_IPC = directory + '/ipc'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const tls = execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-x509', '-nodes',
  '-days', '1', '-subj', '/CN=localhost', '-keyout', '-', '-out', '-'],
{ stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 })
const web = createServer({ cert: tls, key: tls })
const pool = new pg.Pool({ database: 'postgres', host: directory + '/pg', port: 5432, user: 'wa_app',
  password: 'synthetic-app', max: 5, connectionTimeoutMillis: 3000, statement_timeout: 8000 })
const secret = randomBytes(32).toString('base64url')
const archive = createArchive(pool, secret)
const bridge = client('provider')
const fixtures = new Map()
const fakePhone = '447911123456'
const fakeCode = '0A1B2C3D'
const fakeProvider = createBridge({
  root: directory + '/sessions',
  deliver: client('ingest'),
  factory(options) {
    fixtures.set(options.directory.split('/').at(-1), options)
    return {
      async start() { options.onStatus({ state: 'qr', qr: 'synthetic-qr' }) },
      async stop() { options.onStatus({ state: 'disconnected' }) },
      async refreshContacts() {
        return options.onEvent({ kind: 'names', entries: [{ id: '55123@lid', name: 'Contacto guardado' }] })
      },
      async requestPairingCode(phone) {
        assert.equal(phone, '+' + fakePhone)
        return fakeCode
      }
    }
  }
})

let browser
let ingestServer
let bridgeServer
let mcp
let stage = 'servidores locales'
try {
  web.listen(0, '127.0.0.1')
  await once(web, 'listening')
  const origin = 'https://127.0.0.1:' + web.address().port
  const redirect = 'https://chatgpt.com/connector/oauth/synthetic'
  const redirectLocation = new URL(redirect)
  const resource = origin + '/mcp'
  const identity = createIdentity({ origin, secret, pool, render })
  const options = { pool, origin, identity, archive, secret, bridge }
  ingestServer = await serveSocket('ingest', ingestHandler(options))
  bridgeServer = await serveSocket('provider', fakeProvider.handle)
  web.on('request', productionApp(options))

  stage = 'arranque de Chromium'
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: [
    '--disable-gpu', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ] })
  let clientCallback
  async function mobile() {
    const context = await browser.newContext({
      isMobile: true, hasTouch: true, viewport: { width: 393, height: 852 }, ignoreHTTPSErrors: true,
      serviceWorkers: 'block'
    })
    context.setDefaultTimeout(7500)
    const page=await context.newPage()
    // Un 303 continúa la navegación ya iniciada. Chromium puede saltarse
    // context.route en saltos posteriores. Interceptar el destino desde CDP.
    const cdp=await context.newCDPSession(page)
    cdp.on('Fetch.requestPaused', async ({ requestId,request })=>{
      const url=new URL(request.url)
      if(url.origin===redirectLocation.origin && url.pathname===redirectLocation.pathname) {
        clientCallback=url
        await cdp.send('Fetch.fulfillRequest',{requestId,responseCode:200,
          responseHeaders:[{name:'Content-Type',value:'text/plain;charset=utf-8'}],
          body:Buffer.from('Retorno simulado del cliente MCP').toString('base64')})
      } else {
        await cdp.send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'})
      }
    })
    await cdp.send('Fetch.enable',{patterns:[{urlPattern:redirectLocation.origin+'/*'}]})
    return { context, page }
  }

  const administrator = await mobile()
  stage = 'activación del administrador e invitación'
  await administrator.page.goto(await identity.invite('admin@example.test', true))
  await administrator.page.getByLabel('Crea una contraseña').fill('Contraseña sintética 1')
  await administrator.page.getByRole('button', { name: 'Activar cuenta' }).click()
  await administrator.page.getByRole('heading', { name: 'Mis cuentas' }).waitFor()
  await administrator.page.getByLabel('Correo electrónico').fill('invitada@example.test')
  await administrator.page.getByRole('button', { name: 'Crear invitación privada' }).click()
  await administrator.page.getByRole('heading', { name: 'Invitación' }).waitFor()
  const invitation = new URL(await administrator.page.locator('main code').textContent())

  const { context, page } = await mobile()
  stage = 'registro OAuth y activación desde el asistente'
  assert.equal((await context.request.post(resource, { data: {} })).status(), 401)
  async function register() {
    const registration = await context.request.post(origin + '/register', { data: {
      redirect_uris: [redirect], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
    } })
    assert.equal(registration.status(), 201)
    return (await registration.json()).client_id
  }
  const client_id = await register()
  const codeVerifier = randomBytes(32).toString('base64url')
  const oauthState = randomBytes(16).toString('base64url')
  const authorize = new URLSearchParams({
    client_id, redirect_uri: redirect, resource, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    scope: 'whatsapp.read offline_access', state: oauthState
  })
  await page.goto(origin + '/authorize?' + authorize)
  await page.getByRole('heading', { name: 'Iniciar sesión' }).waitFor()
  invitation.searchParams.set('next', new URL(page.url()).searchParams.get('next'))
  await page.goto(invitation.href)
  await page.getByLabel('Crea una contraseña').fill('Contraseña sintética 2')
  await page.getByRole('button', { name: 'Activar cuenta' }).click()
  await page.getByRole('heading', { name: 'Conectar con chatgpt.com' }).waitFor()
  console.log('La invitación activa la cuenta y conserva la solicitud de autorización MCP.')

  stage = 'vinculación por QR y código'
  const form = page.locator('form[action="/link"]')
  await form.getByLabel('Nombre de esta cuenta').fill('Prueba móvil')
  await form.getByLabel(/Soy titular/).check()
  await form.getByRole('button', { name: 'Vincular WhatsApp' }).click()
  const qr = page.getByRole('img', { name: 'QR privado de vinculación de WhatsApp' })
  await qr.waitFor()
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0)
  assert.ok((await qr.getAttribute('src')).startsWith('data:image/png;base64,'))
  const profile = new URL(page.url()).searchParams.get('profile')
  assert.ok(fixtures.has(profile))
  await page.getByText('Estoy usando el mismo teléfono', { exact: true }).click()
  await page.getByLabel('Número con prefijo internacional').fill('+44 7911 123456')
  await page.getByRole('button', { name: 'Obtener código de vinculación' }).click()
  assert.equal(await page.locator('output').textContent(), fakeCode)

  stage = 'entrega simulada y autorización'
  const simulated = fixtures.get(profile)
  await simulated.verifyOwner(fakePhone + '@s.whatsapp.net')
  simulated.onStatus({ state: 'connected' })
  const sentAt = Math.floor(Date.now() / 1000)
  const message = {
    kind: 'message', chatId: 'grupo-ficticio', id: 'm1', sentAt,
    sender: '55123@lid', chatName: 'Agenda de prueba', text: 'Comida de prueba https://example.test', isGroup: true
  }
  await simulated.onEvent(message)
  await simulated.onEvent({ kind: 'delete', chatId: message.chatId, id: message.id, sentAt, isGroup: true })
  await page.reload()
  const approve = page.getByRole('button', { name: 'Autorizar lectura en chatgpt.com' })
  await approve.waitFor()
  const [approved] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/approve'),
    approve.click()
  ])
  assert.equal(approved.status(), 303)
  assert.equal(new URL(approved.headers().location).origin, redirectLocation.origin)
  await page.getByText('Retorno simulado del cliente MCP').waitFor()
  assert.ok(clientCallback)
  assert.equal(clientCallback.searchParams.get('state'), oauthState)
  const code = clientCallback.searchParams.get('code')
  assert.ok(code)
  console.log('El panel móvil muestra el QR, admite el código del mismo teléfono y autoriza el perfil vinculado.')

  stage = 'intercambio de código y consulta MCP'
  const exchange = async fields => context.request.post(origin + '/token', { form: {
    client_id, resource, ...fields
  } })
  const firstGrant = { grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirect }
  const tokenResult = await exchange(firstGrant)
  assert.equal(tokenResult.status(), 200)
  const { access_token, refresh_token, scope } = await tokenResult.json()
  assert.equal(typeof access_token, 'string')
  assert.equal(typeof refresh_token, 'string')
  assert.equal(scope, 'whatsapp.read offline_access')
  assert.equal((await exchange(firstGrant)).status(), 400)

  // Reutiliza el cliente local de Playwright para HTTPS con el certificado temporal.
  const loopbackFetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input)
    assert.equal(url.origin, origin)
    const result = await context.request.fetch(url.href, {
      method: init.method, data: init.body ?? undefined, timeout: 5000, maxRedirects: 0,
      headers: Object.fromEntries(new Headers(init.headers))
    })
    const status = result.status()
    const body = [204, 205, 304].includes(status) ? null : await result.body()
    return new Response(body, { status, headers: result.headers() })
  }
  mcp = new Client({ name: 'synthetic-production-check', version: '1' })
  await mcp.connect(new StreamableHTTPClientTransport(new URL(resource), {
    fetch: loopbackFetch, requestInit: { headers: { Authorization: 'Bearer ' + access_token } }
  }))
  const { tools } = await mcp.listTools()
  assert.equal(tools.length, 7)
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint === false))
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Dublin' }).format(new Date(sentAt * 1000))
  const result = await mcp.callTool({ name: 'search_messages', arguments: { from: day, to: day, query: 'comida' } })
  assert.equal(result.isError, undefined)
  const { results } = JSON.parse(result.content[0].text)
  assert.equal(results.length, 1)
  assert.equal(results[0].text, message.text)
  assert.equal(results[0].deleted, true)

  const digest = async () => {
    const response = await mcp.callTool({ name:'get_digest', arguments:{ from:day, to:day } })
    assert.equal(response.isError, undefined)
    return JSON.parse(response.content[0].text)
  }
  assert.equal((await digest()).results[0].days[day][0][2], message.text)

  stage = 'agenda del titular'
  await page.goto(origin)
  await page.getByRole('button', { name: 'Actualizar nombres de la agenda' }).click()
  await page.getByText('Nombres actualizados en el archivo · 1').waitFor()
  const renamed = await mcp.callTool({ name: 'search_messages', arguments: { from: day, to: day, query: 'comida' } })
  const [updated] = JSON.parse(renamed.content[0].text).results
  assert.equal(updated.author, 'Contacto guardado')
  assert.equal(updated.chat_name, message.chatName)
  assert.equal(updated.author_id, results[0].author_id)
  assert.equal(updated.from_me, false)

  stage = 'restricciones MCP de contactos desde el móvil'
  await page.goto(origin)
  await page.getByRole('link', { name: 'Acceso a contactos' }).click()
  const accessURL = page.url()
  assert.equal((await administrator.context.request.get(accessURL)).status(), 404)
  const contact = page.getByRole('checkbox', { name: /Contacto guardado/ })
  assert.ok(await contact.isChecked())
  await page.getByLabel('Buscar por nombre').fill('contacto guardado')
  await contact.uncheck()
  await page.getByLabel('Buscar por nombre').fill('sin coincidencias')
  await page.getByText('Sin resultados con este filtro.').waitFor()
  await page.getByRole('button', { name: /Guardar cambios/ }).click()
  await page.getByText(/Cambios guardados/).waitFor()
  await page.getByLabel('Mostrar').selectOption('hidden')
  assert.equal(await contact.isChecked(), false)
  const hidden = await mcp.callTool({ name: 'search_messages', arguments: { from: day, to: day, query: 'comida' } })
  assert.deepEqual(JSON.parse(hidden.content[0].text).results, [])
  assert.equal((await digest()).count, 0)
  await contact.check()
  await page.getByRole('button', { name: /Guardar cambios/ }).click()
  await page.waitForLoadState()
  assert.ok(await contact.isChecked())
  const visible = await mcp.callTool({ name: 'search_messages', arguments: { from: day, to: day, query: 'comida' } })
  assert.equal(JSON.parse(visible.content[0].text).results.length, 1)
  console.log('Filtro del titular con búsqueda, restricción y reactivación en la misma conexión.')

  stage = 'revocación desde el panel'
  await page.goto(origin)
  await page.getByText('Privacidad y conexión', { exact: true }).click()
  await page.getByRole('button', { name: 'Revocar accesos MCP', exact: true }).click()
  await page.getByRole('heading', { name: 'Mis cuentas' }).waitFor()
  const refused = await context.request.post(resource, {
    headers: { Authorization: 'Bearer ' + access_token }, data: {}
  })
  assert.equal(refused.status(), 401)
  assert.equal((await exchange({ grant_type: 'refresh_token', refresh_token })).status(), 400)
  console.log('La consulta de solo lectura recupera el mensaje ficticio marcado como borrado. Revocar retira ambos permisos OAuth.')

  async function beginGrant(browserPage, app, scope = 'whatsapp.read offline_access') {
    const verifier = randomBytes(32).toString('base64url')
    const parameters = new URLSearchParams({ client_id: app, redirect_uri: redirect, resource,
      response_type: 'code', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url') })
    if (scope !== null) parameters.set('scope', scope)
    await browserPage.goto(origin + '/authorize?' + parameters)
    return verifier
  }
  async function approveGrant(browserPage, verifier, selectedProfile) {
    const button = browserPage.locator(`form[action="/approve"]:has(input[name="profile"][value="${selectedProfile}"])`)
      .getByRole('button')
    const [response] = await Promise.all([browserPage.waitForResponse(r => r.url() === origin + '/approve'), button.click()])
    assert.equal(response.status(), 303)
    return { grant_type: 'authorization_code', code: new URL(response.headers().location).searchParams.get('code'),
      code_verifier: verifier, redirect_uri: redirect }
  }
  async function grant(browserPage, app, selectedProfile, scope, keep = true) {
    const verifier = await beginGrant(browserPage, app, scope)
    if (!keep) await browserPage.getByLabel('Mantener la conexión').uncheck()
    const request = await approveGrant(browserPage, verifier, selectedProfile)
    const response = await exchange({ ...request, client_id: app })
    assert.equal(response.status(), 200)
    return response.json()
  }
  const refresh = (tokens, app = client_id, scope) => exchange({
    client_id: app, grant_type: 'refresh_token', refresh_token: tokens.refresh_token, ...(scope ? { scope } : {})
  })
  const revoke = (token, app = client_id) => context.request.post(origin + '/revoke', { form: { client_id: app, token } })
  async function canRead(token) {
    const response = await context.request.post(resource, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', method: 'tools/list', id: 1 }
    })
    assert.ok([200,401].includes(response.status()), await response.text())
    return response.ok()
  }

  stage = 'alcances, caducidad y revocación OAuth'
  for (const requested of ['whatsapp.read', null]) {
    const readOnly = await grant(page, client_id, profile, requested, false)
    assert.equal(readOnly.scope, 'whatsapp.read')
    assert.ok(!Object.hasOwn(readOnly, 'refresh_token'))
    assert.ok(await canRead(readOnly.access_token))
    const chatgpt = await grant(page, client_id, profile, requested)
    assert.equal(chatgpt.scope, 'whatsapp.read')
    assert.ok(chatgpt.refresh_token)
    assert.equal((await refresh(chatgpt, client_id, 'whatsapp.read offline_access')).status(), 400)
    await pool.query("UPDATE wa_control.oauth SET expires=now()-interval '1 second' WHERE kind='access'")
    assert.equal(await canRead(chatgpt.access_token), false)
    const next = await (await refresh(chatgpt, client_id, 'whatsapp.read')).json()
    assert.ok(next.refresh_token && next.refresh_token !== chatgpt.refresh_token)
    assert.ok(await canRead(next.access_token))
    await page.goto(origin)
    await page.getByText(/Última renovación/).waitFor()
    assert.equal((await refresh(chatgpt)).status(), 400)
  }
  const persistent = await grant(page, client_id, profile)
  const { rows: [deadline] } = await pool.query(`SELECT id, expires_at, extract(epoch FROM expires_at-granted_at)::int AS seconds
    FROM wa_control.oauth_grants WHERE client_id=$1 AND profile=$2 AND revoked_at IS NULL`, [client_id, profile])
  assert.equal(deadline.seconds, 30 * 86400)
  assert.equal((await (await refresh(persistent, client_id, 'whatsapp.read whatsapp.write')).json()).error, 'invalid_scope')
  const attempts = await Promise.all([refresh(persistent), refresh(persistent)])
  assert.deepEqual(attempts.map(response => response.status()).sort(), [200,400])
  const renewed = await attempts.find(response => response.ok()).json()
  const { rows: [extended] } = await pool.query('SELECT expires_at FROM wa_control.oauth_grants WHERE id=$1', [deadline.id])
  assert.ok(extended.expires_at > deadline.expires_at)
  await pool.query("UPDATE wa_control.oauth_grants SET expires_at=now()+interval '60 seconds' WHERE id=$1", [deadline.id])
  const last = await (await refresh(renewed)).json()
  assert.equal(last.expires_in, 3600)
  const [rotation, revoked] = await Promise.all([refresh(last), revoke(persistent.refresh_token)])
  assert.equal(revoked.status(), 200)
  for (const tokens of [persistent, renewed, last]) assert.equal(await canRead(tokens.access_token), false)
  if (rotation.ok()) {
    const raced = await rotation.json()
    assert.equal(await canRead(raced.access_token), false)
    assert.equal((await refresh(raced)).status(), 400)
  } else assert.equal(rotation.status(), 400)
  const expiring = await grant(page, client_id, profile)
  await pool.query(`UPDATE wa_control.oauth_grants SET granted_at=now()-interval '31 days',expires_at=now()-interval '1 second'
    WHERE client_id=$1 AND profile=$2 AND revoked_at IS NULL`, [client_id, profile])
  assert.equal(await canRead(expiring.access_token), false)
  assert.equal((await refresh(expiring)).status(), 400)

  stage = 'cambio de contraseña y segundo factor'
  const passwordGrant = await grant(page, client_id, profile)
  await page.goto(origin + '/security')
  await page.getByLabel('Contraseña actual').fill('Contraseña sintética 2')
  await page.getByLabel('Nueva contraseña').fill('Contraseña sintética 3')
  await page.getByRole('button', { name: 'Cambiar contraseña' }).click()
  await page.getByRole('heading', { name: 'Seguridad de mi cuenta' }).waitFor()
  assert.equal(await canRead(passwordGrant.access_token), false)
  assert.equal((await refresh(passwordGrant)).status(), 400)
  const mfaGrant = await grant(page, client_id, profile)
  await page.goto(origin + '/security')
  await page.getByRole('button', { name: 'Configurar el segundo factor' }).click()
  const mfaSecret = await page.locator('main code').textContent()
  await page.getByLabel('Código de seis cifras').fill(new TOTP({ secret: mfaSecret }).generate())
  await page.getByRole('button', { name: 'Activar', exact: true }).click()
  await page.getByRole('heading', { name: 'Segundo factor activado' }).waitFor()
  assert.equal(await canRead(mfaGrant.access_token), false)
  assert.equal((await refresh(mfaGrant)).status(), 400)

  stage = 'dos titulares y autorizaciones del administrador'
  const otherHolder = await mobile()
  await otherHolder.page.goto(await identity.invite('invitado@example.test'))
  await otherHolder.page.getByLabel('Crea una contraseña').fill('Contraseña sintética 4')
  await otherHolder.page.getByRole('button', { name: 'Activar cuenta' }).click()
  await otherHolder.page.getByLabel('Nombre de esta cuenta').fill('Segundo titular')
  await otherHolder.page.getByLabel(/Soy titular/).check()
  await otherHolder.page.getByRole('button', { name: 'Vincular WhatsApp' }).click()
  await otherHolder.page.getByRole('img', { name: 'QR privado de vinculación de WhatsApp' }).waitFor()
  const secondProfile = new URL(otherHolder.page.url()).searchParams.get('profile')
  const secondProvider = fixtures.get(secondProfile)
  await secondProvider.verifyOwner('447911123457@s.whatsapp.net')
  secondProvider.onStatus({ state: 'connected' })
  await otherHolder.page.getByRole('heading', { name: 'Mis cuentas' }).waitFor()
  const [holderGrant, secondHolderGrant] = [
    await grant(page, client_id, profile),
    await grant(otherHolder.page, client_id, secondProfile)
  ]
  const otherApp = await register()
  const adminFirst = await grant(administrator.page, client_id, profile)
  const adminSecond = await grant(administrator.page, client_id, secondProfile)
  const remainingApp = await grant(administrator.page, otherApp, profile)
  await beginGrant(administrator.page, client_id)
  const pendingApp = administrator.page.url()
  const anotherSession = await mobile()
  await beginGrant(anotherSession.page, client_id)
  await anotherSession.page.getByRole('heading', { name: 'Iniciar sesión' }).waitFor()
  await administrator.page.goto(origin + '/security')
  const closeApp = administrator.page.locator(`form[action="/security/application"]:has(input[value="${client_id}"])`)
  await closeApp.getByRole('button', { name: 'Cerrar esta aplicación' }).click()
  await administrator.page.getByRole('status').filter({ hasText: 'Accesos de la aplicación revocados.' }).waitFor()
  for (const tokens of [adminFirst, adminSecond]) {
    assert.equal(await canRead(tokens.access_token), false)
    assert.equal((await refresh(tokens)).status(), 400)
  }
  assert.equal((await administrator.page.goto(pendingApp)).status(), 403)
  await anotherSession.page.getByLabel('Correo electrónico').fill('admin@example.test')
  await anotherSession.page.getByLabel('Contraseña').fill('Contraseña sintética 1')
  await anotherSession.page.getByRole('button', { name: 'Entrar', exact: true }).click()
  await anotherSession.page.getByRole('heading', { name: 'Comprueba la conexión' }).waitFor()
  assert.ok(await canRead(remainingApp.access_token))
  assert.ok(await canRead(holderGrant.access_token))
  assert.ok(await canRead(secondHolderGrant.access_token))

  stage = 'cierre de emergencia por identidad'
  const adminAgain = await grant(administrator.page, client_id, secondProfile)
  const verifier = await beginGrant(administrator.page, otherApp)
  const pendingCode = await approveGrant(administrator.page, verifier, secondProfile)
  await beginGrant(anotherSession.page, otherApp)
  const pendingTicket = anotherSession.page.url()
  const anonymous = await mobile()
  await beginGrant(anonymous.page, otherApp)
  await anonymous.page.getByRole('heading', { name: 'Iniciar sesión' }).waitFor()
  await administrator.page.goto(origin + '/security')
  await administrator.page.getByLabel('Confirmo el cierre de todos mis accesos').check()
  await administrator.page.getByRole('button', { name: 'Cerrar todos mis accesos' }).click()
  await administrator.page.getByRole('heading', { name: 'Iniciar sesión' }).waitFor()
  assert.equal((await anotherSession.page.goto(pendingTicket)).status(), 403)
  await anotherSession.page.goto(origin + '/security')
  await anotherSession.page.getByRole('heading', { name: 'Iniciar sesión' }).waitFor()
  await anonymous.page.getByLabel('Correo electrónico').fill('admin@example.test')
  await anonymous.page.getByLabel('Contraseña').fill('Contraseña sintética 1')
  await anonymous.page.getByRole('button', { name: 'Entrar', exact: true }).click()
  await anonymous.page.getByRole('heading', { name: 'Comprueba la conexión' }).waitFor()
  assert.equal((await exchange({ ...pendingCode, client_id: otherApp })).status(), 400)
  for (const [tokens, app] of [[remainingApp, otherApp], [adminAgain, client_id]]) {
    assert.equal(await canRead(tokens.access_token), false)
    assert.equal((await refresh(tokens, app)).status(), 400)
  }
  for (const tokens of [holderGrant, secondHolderGrant]) {
    assert.ok(await canRead(tokens.access_token))
    assert.equal((await refresh(tokens)).status(), 200)
  }

  stage = 'revinculación tras revocación'
  await page.goto(origin)
  await page.getByText('Privacidad y conexión', { exact: true }).click()
  await page.getByRole('button', { name: 'Revocar accesos MCP', exact: true }).click()
  await page.getByRole('heading', { name: 'Mis cuentas' }).waitFor()
  await page.getByText('Privacidad y conexión', { exact: true }).click()
  await page.getByLabel('Reemplazar la sesión y revocar permisos').check()
  await page.getByRole('button', { name: 'Volver a vincular', exact: true }).click()
  await page.getByRole('img', { name: 'QR privado de vinculación de WhatsApp' }).waitFor()
  assert.equal(await canRead(holderGrant.access_token), false)
  console.log('Los permisos y plazos se respetan. La recuperación de la cuenta y el cierre de emergencia retiran sus propios accesos.')
} catch (error) {
  console.error('Falló la prueba móvil en la etapa «' + stage + '».')
  throw error
} finally {
  await mcp?.close().catch(() => {})
  await browser?.close()
  await fakeProvider.close()
  bridgeServer?.close()
  ingestServer?.close()
  web.close()
  web.closeAllConnections()
  await archive.close()
  await pool.end()
}
