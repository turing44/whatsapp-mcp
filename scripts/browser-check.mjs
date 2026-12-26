// Prueba opcional de los encabezados que el navegador genera por sí mismo.
// Requiere openssl, playwright-core y CHROMIUM_PATH. No usa el archivo del usuario.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { application } from '../src/mcp/http.js'
import { openAuth } from '../src/mcp/auth.js'
import { openSource,familySource } from '../src/mcp/tools.js'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const pem = execFileSync('openssl',['req','-new','-newkey','rsa:2048','-x509','-nodes',
  '-days','1','-subj','/CN=localhost','-keyout','-','-out','-'],{stdio:['ignore','pipe','pipe']})
const server = createServer({cert:pem,key:pem})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin = 'https://127.0.0.1:'+server.address().port
const family = process.argv.includes('--family')
const auth = openAuth(':memory:',origin,!family,family)
const source = family ? familySource('/no-archives') : openSource(true)
const app = application(source,auth,origin)
// Intercepta el retorno en el propio servidor, antes de enviar nada al proveedor.
let callback
app.response.redirect = function(status,location) {
  callback = { status, url:new URL(location) }
  this.type('text').send('Autorización completada localmente')
}
server.on('request',app)
let browser
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,
    args:['--disable-gpu','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
  const ctx = await browser.newContext({ignoreHTTPSErrors:true,isMobile:true,viewport:{width:393,height:860}})
  const page = await ctx.newPage()
  assert.equal((await page.goto(origin)).status(),200)
  for (const [platform,redirect_uri] of [
    ['chatgpt','https://chatgpt.com/connector/oauth/connector_123'],
    ['claude','https://claude.ai/api/mcp/auth_callback']
  ]) {
    callback = null
    const registration = await ctx.request.post(origin+'/register',{data:{
      redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'
    }})
    const {client_id} = await registration.json()
    const params = new URLSearchParams({client_id,redirect_uri,resource:origin+'/mcp',
      response_type:'code',code_challenge:randomBytes(32).toString('base64url'),
      code_challenge_method:'S256',scope:'whatsapp.read offline_access',state:'ejemplo'})
    await page.goto(origin+'/authorize?'+params)
    if (family) await page.getByText('./familia codigo PERFIL '+platform).waitFor()
    const pass = auth.issue(platform,family?'prueba':null)
    for (const value of ['incorrecto',pass]) {
      if (family) await page.locator('[name=profile]').fill('prueba')
      await page.locator('[name=pass]').fill(value)
      const [response] = await Promise.all([
        page.waitForResponse(r=>r.url()===origin+'/approve',{timeout:5000}),
        page.getByRole('button').click()
      ])
      assert.equal(await response.request().headerValue('origin'),origin)
      assert.equal(await response.request().headerValue('referer'),origin+'/')
      if (value!==pass) assert.equal(response.status(),403)
    }
    assert.equal(callback.status,303)
    assert.equal(callback.url.origin+callback.url.pathname,redirect_uri)
    assert.equal(callback.url.searchParams.get('state'),'ejemplo')
    assert.ok(callback.url.searchParams.has('code'))
    console.log(platform,'OK · código incorrecto, reintento y retorno interceptado localmente')
  }
} finally {
  await browser?.close()
  server.close()
  auth.close()
  source.db?.close()
}
