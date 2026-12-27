# Archivo familiar 0.4 · Guía de producción

**URL común del conector** — `https://wa.example.com/mcp`

La web sirve para acceder a la cuenta, administrar números e invitar a personas. Las conversaciones se consultan desde un asistente MCP. Cada autorización da acceso de lectura a un WhatsApp. No hay herramientas de envío ni tareas de resumen automático. No se usa Google Drive ni una API de IA de pago.

## Primera activación en la VM preparada

1. Crea un [túnel de Cloudflare con nombre](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) en **Networking → Tunnels**. Copia únicamente el token del conector. No instales otro proceso de cloudflared en la VM.
2. En una terminal privada, como el usuario `alicia`, ejecuta los comandos de abajo. Introduce el token en la entrada oculta y después el correo del primer administrador. Se mostrará una invitación privada de un solo uso, válida durante 48 horas. El token y la invitación dan acceso sensible. No los pegues en el chat ni los captures en pantalla.

```bash
cd ~/whatsapp-drive
./prod activar
```

3. En Cloudflare añade al túnel una ruta de aplicación publicada para **wa** en **example.com**, sin limitar la ruta, servicio **HTTP** y destino **127.0.0.1:8787**. El servicio completo es `http://127.0.0.1:8787`. El contenedor del túnel comparte la red del servidor web. No cambies la cabecera Host. Verifica que el nombre de dominio esté libre antes de asignarlo. Usa HTTPS de cara al público, sin caché ni desafíos de inicio de sesión adicionales. OAuth necesita el dominio completo, incluidas las rutas de descubrimiento.
4. Verifica que el túnel está activo en Cloudflare y que la raíz muestra el panel. Una consulta anónima a `/mcp` debe devolver 401. Abre tu invitación en el navegador habitual, crea una contraseña y activa el segundo factor en **Seguridad de la cuenta**. Guarda los códigos de recuperación en privado. Si necesitas reemplazar una invitación de administrador que todavía no se ha usado, ejecuta `./prod admin correo@ejemplo.com`.
5. Como administrador, genera una invitación para cada persona desde el panel y entrégala en privado. El correo identifica a la persona invitada. El panel genera un enlace y el administrador elige cómo compartirlo. El acceso por contraseña se concede a quien posea el enlace.

## Conectar ChatGPT, Claude u otra aplicación

Inicia la conexión desde la cuenta personal del asistente. Añade el servidor MCP con la URL común y autorización OAuth con registro dinámico. Si tu aplicación móvil solo permite utilizar conectores ya añadidos, crea el conector en la web con la misma cuenta. El QR aparece en el navegador de autorización abierto por la aplicación.

1. Inicia sesión en tu cuenta invitada. Si es tu primera vez, pon un nombre al número, revisa las condiciones y pulsa **Vincular WhatsApp**.
2. Con dos dispositivos, abre WhatsApp en tu móvil, entra en **Dispositivos vinculados → Vincular un dispositivo** y escanea el QR que aparece en el otro dispositivo.
3. En un único móvil, despliega **Estoy usando el mismo teléfono**, introduce tu número con el prefijo internacional y solicita el código. Sigue la opción de WhatsApp para vincular por número de teléfono y regresa al navegador. Si WhatsApp no ofrece esa opción, muestra el QR en otra pantalla. No compartas QR ni códigos.
4. Al confirmar la vinculación, elige la cuenta y pulsa **Autorizar lectura**. Comprueba el dominio de retorno. La solicitud del asistente caduca a los 15 minutos. Si caduca, reinicia la autorización. Una vinculación completada se conserva aunque cierres la página.
5. Prueba «Lista mis chats y resume lo que tengo pendiente de contestar hoy. Distingue los mensajes eliminados». Para añadir otro número usa **Añadir otro WhatsApp** y autoriza otra conexión en el cliente si este admite varias.

ChatGPT y Claude tienen retornos preconfigurados. Para otro cliente compatible con descubrimiento, registro dinámico, OAuth 2.0 con PKCE S256 y MCP por HTTP, añade su URL **exacta** de retorno a `callbacks` en la configuración privada. Se admite HTTPS o HTTP en la dirección local de bucle. Revisa antes el proveedor. No uses comodines. El cliente debe admitir `none` o `client_secret_post`. La compatibilidad con todos los clientes no está garantizada. Consulta la [especificación de autorización MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

## Qué se archiva y quién puede consultarlo

- Todos los chats compatibles con texto y enlaces. El historial inicial está limitado a siete días y 1.000 mensajes por ejecución si WhatsApp los entrega. Se excluyen archivos multimedia, estados, canales, mensajes de visualización única y temporales identificables. No siempre hay metadatos suficientes para detectar mensajes temporales. Puede haber huecos por desconexiones, fallos o límites de la cola de escritura.
- Los borrados identificables marcan el mensaje como eliminado. El texto se conserva hasta que expire. La retención inicial es de 90 días por número y se puede ajustar de 1 a 3.650 días. Al acortar el plazo, las consultas dejan de mostrar los mensajes caducados y el mantenimiento limpia periódicamente las filas. Los nombres de chats y los datos de cuenta tienen un ciclo de vida independiente. Los datos pueden permanecer en copias anteriores hasta que roten.
- **El administrador puede autorizar la lectura de las cuentas activas de otros titulares mediante MCP.** Se informa antes de vincular y queda constancia en las autorizaciones recientes del titular. El registro de consultas guarda hora, usuario, referencia de cuenta y acción durante 90 días. No se registra el cuerpo de la consulta ni el del mensaje.
- **Revocar** invalida los permisos actuales de ese número, incluidos los del administrador. Mientras siga habilitado, el administrador puede volver a autorizarse. **Pausar** detiene el receptor e impide nuevas autorizaciones hasta reanudar. Las consultas en curso pueden terminar. Para cerrar la sesión de WhatsApp, retira además el dispositivo desde el teléfono. Para reemplazar una sesión invalidada usa **Volver a vincular** con el mismo número. Cada número queda asociado al perfil inicial.
- La identidad web y los roles de PostgreSQL separan los perfiles. El servicio web común puede derivar las credenciales de los lectores. El operador de la VM y el servicio de copia tienen acceso privilegiado. Las bases activas y las claves de sesión se protegen mediante permisos locales. Se recomienda cifrar el disco. La copia se cifra con age. Cloudflare termina la conexión HTTPS y cada asistente recibe los datos que su cliente consulta.
- [Baileys](https://github.com/WhiskeySockets/Baileys) es un cliente no oficial que funciona como dispositivo vinculado. Puede sufrir cambios incompatibles, desconexiones o restricciones de la cuenta. La aplicación no garantiza una captura completa. Antes de invitar a terceros, haz una prueba con datos no sensibles y comprueba la política de privacidad con cada titular.

## Arquitectura

| Contenedor | Responsabilidad y acceso |
| --- | --- |
| `wa-prod-web` | Panel, identidad, OAuth, seis herramientas MCP y persistencia de eventos. No monta las sesiones de WhatsApp |
| `wa-prod-provider` | Puente local y adaptador de WhatsApp. Una sesión SQLite de dispositivo por número, sin credenciales de PostgreSQL |
| `wa-prod-db` | PostgreSQL 18 sin escucha TCP. Identidades, archivo, roles por número, permisos por fila, OAuth y auditoría |
| `wa-prod-backup` | Copia cifrada sin red. Usa una conexión administrativa de base de datos y únicamente el destinatario público de age |
| `wa-prod-tunnel` | cloudflared con token en fichero. Arranca cuando se configura el token |

Cada receptor mantiene su propia sesión dentro del mismo contenedor de proveedor. Un fallo del proceso puede afectar a todos. La aplicación habla con el puente mediante sockets Unix privados y acepta eventos normalizados. Solo el adaptador conoce el protocolo de WhatsApp. Consulta [el contrato del proveedor](src/providers/README.md) para sustituir Baileys. La sesión SQLite contiene las claves del dispositivo. Los mensajes de producción se guardan en PostgreSQL.

Las cuentas se crean en una instalación independiente de `./wa` y `./familia`. Esos archivos anteriores quedan intactos. No hay importación automática de archivos SQLite históricos. Para esta VM se partió de un perfil familiar vacío y sin teléfono.

## Configuración privada y alertas

Los valores residen en `production-data/config/app/settings.json`. Edítalo solo en la VM y conserva los permisos 600. El ejemplo usa datos ficticios. Omite las claves de Google y el objeto SMTP si no vas a configurarlos todavía.

```json
{
  "origin": "https://wa.example.com",
  "callbacks": [],
  "googleClientId": "identificador-del-cliente",
  "googleClientSecret": "secreto-del-cliente",
  "smtp": {
    "host": "smtp.example.org",
    "port": 465,
    "user": "alertas@example.org",
    "password": "contraseña-de-aplicación",
    "from": "alertas@example.org",
    "to": "administrador@example.org"
  }
}
```

Para Google se necesita un cliente OAuth de aplicación web con retorno exacto `https://wa.example.com/auth/google/callback`. Solo se acepta un correo verificado que corresponda a la invitación. Una persona registrada con contraseña puede vincular Google desde Seguridad. El segundo factor opcional se aplica también con Google.

Tras cambiar ajustes, ejecuta `./prod parar` y `./prod iniciar`. Las alertas necesitan un servidor SMTP propio con TLS. Se notifican fallos persistentes de receptores, mantenimiento y retraso de copias. Un apagado total del host o del propio servicio web requiere monitorización externa. El correo no transporta conversaciones.

## Operación en Linux

Usa un usuario normal, Bash, flock, utilidades GNU y Podman sin privilegios con pasta. También hay selección de Docker con `WA_ENGINE=docker`, pendiente de validación nativa. No se abre ningún puerto en el host. La primera instalación descarga dependencias y las imágenes de PostgreSQL y cloudflared.

```bash
cd ~/whatsapp-drive
./prod preparar
./prod configurar wa.example.com
./prod iniciar
./prod estado
```

En una VM ya configurada omite `preparar` y `configurar`. Para actualizar el código, conserva una copia del paquete anterior y ejecuta `./prod actualizar`. Crea una copia, reconstruye imágenes, detiene, aplica migraciones y comprueba disponibilidad. Al usar las mismas etiquetas locales, ejecutar únicamente `iniciar` no sustituye contenedores que ya estaban activos. Las imágenes base usan etiquetas de versión, revisa los parches antes de cada actualización y vuelve a probar la restauración.

La unidad `scripts/whatsapp-production.service` supone que el proyecto está en `~/whatsapp-drive`. Para instalar en una nueva VM con systemd de usuario ejecuta `loginctl enable-linger "$USER"` y `systemctl --user enable --now "$PWD/scripts/whatsapp-production.service"`. Si la sesión de terminal no accede al bus, usa `systemctl --user --machine="$USER@.host" status whatsapp-production.service`. Esta unidad coordina el arranque y apagado. Para comprobar los contenedores, usa `./prod estado`. El arranque tras un reinicio físico debe verificarse en una ventana de mantenimiento.

## Copias y cambio de VM

Se crea una copia al iniciar el servicio de copias y otra cada hora. Se conservan las 24 últimas en `production-data/backups/`. Las copias manuales también cuentan para la rotación. Los mensajes, las sesiones de WhatsApp, las contraseñas cifradas o derivadas, los roles PostgreSQL y el token del túnel son datos sensibles. Mantén la clave `production-data/keys/recovery.agekey` protegida y guarda otra copia de la clave fuera de la VM. Tras verificarla puedes retirar del host la clave privada y conservar el fichero `backups/recipient` para cifrar nuevas copias.

**Una pérdida completa de la VM también destruye las copias locales.** El objetivo de una hora solo cubre fallos con el almacenamiento recuperable y copias correctas. Vigila el espacio libre. El contenedor usa un sistema temporal en memoria de 2 GiB para la copia y la restauración. Si crece el archivo, ajusta `WA_BACKUP_TMP_GB` y valida el consumo de RAM y el tiempo de copia.

1. Para migrar, deja de abrir sesiones nuevas, ejecuta `./prod copia` y detén la instancia anterior cuanto antes. La copia en línea puede dejar fuera actividad posterior al volcado. Deshabilita el arranque en la VM anterior. No ejecutes dos copias con las mismas sesiones.
2. Transfiere el paquete de código y la copia `.age` a la nueva VM. Transfiere por separado la clave privada. Usa solo copias propias de procedencia comprobada. Cualquiera que conozca el destinatario público podría crear otro archivo cifrado. Verifica su huella mediante un canal de confianza antes de restaurar SQL con privilegios.
3. En una carpeta nueva con el código extraído y sin datos previos, ejecuta lo siguiente.

```bash
./prod preparar
./prod restaurar ~/copia.age ~/recovery.agekey
./prod estado
```

4. Comprueba usuarios, dominio, claves y credenciales restauradas. Las contraseñas, el segundo factor y sus códigos de recuperación vuelven al estado de la copia. Revisa posibles cambios posteriores. Las sesiones web, invitaciones y permisos OAuth se descartan. Las cuentas se restauran en pausa. Si falla la restauración, detén la instalación de destino, conserva aparte el directorio privado parcial e inténtalo en otro destino vacío.
5. Cuando la VM anterior esté apagada, ejecuta `./prod iniciar`. Si se restauró el token, esto reactiva el túnel. Reanuda los receptores desde la web, vuelve a vincular si WhatsApp invalidó una sesión y autoriza de nuevo cada cliente MCP. Verifica las copias y vuelve a instalar el arranque automático.

## Pruebas y código

`npm ci --ignore-scripts` y `npm test` con Node 24 ejecutan las pruebas locales. Dos pruebas de integración requieren PostgreSQL temporal y se ejecutan con `bash scripts/test-storage.sh`. El ensayo adicional `bash db/postgres/test.sh` verifica el diseño base con 50 cuentas ficticias. Para probar las copias usa `WA_BACKUP_TEST_IMAGE=localhost/wa-backup:0.4.0 bash scripts/test-pg-backup.sh`.

Para el recorrido móvil, `bash scripts/test-production.sh` requiere Podman, Chromium, openssl, playwright-core y la ruta del ejecutable en `CHROMIUM_PATH`. Ejecuta el panel real con HTTPS local, un proveedor simulado y PostgreSQL desechable. El retorno OAuth se intercepta dentro de Chromium. No conecta un teléfono real.

Con una cuenta de GitHub autorizada en la CLI, comprueba el destino con `gh auth status` y usa `gh repo create whatsapp-mcp --private --source=. --remote=origin --push` solo si aún no existe el repositorio. Revisa primero el historial y la lista de ficheros versionados. No subas `production-data/`, las copias ni secretos.
