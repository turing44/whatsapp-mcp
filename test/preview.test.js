import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,writeFileSync,symlinkSync,copyFileSync,existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

test('Preview utiliza exclusivamente la demo y detecta la URL temporal sin abrir un túnel real', {timeout:15000},async t=>{
  const dir=mkdtempSync(tmpdir()+'/wa-preview-')
  copyFileSync('wa',dir+'/wa')
  symlinkSync(resolve('src'),dir+'/src')
  // Simula los mensajes de la herramienta y conserva el destino solo para el test.
  writeFileSync(dir+'/cloudflared',`#!/bin/sh
echo "$4" > destino
echo ' | https://prueba-local.trycloudflare.com |' >&2
exec sleep 20
`,{mode:0o700})
  const proc=spawn('./wa',['preview'],{
    cwd:dir,env:{PATH:dir+':/usr/bin:/bin'},stdio:['ignore','ignore','pipe']
  })
  t.after(()=>proc.kill())
  let log=''
  for await (const data of proc.stderr) {
    log+=data
    if (log.includes('code claude --demo')) break
  }
  assert.match(log,/https:\/\/prueba-local\.trycloudflare\.com\/mcp/)
  const {readFileSync}=await import('node:fs')
  const url=readFileSync(dir+'/destino','utf8').trim()
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/)
  const active=dir+'/private/.demo-'+process.getuid()+'/.mcp-active'
  assert.equal(readFileSync(active,'utf8'),'https://prueba-local.trycloudflare.com')
  assert.match(await (await fetch(url)).text(),/Servidor MCP disponible/)
  const endpoint=await fetch(url+'/.well-known/oauth-protected-resource/mcp')
  assert.equal((await endpoint.json()).resource,'https://prueba-local.trycloudflare.com/mcp')
  assert.equal((await fetch(url+'/mcp')).status,401)
  assert.ok(!existsSync(dir+'/private/archive.sqlite'))
  assert.ok(!existsSync(dir+'/private/mcp/auth.sqlite'))
  const exited=once(proc,'exit')
  proc.kill('SIGTERM')
  assert.equal((await exited)[0],0)
  assert.ok(!existsSync(active))
})
