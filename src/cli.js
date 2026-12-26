import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { atomicWrite, check, openArchive, parseExport, UserError, validate } from './archive.js'
import { fileName, sync, authorize } from './drive.js'

const [command, alias, path, ownName] = process.argv.slice(2)
const configFile = 'private/config.json'
const help = `./wa init                      Crea la configuración local
./wa demo                      Prueba sin red con mensajes ficticios
./wa import ALIAS RUTA [NOMBRE] Importa un TXT de WhatsApp (día/mes/año)
./wa export                    Genera archivos locales por día
./wa show ALIAS AAAA-MM-DD     Consulta un día en modo de solo lectura
./wa mcp [--demo]              Inicia MCP local por entrada/salida estándar
./wa preview                   Demo ficticia por túnel temporal de Cloudflare
./wa setup https://DOMINIO     Configura el origen HTTPS del servidor remoto
./wa serve [--demo]            Sirve MCP en 127.0.0.1 detrás del proxy HTTPS
./wa code PROVEEDOR [--demo]   Autoriza chatgpt o claude desde la terminal
./wa revoke [--demo]           Invalida los permisos remotos de ese modo
./wa status                    Muestra totales locales y pendientes
./wa google                    Autoriza Google Drive por navegador
./wa sync                      Sube cambios de chats autorizados
./wa discover                  QR experimental e identificadores por terminal
./wa listen                    Recibe mensajes y sincroniza si está habilitado
./wa backup                    Crea una copia cifrada para migrar`

function demo() {
  const db = openArchive()
  try {
    const rows = parseExport('26/12/26, 10:00 - Bea: ¿Confirmamos la comida del domingo?\n' +
      '26/12/26, 10:03 - Alex: Sí, a las 14. Yo reservo.\n[26/12/26, 10:05:07] Bea: Llevo el postre.', 'Alex')
    db.add('prueba', rows)
    console.log(db.render('prueba','2026-12-26'))
    console.log('Mensajes nuevos al repetir la importación:', db.add('prueba', rows))
  } finally { db.close() }
}

async function main() {
  if (!command || command === 'help') return console.log(help)
  if (command === 'demo') return demo()
  if (command === 'init') {
    if (!existsSync(configFile)) {
      if (process.env.WA_PROFILE) {
        atomicWrite(configFile,JSON.stringify({timeZone:'Europe/Dublin',driveEnabled:false,syncMinutes:10,chats:{}},null,2)+'\n')
      } else copyFileSync('config.example.json', configFile)
    }
    chmodSync(configFile, 0o600)
    if (!existsSync('private/archive.sqlite')) openArchive('private/archive.sqlite').close()
    console.log('Configuración en', configFile)
    return
  }
  check(existsSync(configFile), 'Primero ejecuta ./wa init.')
  const config = validate(JSON.parse(readFileSync(configFile, 'utf8')))
  if (command === 'google') return authorize()
  const db = openArchive('private/archive.sqlite', command === 'show')
  try {
    // Impide que un alias reciclado mezcle historiales de dos orígenes.
    for (const [name, chat] of Object.entries(config.chats)) {
      const source = chat.jid || 'txt'
      const previous = db.get('source:'+name)
      check(!previous || previous === source, 'Usa otro alias para cambiar de chat o de origen.')
    }
    if (command === 'preflight') {
      check(process.env.WA_PROFILE && db.get('whatsapp-owner'),'Completa la vinculación del teléfono primero.')
      check(Object.values(config.chats).some(c=>c.jid),'Agrega un chat antes de iniciar la captura.')
    } else if (command === 'select-chat') {
      check(/^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias ?? ''),'Alias inválido.')
      const current = config.chats[alias]
      if (path === 'add') {
        const jid = readFileSync(0,'utf8').trim()
        const previous = db.get('source:'+alias)
        check(!Object.hasOwn(config.chats,alias) && (!previous || previous===jid),'Ese alias ya tiene un origen. Elige otro.')
        config.chats[alias] = {jid,drive:false,mcp:false}
      } else {
        check(Object.hasOwn(config.chats,alias),'Alias no encontrado.')
        if (path==='remove') delete config.chats[alias]
        else {
          check(['on','off'].includes(path),'Opción incorrecta.')
          current.mcp = path==='on'
        }
      }
      atomicWrite(configFile,JSON.stringify(validate(config),null,2)+'\n')
      console.log(path==='remove'?'Se ha retirado el chat. Se conserva el archivo previo.':
        'Chat '+alias+' · MCP '+(config.chats[alias].mcp?'permitido':'desactivado'))
    } else if (command === 'show') {
      check(Object.hasOwn(config.chats, alias) && /^\d{4}-\d{2}-\d{2}$/.test(path),
        'Uso: ./wa show ALIAS AAAA-MM-DD')
      process.stdout.write(db.render(alias, path))
    } else if (command === 'import') {
      check(Object.hasOwn(config.chats, alias) && !config.chats[alias].jid && path,
        'Indica un alias configurado sin jid y una ruta de archivo.')
      const rows = parseExport(readFileSync(path, 'utf8'), ownName)
      db.set('source:'+alias, 'txt')
      console.log('Mensajes nuevos:', db.add(alias, rows))
    } else if (command === 'export') {
      mkdirSync('private/export', { recursive:true })
      let count = 0
      for (const { chat,day } of db.days()) {
        if (!Object.hasOwn(config.chats, chat)) continue
        atomicWrite('private/export/'+fileName(chat,day), db.render(chat,day))
        count++
      }
      console.log('Archivos generados en private/export:', count)
    } else if (command === 'status') {
      console.log('Archivos diarios locales:', db.days().length)
      console.log('Drive:', config.driveEnabled ? 'habilitado' : 'desactivado')
      console.log('Archivos pendientes de chats con drive=true:', db.pending().filter(r => config.chats[r.chat]?.drive).length)
    } else if (command === 'sync') {
      console.log('Archivos subidos:', await sync(db, config))
    } else if (command === 'discover' || command === 'listen') {
      const { listen } = await import('./whatsapp.js')
      if (command === 'listen') {
        for (const [name,c] of Object.entries(config.chats)) if (c.jid) db.set('source:'+name,c.jid)
      }
      await listen(config, db, command === 'discover')
    } else throw new UserError(help)
  } finally { db.close() }
}

main().catch(e => {
  // Evitar que excepciones HTTP, OAuth o de WhatsApp impriman datos privados.
  console.error(e instanceof UserError ? e.message :
    e instanceof SyntaxError ? 'Formato JSON incorrecto. Revisa los archivos de configuración.' :
    'No se pudo completar la operación. Revisa rutas, permisos, red y credenciales.')
  process.exitCode = 1
})
