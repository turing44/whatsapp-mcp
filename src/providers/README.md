# Adaptador de WhatsApp

El puente usa `createProvider(options)` y recibe cambios de estado y eventos de texto o borrado. El receptor de producción usa Baileys detrás de ese contrato. El puente conserva la sesión por cuenta en un directorio privado que puede sustituirse al revincular.

`start()` prepara los listeners y abre la conexión en segundo plano. `onStatus` señala cuándo aparece el QR y cuándo la sesión está lista. `requestPairingCode(phone)` se llama después de recibir el primer QR. Admite un número con prefijo internacional. El código y el QR son datos privados de vinculación. `stop()` detiene la conexión y espera las operaciones pendientes antes de cerrar SQLite.

`verifyOwner(jid)` se llama cuando existe una identidad confirmada por WhatsApp. Debe resolver antes de que el adaptador guarde las credenciales de una vinculación nueva, emita el estado conectado o entregue mensajes. La identidad provisional generada al pedir un código queda en memoria.

`onEvent` recibe un mensaje normalizado o un aviso de borrado por identificador. Se entregan en serie y pueden repetirse, por lo que la operación debe ser idempotente. Baileys no ofrece identificadores para todos los borrados masivos. El historial inicial se limita por antigüedad y número de eventos. La cifra se aplica a los fragmentos recientes entregados por WhatsApp durante la ejecución. Los grupos con mensajes temporales conocidos, los mensajes efímeros y las publicaciones de estado o canal quedan fuera. Cuando WhatsApp omite una equivalencia entre un identificador de contacto y un número de teléfono, la conversación puede aparecer con su identificador alternativo.

El adaptador reintenta las escrituras y limita la cola en memoria. Si se agotan reintentos o espacio de cola informa del fallo para que el operador pueda detectar huecos. Una caída del proceso puede perder eventos pendientes. El transporte de WhatsApp tampoco garantiza la entrega de todo el historial.

Para cambiar de proveedor, implementa las tres operaciones de conexión y los mismos eventos y registra la implementación en `index.js`. Los widgets, el MCP y el esquema de PostgreSQL no dependen de la API de Baileys.
