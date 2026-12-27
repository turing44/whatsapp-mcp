// Ejecutar con scripts/test-production.sh. Datos de prueba, sin dependencias externas.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat } from 'node:fs/promises'
import { createServer } from 'node:https'
import { createRequire } from 'node:module'
import pg from 'pg'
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
  const registration = await context.request.post(origin + '/register', { data: {
    redirect_uris: [redirect], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
  } })
  assert.equal(registration.status(), 201)
  const { client_id } = await registration.json()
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
    sender: 'contacto-ficticio', chatName: 'Agenda de prueba', text: 'Comida de prueba https://example.test', isGroup: true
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
  const { access_token, refresh_token } = await tokenResult.json()
  assert.equal(typeof access_token, 'string')
  assert.equal(typeof refresh_token, 'string')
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
  assert.equal(tools.length, 6)
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint === false))
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Dublin' }).format(new Date(sentAt * 1000))
  const result = await mcp.callTool({ name: 'search_messages', arguments: { from: day, to: day, query: 'comida' } })
  assert.equal(result.isError, undefined)
  const { results } = JSON.parse(result.content[0].text)
  assert.equal(results.length, 1)
  assert.equal(results[0].text, message.text)
  assert.equal(results[0].deleted, true)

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
