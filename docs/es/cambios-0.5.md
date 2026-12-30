# Archivo familiar 0.5.0

[English](../changes-0.5.md) · **Español**

Esta versión incorpora las correcciones de la revisión de 0.4.0. El dominio y la URL del MCP se mantienen. Sigue la [guía de producción](produccion.md) para actualizar, recuperar o mover la instalación.

## Antes de actualizar

- Conserva el paquete anterior y una copia verificada de los datos. Mantén en privado la clave de recuperación. Para una instalación 0.4 existente, el paso de actualización es `./prod actualizar`.
- **Cada cliente MCP debe autorizarse de nuevo.** Se invalidan los permisos antiguos porque no distinguían bien entre lectura y renovación. La sesión de WhatsApp se conserva si sigue siendo válida.
- Los perfiles antiguos sin constancia de aceptación quedan en pausa. Desde el panel, su titular puede revisar el aviso, aceptar y reanudar.
- Las copias cifradas, los inventarios de privacidad y los paquetes de código son elementos diferentes. El paquete de código por sí solo sirve para instalar la aplicación vacía.

## Desde el móvil

En la versión inicial 0.5.0, el navegador de autorización muestra el destino y el plazo. `whatsapp.read` permite leer hasta una hora. Si la aplicación pide también `offline_access` y lo autorizas, puede renovar durante un máximo de 30 días desde la autorización. Después hay que autorizar otra vez.

La actualización de la migración 009 incorpora **Acceso a contactos** y **Mantener la conexión**. El nuevo permiso caduca tras 30 días sin renovación. Los anteriores conservan su vencimiento. Consulta [la guía de producción](produccion.md#conexión-con-el-asistente).

En **Seguridad de la cuenta** puedes cerrar una aplicación o usar **Cerrar todos mis accesos**. Cambiar la contraseña o activar el segundo factor también retira tus permisos MCP previos. Esto afecta a los accesos de esa identidad, incluidos los que haya autorizado como administradora. **Pausar y revocar accesos** bloquea un número para todos hasta que su titular lo reanude.

Si necesitas otro QR para sustituir un dispositivo vinculado, la página pide confirmación. Si estás usando el mismo teléfono, sigue disponible la vinculación mediante código.

## Fiabilidad del archivo

- El puente comprueba el titular antes de persistir mensajes. Cada vínculo tiene una generación y cada receptor un identificador nuevo. Una confirmación tardía de otro intento no puede reactivar el vínculo.
- El receptor conserva los eventos verificados en una cola SQLite local por número. Los retira tras la confirmación de PostgreSQL. Puede recibir el mismo evento varias veces y el archivo lo deduplica. La cola puede contener texto en claro y debe estar protegida igual que las sesiones. El máximo por perfil es de 2.000 eventos u 8 MiB. Se purgan eventos pendientes de más de 24 horas durante la apertura y la limpieza periódica.
- El panel muestra la última escritura y las incidencias. Las herramientas incluyen `coverage`, con pendientes, avisos de pérdida y hasta 16 interrupciones recientes. Si `incomplete` es verdadero, el asistente debe advertir de la posible falta de historial. WhatsApp puede omitir eventos incluso sin avisos de error.
- Las equivalencias entre números y LID entregadas por WhatsApp se conservan por perfil. Los cambios de conservación se aplican de forma conjunta al panel y a la base. El cliente debe seguir `next_cursor` con los mismos filtros. Si la reconciliación cambia el orden, hay que repetir la consulta desde la primera página.
- **Límite de los datos antiguos.** En 0.4 un mensaje y su borrado podían quedar bajo identificadores distintos. Si faltan los identificadores originales, la equivalencia por sí sola no determina qué mensaje se borró. El MCP advierte mediante `coverage.unresolved_deletions`. Si WhatsApp vuelve a entregar el evento con su identificador, se reconcilian las filas coincidentes. El sistema no atribuye un borrado por aproximación.

## Comprobaciones antes de abrir el servicio

Comprueba la disponibilidad privada, una copia íntegra y la restauración de ensayo. Verifica una vinculación voluntaria y una consulta desde el cliente real. Prueba la revocación del cliente y la pausa del perfil antes de añadir más titulares. La prueba de navegador usa un teléfono simulado. No acredita la compatibilidad de una futura versión de WhatsApp ni la capacidad de la VM para 50 teléfonos simultáneos.

## Seguimiento de los 15 hallazgos

| Hallazgo de la revisión de 0.4.0 | Cambio y verificación |
| --- | --- |
| A1 · Renovación no solicitada | Alcances por concesión, plazo absoluto y revocación conjunta. Ensayos HTTP y móvil con lectura simple y renovable. |
| A2 · Credenciales vigentes tras recuperar la cuenta | Revocación por identidad y por aplicación. El ensayo móvil incluye a dos titulares y un administrador, contraseña, segundo factor y cierre de emergencia. |
| A3 · Borrados y chats duplicados | Equivalencias por perfil, reconciliación y aviso sobre borrados antiguos sin identificar. Pruebas de eventos en distinto orden y reinicio. |
| A4 · Recepción interrumpida | Confirmación durable, límites, reintento, fechas y avisos. Pruebas de caída de escritura, cierre imprevisto, reentrega y sustitución del vínculo. |
| A5 · Migración incompleta | Corte que cierra el panel, drenaje y restauración reanudable. Pruebas con interrupciones antes de publicar la copia y después de confirmar SQL. |
| Plazos de conservación divergentes | Una transacción actualiza ambas tablas. Comprobados el rollback y los cambios concurrentes. |
| Confirmación atrasada de un receptor | El servidor comprueba la generación y el identificador de sesión. El ensayo rechaza eventos y confirmaciones anteriores. |
| Consentimiento temporal | Fecha y versión del aviso se guardan al crear el perfil. Se recuperan aceptaciones históricas que aún constan. |
| Renovación de QR | La confirmación de sustitución también aparece al solicitar otro QR. |
| Actualizaciones concurrentes | Bloqueo de principio a fin, imágenes por contenido y copia previa separada. Ensayo de actualización en Podman. |
| Dos instalaciones en un directorio | Se comprueban motor, nombre y directorio. El ensayo rechaza una segunda instalación. |
| Salud y notificaciones | Sonda de PostgreSQL, sondeo del túnel en el comando de estado y reintento de correo independiente. Fallos de base y correo simulados. |
| Copias ausentes o incompletas | Verificación de tamaño, huella y restauración. Se excluye la contraseña de administrador de origen. Se prueban sesiones activas y cerradas. |
| Paginación bajo escritura | Cursores por consulta y perfil. Las pruebas intercalan historial, mensajes y cambio de alias. |
| Descubrimiento de pruebas | La suite local y la integración móvil tienen entradas separadas. El modo anterior conserva su prueba de migración. |

Los ensayos de integración usan datos ficticios. El de almacenamiento comprueba también 50 receptores simulados con búsquedas MCP por perfil. La prueba independiente del esquema base usa 150.000 mensajes y 50 lectores en paralelo.
