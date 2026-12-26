import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createTools,openSource } from '../src/mcp/tools.js'
import { openArchive,parseExport } from '../src/archive.js'

const dates = { from:'2026-12-25',to:'2026-12-26' }
export function client() { return new Client({name:'test',version:'1'}) }
export async function call(c,name,args={}) {
  const result = await c.callTool({name,arguments:args})
  assert.ok(!result.isError,result.content[0].text)
  return JSON.parse(result.content[0].text)
}

test('El cliente oficial inicia ./wa mcp --demo y consulta las seis herramientas de lectura',async t=>{
  const c=client()
  await c.connect(new StdioClientTransport({command:'./wa',args:['mcp','--demo']}))
  t.after(()=>c.close())
  const {tools}=await c.listTools()
  assert.equal(tools.length,6)
  assert.ok(tools.every(tool=>tool.annotations.readOnlyHint && !tool.annotations.destructiveHint))
  assert.equal((await call(c,'get_status')).demo,true)
  const chats=await call(c,'list_chats')
  assert.equal(chats.results.length,2)
  const first=await call(c,'get_messages',{ ...dates,chat:'excursion',limit:2 })
  assert.equal(first.next_offset,2)
  const second=await call(c,'get_messages',{ ...dates,chat:'excursion',offset:first.next_offset })
  assert.equal(second.results.length,1)
  assert.equal(second.next_offset,null)
  const hit=await call(c,'search_messages',{ ...dates,query:'ESTACION' })
  assert.equal(hit.results.length,1)
  assert.equal(hit.results[0].author,'Yo')
  const part=await call(c,'get_message_part',{chat:'excursion',id:hit.results[0].id})
  assert.match(part.text,/09:30/)
  assert.deepEqual((await call(c,'get_pending_replies')).results.map(r=>r.chat),['excursion'])
  for (const date of ['2026-02-31','2024-01-01','2026-12-29']) {
    assert.ok((await c.callTool({name:'get_messages',arguments:{...dates,from:date,chat:'excursion'}})).isError)
  }
})

test('SQLite en solo lectura, filtros dinámicos, grupos y paginación de mensajes largos',async t=>{
  const dir=mkdtempSync(tmpdir()+'/wa-mcp-')
  const config={timeZone:'Europe/Dublin',driveEnabled:false,syncMinutes:10,
    chats:{ publico:{drive:false,mcp:true}, privado:{drive:true},grupo:{jid:'111@g.us',mcp:true,drive:false} }}
  const write=()=>writeFileSync(dir+'/config.json',JSON.stringify(config))
  write()
  const db=openArchive(dir+'/archive.sqlite')
  db.set('source:publico','txt')
  db.add('privado',parseExport('25/12/26, 13:15 - Usuario: oculto'))
  db.add('grupo',parseExport('25/12/26, 13:15 - Usuario: grupo'))
  const source=openSource(false,dir)
  assert.throws(()=>source.db.exec('DELETE FROM messages'),/readonly/)
  const c=client()
  const [a,b]=InMemoryTransport.createLinkedPair()
  const server=createTools(source)
  await server.connect(a)
  await c.connect(b)
  t.after(async()=>{ await c.close(); await server.close(); source.db.close(); db.close() })
  db.add('publico',parseExport('25/12/26, 10:01 - Usuario: '+ 'z'.repeat(1600)+'final'))
  const result=await call(c,'get_messages',{chat:'publico',...dates})
  assert.equal(result.results[0].truncated,1)
  const params={chat:'publico',id:result.results[0].id,start:1600}
  assert.equal((await call(c,'get_message_part',params)).text,'final')
  assert.deepEqual((await call(c,'get_pending_replies')).results.map(r=>r.chat),['publico'])
  assert.equal((await call(c,'get_pending_replies',{include_groups:true})).results.length,2)
  assert.equal((await call(c,'search_messages',{...dates,query:'oculto'})).results.length,0)
  assert.ok((await c.callTool({name:'get_messages',arguments:{...dates,chat:'privado'}})).isError)
  config.chats.publico.mcp=false
  write()
  assert.ok((await c.callTool({name:'get_message_part',arguments:params})).isError)
  config.chats.publico.mcp='false'
  write()
  assert.ok((await c.callTool({name:'list_chats',arguments:{}})).isError)
})
