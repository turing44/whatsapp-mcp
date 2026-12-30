# WhatsApp familiar por MCP

[English](../family.md) · **Español**

Todos usan **https://wa.example.com/mcp** en sus propias cuentas de ChatGPT o Claude. Un túnel de Cloudflare entrega las peticiones a un MCP común. El código de autorización asigna un perfil al permiso OAuth. La IA no recibe un selector de perfiles. Cada número tiene su propio receptor, sesión y archivo SQLite.

## Qué puede leer cada parte

- El titular escanea el QR con su teléfono, acuerda qué chats archivar y autoriza por separado cuáles puede consultar la IA. Empieza por una conversación de prueba. Evita información confidencial y chats temporales o con privacidad avanzada.
- El conector permite leer texto. No ofrece herramientas para escribir en WhatsApp. Solo se archivan mensajes de texto nuevos reconocidos mientras el receptor está conectado. Puede haber huecos. No se sincronizan ediciones ni borrados. Los alias y pseudónimos no eliminan datos personales del texto.
- El receptor usa [Baileys](https://github.com/WhiskeySockets/Baileys), un cliente no oficial que funciona como dispositivo vinculado. WhatsApp puede cambiar el protocolo, desconectarlo o restringir la cuenta. El receptor tiene las credenciales de un dispositivo vinculado y puede recibir otros chats aunque el archivo filtre por identificador.
- El administrador de la VM puede leer los datos y generar códigos para cualquier perfil. El MCP común monta los archivos de todos en modo de solo lectura y aplica el aislamiento en la aplicación. Un fallo grave del MCP o del host podría afectar a todos. Los datos locales requieren protección del disco y permisos del sistema. Solo la copia se cifra automáticamente.
- Cloudflare termina la conexión HTTPS. El proveedor de IA procesa lo que sus herramientas recuperan. No se utiliza Google Drive ni una clave de API de OpenAI en el modo familiar. No compartas la cuenta Linux ni la de IA entre personas. Nunca envíes códigos, QR, sesiones o tokens por chat.

## Preparación

En Linux con Bash, coreutils, flock y Podman sin privilegios con pasta y podman-compose. Alternativamente, Docker Engine con Docker Compose v2 y permisos para usarlo, seleccionando `export WA_ENGINE=docker` antes de los comandos. La VM de desarrollo usa Podman. Usa siempre el mismo usuario Linux, sin sudo. Los pasos de preparación requieren red para descargar imágenes y paquetes.

```bash
cd ~/whatsapp-drive
./familia preparar
./familia configurar wa.example.com
./familia crear alicia
./familia iniciar
./familia estado
```

En la instalación ya preparada basta con `./familia estado`. No vuelvas a crear perfiles existentes. Sin token, el MCP solamente escucha en el bucle local de su contenedor. No se publica ningún puerto en la VM. El modo familiar usa `family-data/` y deja intactos el modo personal en `private/` y su demo.

## Una dirección fija

El [túnel rápido](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) de la demo da una dirección aleatoria y no ofrece garantía de disponibilidad. Usa [un túnel con nombre administrado por Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) para conservar la URL al cambiar de VM. Depende de la VM, su red y Cloudflare. Una sola VM sigue siendo un punto único de fallo.

1. En Cloudflare abre **Networking → Tunnels** y crea un túnel de Cloudflared para la familia. Copia únicamente el token del conector que aparece en las instrucciones de instalación. El contenedor ya se ocupa de ejecutar cloudflared.
2. En la VM ejecuta `./familia token`, pega el token en la entrada oculta y ejecuta `./familia iniciar`. Comprueba en Cloudflare que el túnel figura como **Healthy**.
3. En el túnel añade una ruta de aplicación publicada para el subdominio `wa` de `example.com`, sin ruta de acceso, tipo **HTTP** y destino **127.0.0.1:8787**. El servicio completo es `http://127.0.0.1:8787`. El contenedor de túnel comparte la red del MCP. Conserva el Host original, sin sobrescribirlo. Comprueba antes que ese nombre DNS no esté en uso.
4. Publica el dominio completo para que funcionen OAuth y el descubrimiento. Exige HTTPS en el perímetro. Evita la caché, los registros de cuerpos o credenciales y los desafíos interactivos en ese dominio. El conector requiere autenticación propia. En el navegador la raíz debe mostrar la URL. Una consulta sin permiso a `/mcp` debe devolver 401. La interfaz pública no incluye administración ni QR.
5. Tras validar el nuevo dominio puedes cerrar la demo en su propia terminal con Ctrl+C. La autorización del dominio anterior no pasa al nuevo.

## Vincular a cada persona

Para otra persona ejecuta primero `./familia crear ana` y sustituye `alicia` por `ana` en los pasos siguientes. El identificador de perfil empieza por una letra minúscula y admite hasta 24 letras minúsculas, dígitos y guiones. Los perfiles empiezan sin chats. La zona horaria inicial es `Europe/Dublin`.

```bash
./familia vincular alicia
```

Desde WhatsApp, el titular abre **Dispositivos vinculados → Vincular un dispositivo** y escanea el QR de la terminal privada. Espera al aviso de conexión. Genera actividad en un solo chat de prueba para reconocer su identificador, anótalo en privado y pulsa Ctrl+C. Durante este paso solo se muestran identificadores. No se archivan mensajes. Si ya estaba vinculado, puede conectar sin mostrar otro QR. El archivo queda asociado a ese número.

```bash
./familia agregar alicia prueba
./familia permitir alicia prueba
./familia recibir alicia
./familia estado
```

`agregar` pide el identificador de chat en la terminal y habilita su captura local. `permitir` da acceso MCP al historial local de ese alias, incluidos los mensajes futuros. El alias es un nombre corto a tu elección. Tras ver **WhatsApp conectado**, envía un texto de prueba y comprueba su lectura.

Añade **https://wa.example.com/mcp** como servidor MCP con OAuth y registro dinámico en la aplicación del titular. Cuando se abra el formulario desde la aplicación, comprueba el dominio. El administrador genera en privado el código del perfil correcto con **uno** de estos comandos.

```bash
./familia codigo alicia chatgpt
./familia codigo alicia claude
```

En ese formulario escribe tu propio perfil, por ejemplo `alicia`, y pega el código. Ambos deben coincidir. Caduca en diez minutos y sirve una vez. Otro código para la misma persona y aplicación sustituye al anterior sin afectar a los demás. Los permisos existentes siguen activos hasta su caducidad o revocación. Pregunta en la app «¿Qué chats tengo autorizados? Resume el chat prueba de hoy e indica las horas». Si el resultado es parcial, comprueba el estado del receptor.

## Control de accesos y operación

- `./familia revocar alicia` invalida los permisos, renovaciones y códigos pendientes de ese perfil en ambas aplicaciones. Las consultas ya iniciadas pueden terminar. El receptor sigue funcionando.
- `./familia pausar alicia` detiene el receptor de esa persona. Sigue disponible la lectura del historial autorizado. Tras pausar, usa `./familia ocultar alicia prueba` para quitar el acceso MCP, o `./familia retirar alicia prueba` para quitar también la captura futura. El texto anterior sigue en SQLite y en copias existentes. No recicles un alias con otro origen. Reactiva con `./familia recibir alicia`.
- Si el teléfono invalidó la sesión y ya no aparece un QR, ejecuta `./familia pausar alicia`, después `./familia revincular alicia` y escanea con el mismo número. Espera al aviso de vinculación y pulsa Ctrl+C. Tras la confirmación, ejecuta `./familia recibir alicia`. El comando usa una sesión limpia y conserva la anterior en un directorio privado `family-data/.relink-*` excluido de las copias. Si cancelas, revisa los dispositivos vinculados en el teléfono y cierra cualquier sesión no utilizada.
- Para dar de baja a alguien, revoca, pausa y cierra el dispositivo vinculado desde su teléfono. Protege también los archivos y las copias antiguas.
- `./familia parar` detiene todo el conjunto y conserva los perfiles habilitados para el siguiente `./familia iniciar`. Si actualizas el código, para, vuelve a preparar las imágenes y arranca. `./familia estado` informa del proceso de túnel, pero la comprobación de extremo a extremo requiere verificar el dominio. Si el receptor se detiene, revisa el dispositivo y ejecuta la vinculación en primer plano.
- El servicio de usuario opcional `scripts/whatsapp-familia.service` supone que el proyecto está en `~/whatsapp-drive`. Con systemd de usuario operativo, instálalo con `install -Dm644 scripts/whatsapp-familia.service ~/.config/systemd/user/whatsapp-familia.service`, luego `systemctl --user daemon-reload` y `systemctl --user enable --now whatsapp-familia.service`. Para arrancar sin sesión iniciada, el administrador debe habilitar la persistencia con `loginctl enable-linger USUARIO`. Verifica después de reiniciar. Si no está activo, ejecuta `./familia iniciar` manualmente.

## Copia cifrada y cambio de VM

```bash
./familia parar
./familia copia
```

Guarda la contraseña de age en un gestor y copia el archivo `copia.age` fuera de la VM. La copia contiene el código incorporado al ejecutar `preparar`, perfiles, mensajes, sesiones de WhatsApp, configuración y token del túnel. **No incluye los permisos OAuth** para evitar reactivar accesos revocados. No incluye imágenes del motor, la instalación personal, el estado de la demo ni el servicio systemd instalado. Si solo hacías una copia rutinaria, vuelve a ejecutar `./familia iniciar`.

Para migrar, deja la VM antigua parada y deshabilita su arranque automático. En la nueva instala el motor de contenedores y Compose, extrae el paquete de código en una carpeta auxiliar, entra en ella y ejecuta lo siguiente con una copia propia y de confianza.

```bash
./familia preparar
./familia restaurar ~/copia.age ~/whatsapp-drive
cd ~/whatsapp-drive
./familia preparar
./familia estado
./familia iniciar
```

El destino debe ser nuevo. Revisa las autorizaciones de los chats antes de iniciar, especialmente si la copia es antigua. Comprueba el túnel, las sesiones y el acceso de cada titular. Vuelve a conectar cada aplicación con un código nuevo. Si WhatsApp invalidó una sesión será necesario vincularla de nuevo. No arranques dos copias con las mismas sesiones. Una restauración interrumpida puede dejar datos descifrados en un directorio privado `.partial.*`. Protégelo y elimínalo tras revisar el fallo.

## Pruebas para mantenimiento

`npm test` con Node 24 y dependencias instaladas prueba las herramientas, la vinculación de identidad y el aislamiento de permisos con datos ficticios. `python3 scripts/test-family.py` requiere Podman, podman-compose, pexpect y las imágenes preparadas. Usa una instalación temporal y un sustituto local de cloudflared para comprobar la red, los permisos, la copia y la restauración sin contactar con WhatsApp ni publicar el túnel.
