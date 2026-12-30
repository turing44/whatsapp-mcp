# whatsapp-mcp

Archivo de WhatsApp autoalojado que puedes consultar desde ChatGPT, Claude o Codex mediante [MCP](https://modelcontextprotocol.io). Guarda el texto de tus chats en tu propio servidor y ofrece al asistente herramientas de **solo lectura** para resumir, buscar y encontrar mensajes pendientes de contestar.

[English](../../README.md) · **Español**

> [!WARNING]
> Proyecto independiente, sin relación con WhatsApp ni Meta. La vinculación por QR usa [Baileys](https://github.com/WhiskeySockets/Baileys), un cliente no oficial. [WhatsApp advierte](https://faq.whatsapp.com/1217634902127718/) de que estos clientes infringen sus condiciones y pueden ocasionar el bloqueo de la cuenta. Valora el riesgo antes de vincular un número importante.

## Qué permite hacer

- «Resume mis WhatsApps de hoy por conversación y señala lo urgente».
- «¿A quién me falta contestar?»
- «Busca en qué chat hablamos del presupuesto este mes».

El servidor no ofrece herramientas para enviar mensajes, no llama a ninguna API de IA y no genera resúmenes. Los redacta el asistente con los mensajes que consulta.

## Cómo funciona

```mermaid
flowchart LR
  T[Teléfono] -->|QR o código| P[Receptor Baileys]
  P -->|cola SQLite| W[Web, OAuth y MCP]
  W <--> D[(PostgreSQL)]
  A[ChatGPT, Claude...] -->|HTTPS y OAuth| C[Túnel de Cloudflare]
  C --> W
  D --> B[Copias cifradas con age]
```

1. **Vinculación.** Cada persona invitada vincula su número como un dispositivo más de WhatsApp.
2. **Recepción.** El receptor normaliza los mensajes de texto y los guarda en una cola local hasta que PostgreSQL confirma la escritura.
3. **Archivo.** PostgreSQL separa los números con roles y políticas por fila. La conservación inicial es de 90 días y se puede ajustar.
4. **Consulta.** El asistente obtiene por OAuth un permiso de lectura para un número. El titular puede ocultar contactos y revocar el acceso desde el panel.

Este es el modo de producción. Hay más detalle en [Arquitectura](produccion.md#arquitectura).

## Elegir un modo

| Modo | Comando | Para qué sirve | Guía |
| --- | --- | --- | --- |
| Personal | `./wa` | Una persona, SQLite, importación de TXT, demo y Drive opcional | [personal.md](personal.md) |
| Producción | `./prod` | Varias personas, PostgreSQL, panel web, invitaciones y copias cifradas | [produccion.md](produccion.md) |
| Familiar 0.3 | `./familia` | Versión anterior con SQLite, para instalaciones existentes | [familia.md](familia.md) |

Los modos son independientes y no comparten datos.

## Probarlo con datos ficticios

Necesitas Linux, Node.js 24, npm, Bash y flock. No hace falta vincular un teléfono. Las unidades de systemd y las guías suponen la ruta `~/whatsapp-drive`.

```bash
git clone https://github.com/turing44/whatsapp-mcp.git ~/whatsapp-drive
cd ~/whatsapp-drive
npm ci --ignore-scripts
./wa init
./wa demo
```

Para probar la demo desde Codex:

```bash
codex mcp add whatsapp-demo -- "$PWD/wa" mcp --demo
```

Para probarla desde ChatGPT o Claude, sigue la [guía de la demo remota](personal.md#probar-el-mcp-desde-el-móvil-sin-vincular-whatsapp).

## Herramientas MCP

| Herramienta | Resultado |
| --- | --- |
| `get_digest` | Mensajes de un periodo agrupados por chat y fecha, para resumir. Solo en producción |
| `list_chats` | Chats autorizados y última actividad |
| `get_messages` | Mensajes de un chat entre dos fechas |
| `search_messages` | Búsqueda literal, sin distinguir mayúsculas ni tildes |
| `get_message_part` | Continuación de un mensaje largo |
| `get_pending_replies` | Estimación de chats pendientes de contestar |
| `get_status` | Fecha local y estado del archivo |

## Privacidad y límites

- El texto archivado queda **fuera del cifrado de extremo a extremo** de WhatsApp. Quien administra el servidor puede leerlo.
- En producción, un administrador puede autorizarse a consultar las cuentas activas de otros titulares. Se avisa antes de vincular y queda registrado.
- El asistente recibe los mensajes que consulta, y Cloudflare termina la conexión HTTPS si usas su túnel.
- Los chats contienen datos de otras personas. Respeta sus expectativas y la normativa que te corresponda.
- Los mensajes pueden incluir instrucciones maliciosas para el asistente. Trátalos como datos y ten cuidado al combinar este conector con herramientas que realizan acciones.
- No se archivan multimedia, estados ni canales. Puede haber huecos por desconexiones.

No publiques `private/`, `family-data/`, `production-data/`, copias, códigos QR ni registros con mensajes. Tampoco los adjuntes en una incidencia.

## Desarrollo

```bash
npm test               # Pruebas locales
npm run test:storage   # PostgreSQL temporal, requiere Podman
```

El resto de ensayos está en [Pruebas y código](produccion.md#pruebas-y-código). Las instrucciones para agentes de programación están en [AGENTS.md](../../AGENTS.md), en inglés.

| Ruta | Contenido |
| --- | --- |
| `src/` | Modo personal: archivo, importación, Drive y captura |
| `src/mcp/` | Servidor MCP y OAuth de los modos con SQLite |
| `src/production/` | Panel, identidad, OAuth, MCP y puente de producción |
| `src/providers/` | [Adaptador de WhatsApp](proveedor-whatsapp.md) sustituible |
| `db/postgres/` | Migraciones y [diseño de la base](postgresql.md) |
| `scripts/`, `test/` | Operación, servicios y pruebas |
| `docs/`, `docs/es/` | Documentación en inglés y en español |

Consulta también los [cambios de la versión 0.5](cambios-0.5.md).

## Licencia

[MIT](../../LICENSE). Las dependencias conservan sus propias licencias.
