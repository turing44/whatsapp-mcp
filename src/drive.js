import { OAuth2Client } from 'google-auth-library'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { atomicWrite, check, sha, UserError } from './archive.js'

const scope = 'https://www.googleapis.com/auth/drive.file'
const redirect = 'http://127.0.0.1:53682/'
const tokenPath = 'private/google-token.json'
const files = 'https://www.googleapis.com/drive/v3/files'
const uploads = 'https://www.googleapis.com/upload/drive/v3/files'
const folderType = 'application/vnd.google-apps.folder'

function oauth() {
  check(existsSync('private/google-client.json'), 'Falta private/google-client.json. Consulta docs/es/personal.md.')
  const app = JSON.parse(readFileSync('private/google-client.json', 'utf8')).installed
  check(app?.client_id && app.client_secret, 'Usa un cliente OAuth de escritorio.')
  return new OAuth2Client(app.client_id, app.client_secret, redirect)
}

export async function authorize() {
  const client = oauth()
  const state = randomBytes(32).toString('hex')
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync()
  const url = client.generateAuthUrl({
    scope, state, access_type: 'offline', prompt: 'consent',
    code_challenge: codeChallenge, code_challenge_method: 'S256'
  })
  const server = createServer()
  let timeout
  try {
    const code = await new Promise((resolve, reject) => {
      server.on('error', reject)
      server.on('request', (req, res) => {
        const query = new URL(req.url, redirect).searchParams
        if (req.method !== 'GET' || query.get('state') !== state) {
          res.writeHead(400).end('Solicitud incorrecta.')
          return
        }
        res.writeHead(200, { 'Content-Type':'text/plain; charset=utf-8', 'Cache-Control':'no-store' })
        res.end('Vuelve a la terminal para comprobar el resultado.')
        if (query.get('code')) resolve(query.get('code'))
        else reject(new UserError('Autorización cancelada.'))
      })
      server.listen(53682, '127.0.0.1', () => console.log('Abre en tu navegador privado:\n' + url))
      timeout = setTimeout(() => reject(new UserError('Autorización caducada.')), 300000)
    })
    const { tokens } = await client.getToken({ code, codeVerifier })
    check(tokens.refresh_token, 'Google no devolvió permiso de acceso persistente.')
    atomicWrite(tokenPath, JSON.stringify({ refresh_token: tokens.refresh_token }))
    console.log('Drive autorizado. La subida se controla en private/config.json.')
  } finally {
    clearTimeout(timeout)
    server.close()
  }
}

export function googleRequest() {
  const client = oauth()
  check(existsSync(tokenPath), 'Ejecuta ./wa google antes de sincronizar.')
  client.setCredentials(JSON.parse(readFileSync(tokenPath, 'utf8')))
  return async (url, opts = {}) => {
    const access = await client.getAccessToken()
    check(access.token, 'Vuelve a autorizar Google.')
    const response = await fetch(url, {
      method: opts.method, body: opts.body, redirect: 'error', signal: AbortSignal.timeout(45000),
      headers: { Authorization: 'Bearer '+access.token, 'Content-Type':opts.type ?? 'application/json' }
    })
    if (response.status === 404 && opts.missing) return null
    check(response.ok, 'Error de Drive (HTTP '+response.status+'). Revisa la autorización y los permisos.')
    return response.json()
  }
}

async function reservedId(db, request, key) {
  if (!db.get(key)) {
    const { ids } = await request(files+'/generateIds?count=1&space=drive')
    check(ids?.[0], 'No se pudo reservar un ID de Drive.')
    db.set(key, ids[0])
  }
  return db.get(key)
}

async function metadata(db, request, key) {
  const id = await reservedId(db, request, key)
  const existing = await request(files+'/'+id+'?fields=id,trashed,ownedByMe,shared,parents,mimeType', { missing:true })
  check(existing || !db.get('created:'+key), 'Falta un archivo de Drive. Comprueba la cuenta y la papelera.')
  if (existing) {
    check(existing.ownedByMe && existing.shared === false && !existing.trashed,
      'Se ha detenido la subida. El destino debe ser privado, tuyo y estar fuera de la papelera.')
  }
  return { id, existing }
}

async function folder(db, request) {
  const { id, existing } = await metadata(db, request, 'folder')
  if (existing) check(existing.mimeType === folderType, 'Carpeta de Drive incorrecta.')
  else {
    await request(files, { method:'POST', body:JSON.stringify({ id, name:'WhatsApp - Consultas', mimeType:folderType }) })
  }
  db.set('created:folder','1')
  return id
}

export const fileName = (chat, day) => `WA_${chat}_${day}.txt`
async function upload(db, request, parent, name, content) {
  check(Buffer.byteLength(content) <= 4800000, 'El archivo diario supera 4,8 MB. Revisa la exportación local.')
  const { id, existing } = await metadata(db, request, name)
  if (existing) {
    check(existing.parents?.includes(parent) && existing.mimeType === 'text/plain',
      'El archivo de Drive se ha movido o convertido. Revisa el destino.')
    await request(uploads+'/'+id+'?uploadType=media', {
      method:'PATCH', type:'text/plain; charset=UTF-8', body:content
    })
  } else {
    const boundary = randomBytes(24).toString('hex')
    const info = { id, name, parents:[parent], mimeType:'text/plain' }
    await request(uploads+'?uploadType=multipart', {
      method:'POST', type:'multipart/related; boundary='+boundary,
      body:[ '--'+boundary, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(info),
        '--'+boundary, 'Content-Type: text/plain; charset=UTF-8', '', content, '--'+boundary+'--', '' ].join('\r\n')
    })
  }
  db.set('created:'+name, '1')
}

export async function sync(db, config, request) {
  check(config.driveEnabled === true, 'Drive desactivado en private/config.json.')
  const pending = db.pending().filter(({chat}) => config.chats[chat]?.drive === true)
  if (!pending.length) return 0
  request ??= googleRequest()
  const parent = await folder(db, request)
  let count = 0
  for (const { chat, day } of pending) {
    const content = db.render(chat, day)
    await upload(db, request, parent, fileName(chat, day), content)
    // Pueden haber llegado mensajes mientras Drive procesaba la petición.
    if (sha(db.render(chat, day)) === sha(content)) db.done(chat, day)
    count++
  }
  return count
}
