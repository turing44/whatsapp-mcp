# Archivo familiar 0.5 · Guía de producción

[English](../production.md) · **Español**

**URL común del conector** — `https://wa.example.com/mcp`

> `wa.example.com` es un ejemplo. Sustitúyelo por tu dominio.

La web sirve para acceder a la cuenta, administrar números e invitar a personas. Las conversaciones se consultan desde un asistente MCP. Cada autorización da acceso de lectura a un WhatsApp. No hay herramientas de envío ni tareas de resumen automático. No se usa Google Drive ni una API de IA de pago.

**Si vienes de la versión 0.4**, revisa [los cambios y las autorizaciones](cambios-0.5.md). Aplica `./prod actualizar` antes de activar la dirección pública. Los clientes requieren una autorización nueva.

## Primera activación en la VM preparada

1. Crea un [túnel de Cloudflare con nombre](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) en **Networking → Tunnels**. Copia únicamente el token del conector. No instales otro proceso de cloudflared en la VM.
2. En una terminal privada, como tu usuario normal, ejecuta los comandos de abajo. Introduce el token en la entrada oculta y después el correo del primer administrador. Se mostrará una invitación privada de un solo uso, válida durante 48 horas. El token y la invitación dan acceso sensible. No los pegues en el chat ni los captures en pantalla.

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

## Conexión con el asistente

En el navegador de autorización, deja marcada **Mantener la conexión** si quieres que el asistente pueda renovar el acceso. El permiso de lectura sigue limitado a una hora por credencial. Cada renovación válida entrega otra credencial de renovación de un solo uso y reinicia el plazo de 30 días. Si quitas la marca o el cliente no admite renovación, la autorización dura como máximo una hora. En **Mis cuentas** verás el estado del permiso de cada aplicación, el vencimiento en UTC y, cuando se produzca, la última renovación. Puedes revocar los permisos en cualquier momento.

Las autorizaciones anteriores conservan sus límites. Si aparece **Sin renovación**, vuelve a autorizar el conector en ChatGPT y mantén la casilla marcada. Esto no requiere otro QR de WhatsApp. El servidor admite clientes registrados con `refresh_token` aunque solo pidan `whatsapp.read`. El cliente tiene que guardar y utilizar la credencial emitida. Si vuelve a pedir acceso, comprueba el panel y consulta la [guía de OpenAI sobre renovación](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

## Consultas para resumir conversaciones

Para resumir el día prueba «Usa get_digest para resumir mis WhatsApps de hoy por conversación y señalar lo urgente». En [ChatGPT web](https://chatgpt.com/) abre la conexión y pulsa **Actualizar** o **Refresh** para que detecte la herramienta. Comprueba que aparece `get_digest` e inicia una conversación nueva. Consulta la [guía de actualización de OpenAI](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/#refresh-metadata).

- `get_digest` reúne el texto de los chats permitidos en una sola consulta paginada. ChatGPT o Claude redactan el resumen. No se contrata otra API ni se guardan resúmenes o resultados en caché.
- Sin opciones utiliza el día actual del perfil. Admite `period` con `today`, `yesterday` o `last_7_days`. También admite `from` y `to` juntos, hasta 31 días inclusivos. Para limitar la lectura usa `kind` con `direct` o `group`, o indica un solo chat mediante `chat` o `name`. El nombre se busca sin distinguir tildes o mayúsculas y se prefiere la coincidencia exacta. Si hay varias candidatas se devuelven opciones sin texto para que elijas el chat.
- Cada página agrupa hasta 250 mensajes y limita los bloques a 24 KiB antes de añadir los metadatos. Cada chat tiene su propio directorio de autores por página. Para comparar autores entre páginas usa `author_id` dentro del mismo chat. Sigue `next_cursor` con los mismos filtros y recupera las continuaciones de mensajes largos con `get_message_part`. Se mantienen las advertencias de cobertura del archivo.
- Para localizar una frase usa `search_messages`. Para pendientes usa directamente `get_pending_replies`. Las herramientas anteriores siguen disponibles y las consultas paginadas devuelven por defecto hasta 50 registros.

## Acceso a contactos

En **Mis cuentas → Acceso a contactos** busca un nombre o filtra por tipo, desmarca las entradas que quieras ocultar y pulsa **Guardar cambios**. Todos los contactos nuevos se permiten por defecto. El filtro **Sin acceso** permite revisar y revertir la selección. Los cambios se aplican en PostgreSQL desde la siguiente consulta, para todos los clientes y administradores MCP de ese perfil. Solo el titular puede modificar las excepciones. El cambio invalida los cursores de paginación anteriores y mantiene las autorizaciones.

- Desmarcar una persona oculta el chat directo completo y los mensajes identificados como suyos en grupos, incluidos los que lleguen después. Desmarcar un grupo oculta únicamente ese grupo.
- La lista incluye los chats del archivo y las personas identificadas en grupos. Cuando falta un nombre, usa el seudónimo y el grupo de ejemplo. Una persona puede tener dos identificadores mientras WhatsApp no comunique su equivalencia. Si aparecen separados, desmarca ambos. Al unificarlos prevalece la restricción.
- La captura y la conservación continúan. Volver a marcar la casilla da acceso al historial conservado. Las menciones, citas copiadas por otras personas, resultados de consultas ya iniciadas y textos ya entregados a un asistente pueden seguir visibles.

## Nombres de contactos

El MCP da prioridad al nombre que guardaste en tu agenda cuando WhatsApp lo comparte con el dispositivo vinculado. Si ves un nombre de perfil, entra como titular en **Mis cuentas** y pulsa **Actualizar nombres de la agenda** con la sesión conectada. Espera al menos un minuto entre intentos. Haz otra consulta a tu asistente desde la primera página. El permiso MCP y la sesión de WhatsApp se mantienen.

- En conversaciones individuales, `list_chats` devuelve `saved_contact` para indicar si se ha encontrado un nombre guardado. Si falta, se utiliza el título disponible del chat o el nombre de perfil.
- En grupos se conserva el título del grupo. Si se desconoce el nombre del remitente, se mantiene su seudónimo. `from_me` distingue los mensajes propios, incluso con contactos llamados «Yo». Para distinguir homónimos dentro de un chat, usa `author_id`.
- El refresco procesa en memoria los contactos que WhatsApp entrega. Guarda únicamente nombres asociados a chats individuales o remitentes del archivo, separados por perfil. Los permisos MCP también permiten ver estos nombres. Se aplican a los mensajes anteriores y se conservan en las copias cifradas. Si un contacto deja de aparecer en la agenda, puede mantenerse el último nombre conocido. Los cambios hechos en el panel no editan la agenda del teléfono.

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
| `wa-prod-web` | Panel, identidad, OAuth, siete herramientas MCP y persistencia de eventos. No monta las sesiones de WhatsApp |
| `wa-prod-provider` | Puente local y adaptador de WhatsApp. Sesión y cola SQLite por número, sin credenciales de PostgreSQL |
| `wa-prod-db` | PostgreSQL 18 sin escucha TCP. Identidades, archivo, roles por número, permisos por fila, OAuth y auditoría |
| `wa-prod-backup` | Copia cifrada sin red. Usa una conexión administrativa de base de datos y únicamente el destinatario público de age |
| `wa-prod-tunnel` | cloudflared con token en fichero. Arranca cuando se configura el token |

Cada receptor mantiene su propia sesión dentro del mismo contenedor de proveedor. Un fallo del proceso puede afectar a todos. La aplicación habla con el puente mediante sockets Unix privados y acepta eventos normalizados. Solo el adaptador conoce el protocolo de WhatsApp. Consulta [el contrato del proveedor](proveedor-whatsapp.md) para sustituir Baileys. La sesión SQLite contiene las claves del dispositivo. Los mensajes de producción se guardan en PostgreSQL.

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

| Comando | Función |
| --- | --- |
| `./prod preparar` | Construir las imágenes |
| `./prod configurar DOMINIO` | Inicializar un entorno privado |
| `./prod iniciar` | Iniciar y aplicar las migraciones |
| `./prod parar` | Apagar sin borrar datos |
| `./prod estado` | Comprobar servicios, túnel y última copia |
| `./prod actualizar` | Copiar, reconstruir y reiniciar los servicios |
| `./prod activar` | Configurar el túnel y crear la primera invitación |
| `./prod admin CORREO` | Crear una invitación privada de administrador |
| `./prod token` | Guardar en privado el token de Cloudflare |
| `./prod copia` | Crear una copia local cifrada |
| `./prod verificar COPIA CLAVE` | Ensayar la recuperación en un destino desechable |
| `./prod restaurar COPIA CLAVE` | Recuperar en una instalación vacía |
| `./prod corte` | Detener la fuente y producir la última copia de migración |
| `./prod cancelar-corte` | Volver a habilitar el arranque en la fuente |
| `./prod privacidad` | Exportar bajas, exclusiones y plazos vigentes |
| `./prod revisar FICHERO` | Aplicar bajas, exclusiones y plazos antes de publicar |
| `./prod publicar` | Publicar el túnel tras una restauración |

En una VM ya configurada, conserva el paquete anterior, comprueba la copia y ejecuta `./prod actualizar`. La actualización conserva el bloqueo de la instalación, construye las imágenes, detiene el acceso y deja una copia `wa-update-*.age` fuera de la rotación antes de migrar. Aplica las migraciones pendientes en una transacción. Las imágenes se identifican por su contenido. Revisa y actualiza las versiones fijadas antes de publicar cada nueva versión.

Si el proceso se interrumpe, reanuda con el mismo código y `./prod actualizar`. Si un contenedor quedó en un estado de cierre erróneo, usa primero `./prod parar`. Si falla la migración sin modificar el esquema, el lanzador intenta arrancar las imágenes anteriores. Si el esquema ya se confirmó, conserva los datos y la copia previa. Para recuperar la versión anterior, levanta un destino separado compatible con el esquema anterior y valida la restauración antes de cambiar el tráfico. Conserva la instalación original hasta comprobar los mensajes y permisos posteriores a la copia. No reutilices el directorio con otro motor ni otro nombre de instalación.

La unidad `scripts/whatsapp-production.service` supone que el proyecto está en `~/whatsapp-drive`. Para instalar en una nueva VM con systemd de usuario ejecuta `loginctl enable-linger "$USER"` y `systemctl --user enable --now "$PWD/scripts/whatsapp-production.service"`. Si la sesión de terminal no accede al bus, usa `systemctl --user --machine="$USER@.host" status whatsapp-production.service`. Esta unidad coordina el arranque y apagado. Para comprobar los contenedores, usa `./prod estado`. El arranque tras un reinicio físico debe verificarse en una ventana de mantenimiento.

## Copias y cambio de VM

Se crea una copia al iniciar el servicio de copias y otra cada hora. Se conservan las 24 últimas en `production-data/backups/`. Las copias manuales también cuentan para la rotación. Los mensajes, las sesiones de WhatsApp, las contraseñas cifradas o derivadas, los roles PostgreSQL y el token del túnel son datos sensibles. Mantén la clave `production-data/keys/recovery.agekey` protegida y guarda otra copia de la clave fuera de la VM. Tras verificarla puedes retirar del host la clave privada y conservar el fichero `backups/recipient` para cifrar nuevas copias.

**Una pérdida completa de la VM también destruye las copias locales.** El objetivo de una hora solo cubre fallos con el almacenamiento recuperable y copias correctas. Vigila el espacio libre. El contenedor usa un sistema temporal en memoria de 2 GiB para la copia y la restauración. Si crece el archivo, ajusta `WA_BACKUP_TMP_GB` y valida el consumo de RAM y el tiempo de copia.

La copia periódica toma primero las sesiones y las colas y después vuelca PostgreSQL. Puede repetir eventos o dejar fuera actividad posterior. El servicio verifica tamaño y huella de la última copia cada cinco minutos y publica el resultado para las alertas. `./prod estado` vuelve a comprobarla. Programa ensayos periódicos con `./prod verificar ~/copia.age ~/recovery.agekey` y la clave privada bajo tu control. El ensayo usa una base desechable y no abre el túnel. Las copias finales y previas a actualizaciones se conservan aparte. Revisa su espacio y caducidad.

### Migración planificada

1. En el origen, desactiva el arranque automático y evita nuevas operaciones. Conserva el código exacto de la versión que se va a trasladar. Ejecuta el corte y exporta el inventario privado después de que termine.

```bash
umask 077
./prod corte
./prod privacidad > ~/privacidad.json
```

El corte cierra el túnel y la web, mantiene disponible la escritura de los eventos ya recibidos y detiene los receptores. Una cola pendiente impide completar la copia final. En ese caso, con el destino apagado, ejecuta `./prod cancelar-corte`, `./prod parar` y `./prod iniciar`, recupera la conexión y espera a que se vacíen las colas antes de repetir. No ejecutes dos copias con las mismas sesiones.

2. Transfiere el código, el archivo final `wa-migration-*.age` y el inventario a la nueva VM. Lleva la clave privada por separado. Verifica por un canal de confianza la huella SHA-256 mostrada por el corte y la procedencia del inventario. Restaurar SQL implica privilegios administrativos. La validación del inventario comprueba el origen, la fecha y el corte, pero no sustituye un canal de confianza.

3. En una carpeta nueva con el código extraído y sin datos previos, usa la copia final como `~/copia.age`.

```bash
./prod preparar
./prod restaurar ~/copia.age ~/recovery.agekey
./prod revisar ~/privacidad.json
./prod iniciar
./prod estado
```

Si se interrumpe la restauración, repite `./prod restaurar` con los mismos archivos. Un marcador impide arrancar el destino a medias. Si los datos discrepan, conserva el directorio para diagnóstico y vuelve a un destino vacío. La revisión requiere el inventario de versión 3 generado con esta actualización. Aplica las bajas, el plazo de conservación más corto y la unión de las exclusiones de la copia y el inventario. Si se recupera una copia anterior, revisa las casillas antes de reautorizar el MCP. Para una copia periódica antigua se necesita un inventario vigente de la misma instalación, posterior a la copia. Guarda también ese inventario fuera de la VM y actualízalo al cambiar bajas, plazos o excepciones de contactos. Si lo has perdido, mantén el servicio privado hasta reconstruir esas decisiones de forma fiable.

4. El destino arranca sin publicar. Revisa el dominio, las credenciales y los cambios posteriores a la copia. Contraseñas, segundo factor y códigos de recuperación vuelven a la fecha de la copia. Las sesiones web, invitaciones y permisos OAuth se descartan. Los números quedan en pausa.

5. Con el origen apagado y el destino verificado, usa `./prod token` si falta el token, después `./prod publicar` y `./prod estado`. Reanuda los receptores en la web. Si WhatsApp invalidó una sesión vuelve a vincular el número. Autoriza de nuevo los conectores y verifica el arranque automático.

## Pruebas y código

Con Node 24, ejecuta `npm ci --ignore-scripts` y `npm test`. Las tres pruebas que requieren PostgreSQL temporal se ejecutan con `npm run test:storage`. El ensayo `bash db/postgres/test.sh` verifica el diseño base con 50 cuentas ficticias. Para probar copias, construye el ayudante con `podman build -t localhost/wa-pg-backup-test -f Dockerfile.backup .` y usa `npm run test:backup`. El ensayo `bash scripts/test-release.sh` construye dos instalaciones temporales con Podman, comprueba el bloqueo y la actualización, migra sin túnel y limpia los datos de prueba.

Para el recorrido móvil, `bash scripts/test-production.sh` requiere Podman, Chromium, openssl, playwright-core y la ruta del ejecutable en `CHROMIUM_PATH`. Ejecuta el panel real con HTTPS local, un proveedor simulado y PostgreSQL desechable. El retorno OAuth se intercepta dentro de Chromium. No conecta un teléfono real.

