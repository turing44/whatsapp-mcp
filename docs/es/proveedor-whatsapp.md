# Adaptador de WhatsApp

[English](../../src/providers/README.md) · **Español**

El puente usa `createProvider(options)` y recibe cambios de estado y eventos de texto o borrado. El receptor de producción usa Baileys detrás de ese contrato. El puente conserva la sesión por cuenta en un directorio privado que puede sustituirse al revincular.

`start()` prepara los listeners y abre la conexión en segundo plano. `onStatus` señala cuándo aparece el QR y cuándo la sesión está lista. `requestPairingCode(phone)` se llama después de recibir el primer QR. Admite un número con prefijo internacional. El código y el QR son datos privados de vinculación. `stop()` detiene la conexión y espera las operaciones pendientes antes de cerrar SQLite.

`verifyOwner(jid, alternative)` se llama cuando existe una identidad confirmada por WhatsApp. Debe resolver antes de que el adaptador guarde las credenciales de una vinculación nueva, emita el estado conectado o entregue mensajes. La dirección alternativa solo procede de credenciales confirmadas. La respuesta incluye una huella estable del titular que permite procesar la cola aunque cambie la dirección del teléfono. Hasta la verificación, el código y los eventos provisionales quedan en memoria.

`onEvent` recibe un mensaje normalizado, una equivalencia LID/número o un aviso de borrado por identificador. Se entregan en serie y pueden repetirse, por lo que la operación debe ser idempotente. Baileys no ofrece identificadores para todos los borrados masivos. El historial inicial se limita por antigüedad y número de eventos. La cifra se aplica a los fragmentos recientes entregados por WhatsApp durante la ejecución. Los grupos con mensajes temporales conocidos, los mensajes efímeros y las publicaciones de estado o canal quedan fuera. Cuando WhatsApp omite una equivalencia entre un identificador de contacto y un número de teléfono, la conversación puede aparecer con su identificador alternativo.

Los mensajes pueden llevar `savedName` con el nombre guardado por el titular. Es independiente del título del chat o del nombre de perfil recibido con el mensaje. El método `refreshContacts()` consulta los nombres disponibles sin reiniciar la sesión. Los cambios de agenda se entregan en memoria mediante eventos `names` con hasta 250 entradas `{id,name}`. El archivo devuelve el número de cambios aplicados y descarta las entradas sin interlocutor conocido. El adaptador de Baileys usa la colección de contactos y su propia lectura paginada en `contact-sync.js`. Al cambiar de versión de Baileys, verifica la compatibilidad de `applyAppStatePage` y la actualización de la agenda en una sesión de prueba.

El puente abre `outbox.sqlite` por perfil. El adaptador escribe el evento en esta cola duradera después de verificar al titular. Espera la confirmación de `onEvent` para retirarlo y reintenta en orden. Una interrupción entre ambas operaciones puede provocar una reentrega. El archivo debe poder deduplicarla. Los límites de la cola y la información de cobertura figuran en [los cambios de la versión 0.5](cambios-0.5.md).

Para cambiar de proveedor, implementa las tres operaciones de conexión y los mismos eventos y registra la implementación en `index.js`. Los widgets, el MCP y el esquema de PostgreSQL no dependen de la API de Baileys.
