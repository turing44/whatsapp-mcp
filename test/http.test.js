import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomBytes,createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { openArchive } from '../src/archive.js'
import { bindPhone } from '../src/whatsapp.js'
import { openSource,familySource } from '../src/mcp/tools.js'
import { openAuth } from '../src/mcp/auth.js'
import { application } from '../src/mcp/http.js'

const origin='https://wa.example.org'
const resource=origin+'/mcp'
const redirects = {
  chatgpt:'https://chatgpt.com/connector/oauth/connector_123',
  claude:'https://claude.ai/api/mcp/auth_callback'
}

async function start(t,root) {
  const store=openAuth(':memory:',origin,!root,!!root)
  const source=root ? familySource(root) : openSource(true)
  const app=application(source,store,origin)
  const server=createServer((req,res)=>{
    if (root && !req.headers['x-test-local']) req.headers.host=new URL(origin).host
    app(req,res)
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections();source.db?.close();store.close()})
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
    const {access_token,refresh_token,scope}=await tokens.json()
    assert.equal(scope,'whatsapp.read offline_access')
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
    const attempts=await Promise.all([exchange(refresh),exchange(refresh)])
    assert.deepEqual(attempts.map(response=>response.status).sort(),[200,400])
    const renewed=attempts.find(response=>response.ok)
    const next=await renewed.json()
    assert.notEqual(next.access_token,access_token)
    assert.equal((await exchange(refresh)).status,400)
    const revoke=await get('/revoke',{method:'POST',body:new URLSearchParams({
      client_id,...(client_secret?{client_secret}:{}),token:refresh_token
    })})
    assert.equal(revoke.status,200)
    for (const token of [access_token,next.access_token]) {
      assert.equal((await get('/mcp',{headers:{Authorization:'Bearer '+token}})).status,401)
    }
    assert.equal((await exchange({...refresh,refresh_token:next.refresh_token})).status,400)
  })
}

test('OAuth heredado conserva el alcance y la fecha inicial de caducidad',async t=>{
  const {store,get,register}=await start(t)
  t.mock.timers.enable({apis:['Date'],now:new Date()})
  const redirect_uri=redirects.chatgpt
  const {client_id}=await (await register(redirect_uri)).json()
  const code_verifier=randomBytes(32).toString('base64url')
  const code_challenge=createHash('sha256').update(code_verifier).digest('base64url')
  const exchange=body=>get('/token',{method:'POST',body:new URLSearchParams({client_id,resource,...body})})
  async function connect(scope,consentText) {
    const params=new URLSearchParams({client_id,redirect_uri,resource,response_type:'code',
      code_challenge_method:'S256',code_challenge,...(scope?{scope}:{})})
    const pending=await get('/authorize?'+params)
    assert.equal(pending.status,200)
    const html=await pending.text()
    assert.match(html,consentText)
    const ticket=html.match(/name="ticket" value="([^"]+)"/)[1]
    const cookie=pending.headers.get('set-cookie').split(';')[0]
    const approved=await get('/approve',{method:'POST',headers:{origin,cookie},
      body:new URLSearchParams({ticket,pass:store.issue('chatgpt')})})
    assert.equal(approved.status,303)
    const code=new URL(approved.headers.get('location')).searchParams.get('code')
    const tokens=await exchange({grant_type:'authorization_code',code,code_verifier,redirect_uri})
    assert.equal(tokens.status,200)
    return tokens.json()
  }
  const readOnly=await connect(undefined,/sin renovación/)
  assert.equal(readOnly.scope,'whatsapp.read')
  assert.equal(readOnly.expires_in,3600)
  assert.ok(!Object.hasOwn(readOnly,'refresh_token'))
  assert.equal((await get('/mcp',{headers:{authorization:'Bearer '+readOnly.access_token}})).status,405)
  const persistent=await connect('whatsapp.read offline_access',/30 días/)
  assert.equal((await get('/mcp',{headers:{authorization:'Bearer '+readOnly.access_token}})).status,401)
  const refresh={grant_type:'refresh_token',refresh_token:persistent.refresh_token}
  const invalid=await exchange({...refresh,scope:'whatsapp.read whatsapp.write'})
  assert.equal((await invalid.json()).error,'invalid_scope')
  t.mock.timers.tick((30*86400-1800)*1000)
  const last=await exchange(refresh)
  assert.equal(last.status,200)
  const renewed=await last.json()
  assert.equal(renewed.expires_in,1800)
  t.mock.timers.tick(1800*1000)
  assert.equal((await exchange({...refresh,refresh_token:renewed.refresh_token})).status,400)
  assert.equal((await get('/mcp',{headers:{authorization:'Bearer '+renewed.access_token}})).status,401)
})

test('Un archivo vinculado rechaza otro número incluso tras reconectar',()=>{
  const db=openArchive()
  try {
    bindPhone(db,'1234:2@s.whatsapp.net')
    bindPhone(db,'1234:5@s.whatsapp.net')
    assert.throws(()=>bindPhone(db,'4321:2@s.whatsapp.net'),/otra cuenta/)
    assert.throws(()=>bindPhone(db,undefined))
    bindPhone(db,'1234@s.whatsapp.net')
  } finally { db.close() }
})

test('Un MCP, un cliente OAuth y dos archivos distintos con el mismo alias',async t=>{
  const root=mkdtempSync(tmpdir()+'/familia-')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const config=(name,mcp)=>writeFileSync(root+'/'+name+'/config.json',JSON.stringify({
    chats:{casa:{mcp,drive:false},oculto:{mcp:false,drive:false}},
    driveEnabled:false,timeZone:'Europe/Dublin',syncMinutes:10
  }))
  const dates={from:'2026-12-26',to:'2026-12-26'}
  for (const name of ['ana','bea']) {
    mkdirSync(root+'/'+name)
    config(name,true)
    const db=openArchive(root+'/'+name+'/archive.sqlite')
    for (const chat of ['casa','oculto']) {
      db.add(chat,[{id:'uno',day:dates.from,time:'10:00:00',sender:null,body:chat+' de '+name}])
    }
    db.close()
  }
  symlinkSync(root+'/ana',root+'/copia')
  for (const path of ['copia','../ana','',undefined]) assert.throws(()=>familySource(root).open(path))
  const {store,get,register,base}=await start(t,root)
  assert.equal((await get('/',{headers:{'x-test-local':'1'}})).status,421)
  assert.throws(()=>store.issue('chatgpt'))
  assert.throws(()=>store.revoke())
  const redirect_uri=redirects.chatgpt
  const {client_id}=await (await register(redirect_uri)).json()
  const exchange=body=>get('/token',{method:'POST',body:new URLSearchParams({client_id,resource,...body})})
  async function connect(pass,name) {
    const code_verifier=randomBytes(32).toString('base64url')
    const code_challenge=createHash('sha256').update(code_verifier).digest('base64url')
    const params=new URLSearchParams({client_id,redirect_uri,resource,response_type:'code',
      code_challenge,code_challenge_method:'S256',scope:'whatsapp.read offline_access'})
    const auth=await get('/authorize?'+params)
    const ticket=(await auth.text()).match(/name="ticket" value="([^"]+)"/)[1]
    const cookie=auth.headers.get('set-cookie').split(';')[0]
    const confirm=profile=>get('/approve',{method:'POST',headers:{origin,cookie},
      body:new URLSearchParams({ticket,pass,profile})})
    assert.equal((await confirm(name==='ana'?'bea':'ana')).status,403)
    const ok=await confirm(name)
    assert.equal(ok.status,303)
    const code=new URL(ok.headers.get('location')).searchParams.get('code')
    const result=await exchange({grant_type:'authorization_code',code,code_verifier,redirect_uri})
    assert.equal(result.status,200)
    return result.json()
  }
  const [ana,bea]=await Promise.all(['ana','bea'].map(name=>connect(store.issue('chatgpt',name),name)))
  async function query(token) {
    const c=new Client({name:'familia',version:'1'})
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp?profile=bea'),{
        requestInit:{headers:{Authorization:'Bearer '+token,'X-Profile':'bea'}}
      }))
      const reply=await c.callTool({name:'search_messages',arguments:{...dates,query:'de',profile:'bea'}})
      return JSON.parse(reply.content[0].text).results.map(row=>row.text)
    } finally { await c.close() }
  }
  assert.deepEqual(await Promise.all([query(ana.access_token),query(bea.access_token)]),[['casa de ana'],['casa de bea']])
  const refresh=({refresh_token})=>exchange({grant_type:'refresh_token',refresh_token})
  const next=await (await refresh(ana)).json()
  assert.deepEqual(await query(next.access_token),['casa de ana'])
  config('ana',false)
  assert.deepEqual(await query(next.access_token),[])
  store.revoke('ana')
  assert.equal((await refresh(next)).status,400)
  for (const {access_token} of [ana,next]) {
    assert.equal((await get('/mcp',{headers:{authorization:'Bearer '+access_token}})).status,401)
  }
  assert.deepEqual(await query(bea.access_token),['casa de bea'])
  assert.equal((await refresh(bea)).status,200)
})
