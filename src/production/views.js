import {html,hidden} from './identity-views.js'
export function render(title,body) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${html(title)} · Archivo familiar</title>
  <style>
  *{box-sizing:border-box}body{margin:0;background:#f3f6f4;color:#172e29;font:16px/1.53 system-ui,sans-serif}
  main,header{width:min(100% - 32px,520px);margin:auto}header{display:flex;align-items:center;gap:12px;padding:26px 0;font-weight:650}
  header svg{width:37px;height:37px}header small{margin-left:auto;font-size:.78rem;background:#d9ece3;padding:4px 10px;border-radius:20px}
  main{padding-bottom:50px;overflow-wrap:anywhere}h1,h2{line-height:1.2;letter-spacing:-.03em}
  h1{font-size:clamp(1.6rem,6vw,2rem);margin:.3em 0 .6em}h2{font-size:1.22rem;margin:.5em 0}
  .card{background:white;border:1px solid #dfe7e2;border-radius:18px;padding:clamp(16px,5vw,28px);margin-bottom:16px;box-shadow:0 3px 6px #16313004}
  a{color:#006750;font-weight:600;text-underline-offset:3px}p,label,form{margin:.8em 0}form:last-child{margin-bottom:0}
  input,button,.button,select{width:100%;display:block;min-height:48px;border-radius:10px;font:inherit;padding:.68em .9em;margin:.45em 0;border:1px solid #9faeaa;background:white;color:inherit}
  input[type=checkbox]{display:inline;width:20px;min-height:18px;vertical-align:middle;margin-right:8px;accent-color:#105c49}
  button,.button{background:#08664e;color:white;font-weight:600;text-decoration:none;text-align:center;border:0;cursor:pointer}
  button:hover,.button:hover{background:#094838}.secondary{background:#e8f1ed;color:#124c3b}.secondary:hover{background:#d6e7de}
  label,.field{display:block;font-weight:500}summary{cursor:pointer;color:#115845;font-weight:600;padding:12px 0}
  .row{display:flex;align-items:center;justify-content:space-between;gap:1em;flex-wrap:wrap}
  .error{background:#fff1ed;color:#8e2d17;padding:12px;border-radius:10px}.muted,small{font-size:.92em;color:#526960}
  .status{color:#08664e;font-size:.84em;font-weight:650}code,pre{white-space:pre-wrap;overflow-wrap:anywhere}
  img{display:block;width:min(100%,324px);margin:0 auto}output{display:block;text-align:center;font:700 29px monospace;letter-spacing:.1em}
  .entry{display:flex;align-items:center;padding:12px 4px;margin:0;border-bottom:1px solid #e1e9e4;cursor:pointer}
  .entry[hidden]{display:none}.entry input{flex:none}.entry small{display:block;font-weight:400}
  .entry:has(input:not(:checked)){background:#fff3ec}.save{position:sticky;bottom:0;background:white;padding:6px 0}
  button:disabled{background:#e8f1ed;color:#526960;cursor:default}
  :focus-visible{outline:3px solid #23836a;outline-offset:3px}hr{border:0;border-top:1px solid #e1e9e4;margin:16px 0}
  </style></head><body><header><svg aria-hidden="true" viewBox="0 0 40 40" fill="none">
  <rect width="40" height="40" rx="12" fill="#075745"/><path d="M10 11h20v14H18l-7 5V11M15 16h10m-10 4h6" stroke="white" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>Archivo familiar<small>Solo lectura</small></header>
  <main>${body}</main></body></html>`
}
export function form(action,csrf,ticket,profile,body) {
  return '<form method="post" action="'+html(action)+'">'+hidden('csrf',csrf)+
    hidden('ticket',ticket)+hidden('profile',profile)+body+'</form>'
}
export const noticeVersion=1
export function notice() {
  return `<p>Guardaremos texto, enlaces y los nombres disponibles de los contactos de los chats compatibles. Se incluirán hasta 1.000 mensajes recientes de los últimos 7 días si WhatsApp los entrega.</p>
    <p>La conservación inicial es de 90 días. Si llega un aviso de borrado, el texto archivado se conserva marcado como eliminado.</p>
    <p><strong>El administrador también podrá consultar tus chats por MCP.</strong> Usamos un cliente no oficial de WhatsApp. Puedes pausar la captura y revocar permisos desde este panel.</p>`
}
export const consent=`<label><input type="checkbox" name="consent" value="yes" required>Soy titular de la cuenta y acepto estas condiciones.</label>`
export const refresh=`<script src="/refresh.js" defer></script>`
export const confirmRestart='<label><input type="checkbox" required name="confirm" value="yes">Reemplazar la sesión y revocar permisos</label>'
export function pairView({name,qr,code,formFor,back,state,linked}) {
  const waiting=['qr','connecting','disconnected'].includes(state)
  const prompt = code ? `<p>En WhatsApp abre <b>Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono</b>. Introduce este código.</p>
    <output>${html(code)}</output><p class="muted">No compartas el código con nadie.</p>` :
    qr?`<p>En WhatsApp abre <b>Dispositivos vinculados → Vincular un dispositivo</b> y escanea este QR desde otro dispositivo.</p>
    <img alt="QR privado de vinculación de WhatsApp" src="${qr}">
    <details><summary>Estoy usando el mismo teléfono</summary>
    ${formFor('/pair-code',`<label>Número con prefijo internacional<input name="phone" type="tel" autocomplete="tel" placeholder="+34 600 000 000" required maxlength="24"></label>
    <button>Obtener código de vinculación</button>`)}</details>` :
    waiting ? '<p role="status">Conectando con WhatsApp…</p>' :
    '<p class="error">La sesión ha caducado o no se ha podido conectar. Puedes intentarlo de nuevo con el mismo número.</p>'+
      formFor('/restart',(linked?confirmRestart:'')+'<button>Solicitar otro QR</button>')
  return render('Vincular WhatsApp',`<section class="card"><small>${html(name)}</small><h1>Vincular WhatsApp</h1>
    ${prompt}<hr><a href="${html(back)}">Volver a mis cuentas</a></section>${waiting?refresh:''}`)
}
