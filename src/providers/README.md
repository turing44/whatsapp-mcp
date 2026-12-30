# WhatsApp adapter

**English** · [Español](../../docs/es/proveedor-whatsapp.md)

The bridge uses `createProvider(options)` and receives status changes and text or deletion events. The production receiver uses Baileys behind that contract. The bridge keeps each account's session in a private directory that can be replaced when linking again.

`start()` prepares the listeners and opens the connection in the background. `onStatus` signals when the QR code appears and when the session is ready. `requestPairingCode(phone)` is called after the first QR code is received. It accepts a number with its international prefix. The code and the QR are private linking data. `stop()` stops the connection and waits for pending operations before closing SQLite.

`verifyOwner(jid, alternative)` is called when WhatsApp has confirmed an identity. It must resolve before the adapter saves the credentials of a new link, emits the connected status or delivers messages. The alternative address comes only from confirmed credentials. The response includes a stable fingerprint of the owner, which allows the queue to be processed even if the phone's address changes. Until verification, the code and provisional events stay in memory.

`onEvent` receives a normalized message, a LID/number equivalence or a deletion notice by identifier. They are delivered in series and may be repeated, so the operation must be idempotent. Baileys does not provide identifiers for all bulk deletions. The initial history is limited by age and number of events. The limit applies to the recent fragments WhatsApp delivers during the run. Groups with known disappearing messages, ephemeral messages, and status or channel posts are left out. When WhatsApp omits an equivalence between a contact identifier and a phone number, the conversation may appear under its alternative identifier.

Messages may carry `savedName` with the name saved by the owner. It is independent of the chat title and of the profile name received with the message. The method `refreshContacts()` queries the available names without restarting the session. Address book changes are delivered in memory through `names` events with up to 250 `{id,name}` entries. The archive returns the number of changes applied and discards entries with no known correspondent. The Baileys adapter uses the contacts collection and its own paginated reading in `contact-sync.js`. When you change the Baileys version, verify the compatibility of `applyAppStatePage` and the address book update in a test session.

The bridge opens one `outbox.sqlite` per profile. The adapter writes the event to this durable queue after verifying the owner. It waits for `onEvent` to confirm before removing it, and retries in order. An interruption between the two operations can cause a redelivery. The archive must be able to deduplicate it. The queue limits and the coverage information are in [the changes in version 0.5](../../docs/changes-0.5.md).

To change provider, implement the three connection operations and the same events, and register the implementation in `index.js`. The widgets, the MCP and the PostgreSQL schema do not depend on the Baileys API.
