# PostgreSQL y paso a producción

[English](../../db/postgres/README.md) · **Español**

## Alcance del ensayo inicial

Este documento conserva la evaluación de diseño previa a la versión 0.4. El [despliegue actual](produccion.md) aplica todas las migraciones numeradas en una instalación nueva. El ensayo descrito aquí utiliza solo la 001 y no modifica las otras instalaciones. Para probar las migraciones restantes usa los scripts de integración de la guía actual.

## Elección de base de datos

| Opción | Valor para hasta 50 personas | Coste operativo |
| --- | --- | --- |
| SQLite por número | Muy sencillo de copiar y suficiente para un prototipo de texto | El MCP tiene acceso a todos los directorios. Los permisos dependen del código y las migraciones se repiten por archivo |
| PostgreSQL en un contenedor dedicado | Permisos por fila, integridad entre cuentas y chats, índices, transacciones y copias lógicas en línea | Hay que mantener el servidor, sus credenciales, las actualizaciones y las copias externas |
| PostgreSQL gestionado | El proveedor puede asumir parte del mantenimiento y la recuperación | Coste recurrente, dependencia de red y datos fuera de la VM |
| MariaDB o MySQL | También admiten el volumen esperado | Habría que diseñar otro mecanismo de aislamiento equivalente al probado con las políticas de PostgreSQL |

La decisión propuesta es PostgreSQL 18 local para los datos de aplicación. El argumento principal es la separación de permisos en la base. El volumen por sí solo no obliga a abandonar SQLite. La [documentación de PostgreSQL sobre políticas por fila](https://www.postgresql.org/docs/18/ddl-rowsecurity.html) explica las excepciones para propietarios, superusuarios y cuentas con BYPASSRLS. No se debe conceder ninguno de esos privilegios al MCP o a los receptores.

## Prueba reproducible

Desde la raíz del proyecto con Podman y su imagen oficial disponible, ejecuta `bash db/postgres/test.sh`. Usa dos contenedores temporales con almacenamiento en memoria, red deshabilitada y sin puertos publicados. El nombre de imagen es una etiqueta de mantenimiento de la rama 18. Antes del despliegue se debe fijar una imagen revisada por digest y definir su actualización.

- 50 cuentas de prueba con los mismos nombres de chat, identificadores y claves de mensajes. Cada una tiene 1.000 mensajes en cada uno de tres chats. Uno es privado y otro tiene la captura pausada pero conserva acceso al historial.
- 50 conexiones de lectura lanzadas en paralelo comprueban tanto el recuento como el contenido esperado, sin filtro de cuenta en la consulta. También se prueba una conexión sin asignación.
- Un receptor puede insertar en un chat permitido. Se comprueba que no pueda leer mensajes, escribir en otra cuenta o capturar en un chat pausado. Repetir un mensaje mantiene una única fila.
- Al retirar el permiso del chat se oculta el historial. Al desactivar la cuenta, la otra conserva su acceso.
- La prueba recrea los roles sin contraseñas en una instancia nueva y transfiere un volcado lógico por una tubería local. Comprueba 150.001 filas y las políticas de acceso restauradas. Esto prueba el archivo SQL, sin incluir sesiones de WhatsApp, credenciales, código, permisos OAuth ni la administración de copias cifradas.

El ensayo usa datos sintéticos. No mide la capacidad de mantener 50 sockets reales de WhatsApp, el rendimiento sostenido, el consumo de recursos por receptor o la latencia de las aplicaciones móviles.

## Límites del aislamiento

El esquema vincula la cuenta de WhatsApp a un identificador estable. Cada conexión de servicio se asocia a una cuenta y a una función mediante `session_user`. Un lector solo consulta los chats permitidos. Un receptor solo inserta en chats con captura habilitada. La clave externa compuesta impide mezclar cuentas y chats. Un rol sin vinculación no ve mensajes. No se usan parámetros enviados por la IA para asignar el perfil.

El servicio debe seleccionar las credenciales de lectura a partir del permiso OAuth verificado. Las conexiones de distintos usuarios de base de datos no se pueden intercambiar. El presupuesto de conexiones debe incluir lectores, receptores y administración. Mantén un límite global, tiempos de espera y liberación de conexiones ociosas. Al dar de baja un perfil, elimina los vínculos y cierra sus conexiones antes de rotar los secretos. No reutilices nombres de roles de cuentas anteriores.

Una aplicación que custodia todas las credenciales podría acceder a varios perfiles en caso de compromiso. El administrador del host también puede leer el contenido. Si se requiere confidencialidad frente a ese administrador, hay que replantear dónde se ejecuta la captura y quién controla las claves antes de migrar.

## Cambios prioritarios antes de incorporar usuarios

| Área | Trabajo propuesto | Criterio de aceptación |
| --- | --- | --- |
| Acceso de usuarios | Invitaciones privadas, autenticación individual, segundo factor, recuperación y cierre de sesiones. Panel móvil separado del MCP | Cada titular vincula su teléfono, elige chats y retira permisos sin entrar en la VM |
| Privacidad | Captura y acceso MCP separados, denegación inicial, caducidad de mensajes y borrado por cuenta | Revocar oculta el historial y una restauración antigua no resucita permisos ni datos eliminados |
| Credenciales | Separar el almacén OAuth del archivo y las credenciales de WhatsApp. Mantener inicialmente la sesión de cada receptor en su propio directorio privado | El lector no monta sesiones ni tiene privilegios de migración. El receptor dispone únicamente de su identidad y destino |
| Recepción | Usar escrituras asíncronas con límites, deduplicación, reintentos y control de desconexiones. Probar qué ocurre si la base deja de responder | Una caída se detecta, no mezcla cuentas y los huecos conocidos se comunican al titular |
| Calidad de consulta | Instantes en UTC, zona horaria por titular, orden y paginación estables, índices por fecha y chat, búsqueda con y sin acentos | Las seis herramientas conservan su comportamiento, incluidos mensajes largos, cambios de hora y consultas limitadas |
| Operación | Arranque persistente, reinicio de receptores con espera progresiva, comprobaciones de disponibilidad y alertas | Reiniciar la VM recupera el servicio. Se detectan túnel caído, sesión inválida, espacio insuficiente y copias atrasadas |
| Observabilidad | Registrar eventos de autorización y estado con identificadores internos. Omitir texto, JID, QR, consultas completas y tokens | Revisar registros durante fallos y comprobar que no contienen datos privados |
| Continuidad | Copias automáticas cifradas fuera de la VM, clave por separado, restauraciones periódicas en otra máquina | Documentar y medir la pérdida máxima de datos y el tiempo de recuperación. Validar permisos antes de reabrir el túnel |
| Entrega | Imágenes versionadas, pruebas automáticas por cambio, entorno de ensayo y actualización reversible | Desplegar desde cero con el paquete de código y una copia de confianza. Mantener un procedimiento de vuelta atrás |

La VM de desarrollo tiene unos 40 GiB libres en la partición del proyecto en el momento de la revisión. El uso del disco es compartido con otros procesos. El arranque persistente del usuario sigue pendiente. La [biblioteca Baileys](https://github.com/WhiskeySockets/Baileys) es una integración no oficial y requiere un piloto real con cuentas voluntarias. No se puede prometer un historial completo. El túnel con nombre estabiliza la dirección, pero una VM única sigue siendo un punto de fallo.

## Secuencia de migración propuesta

1. Confirmar el tipo de usuarios, el control de claves y las reglas de acceso y conservación. Separar las identidades de personas, números de WhatsApp y permisos por aplicación.
2. Preparar el contenedor PostgreSQL sin puerto público, el aprovisionamiento de roles, la gestión de secretos y el servicio de administración. Separar las tablas OAuth de los mensajes y exigir nuevas autorizaciones tras la migración.
3. Implementar los adaptadores asíncronos del receptor y del MCP. Mantener las credenciales de Baileys aisladas. Probar la cadena OAuth → herramienta → PostgreSQL y el aislamiento de conexiones reutilizadas.
4. Ensayar una importación verificable de los archivos existentes con comparación de recuentos, alias, identificadores, horas y permisos. Los datos históricos actuales usan hora local sin desplazamiento UTC. Registrar posibles ambigüedades en los cambios de hora.
5. Hacer una copia cifrada, detener los escritores, importar y validar en privado. Mantener los originales intactos. Si se vuelve a la versión anterior después de reabrir la captura, reconciliar primero los mensajes nuevos y las revocaciones.
6. Comprobar una restauración completa en otra VM y reiniciar el servicio. Habilitar primero un número y luego un grupo pequeño. Medir memoria, conexiones, espacio, latencia y desconexiones antes de ampliar.

Las [opciones de copia de PostgreSQL](https://www.postgresql.org/docs/18/backup.html) permiten elegir entre volcados periódicos y recuperación continua según la pérdida de datos tolerable. La disponibilidad del archivo y la recepción en tiempo real se deben evaluar por separado.
