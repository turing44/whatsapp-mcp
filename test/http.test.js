import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomBytes,createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { openSource } from '../src/mcp/tools.js'
import { openAuth } from '../src/mcp/auth.js'
import { application } from '../src/mcp/http.js'

const origin='https://wa.example.org'
const resource=origin+'/mcp'
const redirects = {
  chatgpt:'https://chatgpt.com/connector/oauth/connector_123',
  claude:'https://claude.ai/api/mcp/auth_callback'
}

async function start(t) {
  const store=openAuth(':memory:',origin,true)
  const source=openSource(true)
  const server=application(source,store,origin).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections();source.db.close();store.close()})
  const base='http://127.0.0.1:'+server.address().port
  const get=(path,options={})=>fetch(base+path,{...options,redirect:'manual'})
  const register=async (redirect,method='none')=>get('/register',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:[redirect],token_endpoint_auth_method:method,
      grant_types:['authorization_code','refresh_token'],response_types:['code']})
  })
  return {store,base,get,register}
}
test('Descubrimiento MCP y OAuth público sin acceso anónimo ni retornos arbitrarios',async t=>{
  const {get,register}=await start(t)
  const home=await get('/')
  assert.equal(home.status,200)
  const html=await home.text()
  assert.ok(html.includes(resource))
  assert.doesNotMatch(html,/<form|<input|excursion|billetes/)
  const unauthorized=await get('/mcp',{method:'POST'})
  assert.equal(unauthorized.status,401)
  assert.ok(unauthorized.headers.get('www-authenticate').includes(origin+'/.well-known/oauth-protected-resource/mcp'))
  assert.equal((await get('/.well-known/oauth-protected-resource/mcp').then(r=>r.json())).resource,resource)
  const meta=await get('/.well-known/oauth-authorization-server').then(r=>r.json())
  assert.equal(meta.registration_endpoint,origin+'/register')
  assert.deepEqual(meta.code_challenge_methods_supported,['S256'])
  assert.equal((await register('https://chatgpt.com/connector_platform_oauth_redirect')).status,201)
  assert.equal((await register('https://example.net/callback')).status,400)
  assert.equal((await get('/mcp',{headers:{origin:'https://example.net'}})).status,403)
})

test('El formulario conserva el origen sin aceptar Origin nulo y permite corregir el código en la misma pestaña',async t=>{
  const {store,get,register}=await start(t)
  const redirect_uri=redirects.chatgpt
  const {client_id}=await (await register(redirect_uri)).json()
  const params=new URLSearchParams({client_id,redirect_uri,response_type:'code',
    code_challenge_method:'S256',code_challenge:randomBytes(32).toString('base64url')})
  const form=await get('/authorize?'+params)
  assert.equal(form.headers.get('referrer-policy'),'strict-origin')
  const ticket=(await form.text()).match(/name="ticket" value="([^"]+)"/)[1]
  const cookie=form.headers.get('set-cookie').split(';')[0]
  const second=await get('/authorize?'+params,{headers:{cookie}})
  assert.equal(second.headers.get('set-cookie').split(';')[0],cookie)
  const pass=store.issue('chatgpt')
  const submit=(value,headers={origin,cookie})=>get('/approve',{
    method:'POST',headers,body:new URLSearchParams({ticket,pass:value})
  })
  for (const headers of [{origin:'null',cookie},{origin:'https://otro.example',cookie},{cookie},{origin}]) {
    assert.equal((await submit(pass,headers)).status,403)
  }
  const retry=await submit('incorrecto')
  assert.equal(retry.status,403)
  assert.equal(retry.headers.get('referrer-policy'),'strict-origin')
  assert.ok((await retry.text()).includes(ticket))
  assert.equal((await submit(' '+pass+' ')).status,303)
  assert.equal((await submit(store.issue('chatgpt'))).status,403)
})

for (const [platform,redirect_uri] of Object.entries(redirects)) {
  test('OAuth '+platform+' con PKCE, códigos de un solo uso, MCP HTTP, renovación y revocación',async t=>{
    const {store,base,get,register}=await start(t)
    const result = await register(redirect_uri,platform==='chatgpt'?'client_secret_post':'none')
    assert.equal(result.status,201)
    const {client_id,client_secret}=await result.json()
    const code_verifier=randomBytes(32).toString('base64url')
    const code_challenge=createHash('sha256').update(code_verifier).digest('base64url')
    const params=new URLSearchParams({ client_id,redirect_uri,resource,response_type:'code',
      code_challenge,code_challenge_method:'S256',scope:'whatsapp.read offline_access',state:'ejemplo' })
    async function approve(pass) {
      const auth=await get('/authorize?'+params)
      assert.equal(auth.status,200)
      const ticket=(await auth.text()).match(/name="ticket" value="([^"]+)"/)[1]
      const cookie=auth.headers.get('set-cookie').split(';')[0]
      return get('/approve',{method:'POST',headers:{origin,cookie},body:new URLSearchParams({ticket,pass})})
    }
    const pass=store.issue(platform)
    assert.equal((await approve('incorrecto')).status,403)
    const ok=await approve(pass)
    assert.equal(ok.status,303)
    assert.equal((await approve(pass)).status,403)
    const target=new URL(ok.headers.get('location'))
    assert.equal(target.origin+target.pathname,redirect_uri)
    assert.equal(target.searchParams.get('state'),'ejemplo')
    const code=target.searchParams.get('code')
    const exchange=body=>get('/token',{method:'POST',body:new URLSearchParams({
      client_id,...(client_secret?{client_secret}:{}),resource,...body
    })})
    const data={grant_type:'authorization_code',code,code_verifier,redirect_uri}
    assert.equal((await exchange({...data,code_verifier:'x'.repeat(43)})).status,400)
    assert.equal((await exchange({...data,resource:'https://invalid.example/mcp'})).status,400)
    const tokens=await exchange(data)
    assert.equal(tokens.status,200)
    const {access_token,refresh_token}=await tokens.json()
    assert.equal((await exchange(data)).status,400)
    const c=new Client({name:'prueba-http',version:'1'})
    await c.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+access_token}}
    }))
    t.after(()=>c.close())
    assert.equal((await c.listTools()).tools.length,6)
    const reply=await c.callTool({name:'search_messages',arguments:{
      query:'billetes',from:'2026-12-26',to:'2026-12-26'
    }})
    assert.match(reply.content[0].text,/09:30/)
    const refresh={grant_type:'refresh_token',refresh_token}
    const renewed=await exchange(refresh)
    assert.equal(renewed.status,200)
    const next=await renewed.json()
    assert.notEqual(next.access_token,access_token)
    assert.equal((await exchange(refresh)).status,400)
    store.revoke()
    for (const token of [access_token,next.access_token]) {
      assert.equal((await get('/mcp',{headers:{Authorization:'Bearer '+token}})).status,401)
    }
    assert.equal((await exchange({...refresh,refresh_token:next.refresh_token})).status,400)
  })
}
