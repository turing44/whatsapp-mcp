export function html(value) {
    return String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char])
}

export function hidden(name, value) {
    return '<input type="hidden" name="' + html(name) + '" value="' + html(value) + '">'
}

export function csrfField(csrf) {
    return hidden('csrf', csrf)
}

function form(path, csrf, body) {
    return '<form method="post" action="' + html(path) + '">' + csrfField(csrf) + body + '</form>'
}

function button(label) {
    return '<button class="button" type="submit">' + html(label) + '</button>'
}

function field(label, input) {
    return '<label class="field">' + html(label) + input + '</label>'
}

export function notice(message) {
    return message ? '<p class="error" role="alert">' + html(message) + '</p>' : ''
}

const password = '<input name="password" type="password" minlength="12" maxlength="1024" autocomplete="new-password" required>'
const currentPassword = '<input name="current" type="password" maxlength="1024" autocomplete="current-password" required>'

export function loginView(csrf, next, google, invite, error) {
    const nextField = hidden('next', next)
    return '<section class="card"><h1>Iniciar sesión</h1>' + notice(error) +
        form('/login', csrf, nextField +
            field('Correo electrónico', '<input name="email" type="email" autocomplete="username" required maxlength="254">') +
            field('Contraseña', '<input name="password" type="password" autocomplete="current-password" required maxlength="1024">') +
            button('Entrar')) +
        (google ? form('/auth/google/start', csrf, nextField + button('Entrar con Google')) : '') +
        (invite ? '<p><a href="/invite?next=' + encodeURIComponent(next) + '">Usar la invitación</a></p>' :
            '<p class="muted">Si todavía no tienes cuenta, abre el enlace privado de tu invitación.</p>') +
        '</section>'
}

export function inviteView(csrf, next, email, google, error) {
    const nextField = hidden('next', next)
    return '<section class="card"><h1>Activar mi cuenta</h1><p>' + html(email) + '</p>' + notice(error) +
        form('/invite', csrf, nextField + field('Crea una contraseña', password) +
            '<p class="muted">Utiliza al menos 12 caracteres.</p>' + button('Activar cuenta')) +
        (google ? form('/auth/google/start', csrf, nextField + hidden('mode', 'invite') + button('Activar con Google')) : '') +
        '</section>'
}

export function mfaView(csrf, error) {
    return '<section class="card"><h1>Segundo factor</h1>' + notice(error) +
        form('/login/2fa', csrf, field('Código de autenticación o de recuperación',
            '<input required name="code" maxlength="32" autocomplete="one-time-code" spellcheck="false" autocapitalize="off">') +
            button('Confirmar')) + '</section>'
}

export function securityView({ csrf, email, passwordSet, googleEnabled, googleLinked, secondFactor, recent, apps, appClosed, message }) {
    return '<section class="card"><h1>Seguridad de mi cuenta</h1><p>' + html(email) + '</p>' +
        notice(message) +
        '<h2>Segundo factor</h2>' +
        (secondFactor ? '<p>La verificación en dos pasos está activada.</p>' : '<p>Usa una aplicación de autenticación para activar la verificación en dos pasos.</p>') +
        (recent && !secondFactor ? form('/security/2fa/setup', csrf, button('Configurar el segundo factor')) : '') +
        '<h2>Contraseña</h2>' +
        (recent ? form('/security/password', csrf, (passwordSet ? field('Contraseña actual', currentPassword) : '') +
            field('Nueva contraseña', password) + button(passwordSet ? 'Cambiar contraseña' : 'Crear contraseña')) :
            '<p>Vuelve a iniciar sesión para cambiar la configuración de seguridad.</p>') +
        (googleEnabled ? '<h2>Google</h2>' + (googleLinked ? '<p>Tu cuenta está vinculada.</p>' :
            (recent ? form('/auth/google/start', csrf, hidden('mode', 'link') + button('Vincular cuenta de Google')) : '<p>Vuelve a iniciar sesión para vincular tu cuenta de Google.</p>')) : '') +
        '<h2>Aplicaciones MCP</h2>' +
        (appClosed ? '<p role="status">Accesos de la aplicación revocados.</p>' : '') +
        (apps.length ? apps.map(app =>
            form('/security/application', csrf, '<p><code>' + html(app.callback) +
                '</code> · ' + html(app.id.slice(0, 8)) + '</p>' + hidden('client_id', app.id) + button('Cerrar esta aplicación'))
        ).join('') : '<p>No tienes aplicaciones conectadas ni solicitudes activas.</p>') +
        '<h2>Cierre de emergencia</h2><p>Cierra tus sesiones web y revoca tus accesos MCP y autorizaciones pendientes en todos los perfiles.</p>' +
        form('/security/emergency', csrf, field('Confirmo el cierre de todos mis accesos',
            '<input required name="confirm" type="checkbox" value="yes">') + button('Cerrar todos mis accesos')) +
        form('/logout', csrf, button('Cerrar sesión')) + '<p><a href="/">Volver</a></p></section>'
}

export function enrollmentView(csrf, secret, qrData, error) {
    return '<section class="card"><h1>Configurar el segundo factor</h1>' + notice(error) +
        '<p>Abre tu aplicación de autenticación. Escanea el código QR o copia la clave.</p>' +
        '<img src="' + html(qrData) + '" alt="Código QR de la aplicación de autenticación" width="220" height="220">' +
        '<p><code>' + html(secret) + '</code></p>' +
        form('/security/2fa/confirm', csrf, field('Código de seis cifras',
            '<input required name="code" maxlength="6" inputmode="numeric" autocomplete="one-time-code">') +
            button('Activar')) + '<p><a href="/security">Cancelar</a></p></section>'
}

export function recoveryView(codes) {
    return '<section class="card"><h1>Segundo factor activado</h1>' +
        '<p>Guarda estos códigos en un lugar seguro. Cada código sustituye al segundo factor una sola vez.</p><ul>' +
        codes.map(code => '<li><code>' + html(code) + '</code></li>').join('') +
        '</ul><p><a href="/security">Continuar</a></p></section>'
}
