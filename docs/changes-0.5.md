# Family archive 0.5.0

**English** · [Español](es/cambios-0.5.md)

This version includes the fixes from the review of 0.4.0. The domain and the MCP URL stay the same. Follow the [production guide](production.md) to update, recover or move the installation.

## Before updating

- Keep the previous package and a verified backup of the data. Keep the recovery key private. For an existing 0.4 installation, the update step is `./prod actualizar`.
- **Every MCP client must be authorized again.** Old permissions are invalidated because they did not properly distinguish between reading and renewal. The WhatsApp session is kept if it is still valid.
- Old profiles with no record of acceptance are left paused. From the panel, their owner can review the notice, accept it and resume.
- Encrypted backups, privacy inventories and code packages are different things. The code package on its own installs an empty application.

## On the phone

In the initial 0.5.0 release, the authorization browser shows the destination and the period. `whatsapp.read` allows reading for up to one hour. If the application also requests `offline_access` and you authorize it, it can renew for at most 30 days from the authorization. After that, you have to authorize again.

The update with migration 009 adds **Acceso a contactos** (Contact access) and **Mantener la conexión** (Keep the connection). The new permission expires after 30 days without renewal. Earlier ones keep their expiry. See [the production guide](production.md#connection-with-the-assistant).

Under **Seguridad de la cuenta** (Account security) you can close one application or use **Cerrar todos mis accesos** (Close all my access). Changing the password or enabling the second factor also removes your earlier MCP permissions. This affects that identity's access, including any it authorized as administrator. **Pausar y revocar accesos** (Pause and revoke access) blocks a number for everyone until its owner resumes it.

If you need another QR code to replace a linked device, the page asks for confirmation. If you are using the same phone, linking with a code is still available.

## Archive reliability

- The bridge checks the owner before persisting messages. Each link has a generation, and each receiver a new identifier. A late confirmation from another attempt cannot reactivate the link.
- The receiver keeps verified events in a local SQLite queue per number. It removes them after PostgreSQL confirms. It may receive the same event several times, and the archive deduplicates it. The queue may contain clear text and must be protected like the sessions. The maximum per profile is 2,000 events or 8 MiB. Pending events older than 24 hours are purged on opening and during periodic cleanup.
- The panel shows the latest write and any incidents. The tools include `coverage`, with pending items, loss warnings and up to 16 recent interruptions. If `incomplete` is true, the assistant must warn that history may be missing. WhatsApp can omit events even without error notices.
- Equivalences between numbers and LIDs delivered by WhatsApp are kept per profile. Retention changes apply to the panel and the database together. The client must follow `next_cursor` with the same filters. If reconciliation changes the order, the query has to be repeated from the first page.
- **Limit of old data.** In 0.4, a message and its deletion could be stored under different identifiers. If the original identifiers are missing, the equivalence alone does not determine which message was deleted. MCP warns through `coverage.unresolved_deletions`. If WhatsApp delivers the event again with its identifier, the matching rows are reconciled. The system does not attribute a deletion by approximation.

## Checks before opening the service

Check private availability, an intact backup and a rehearsal restore. Verify a voluntary link and a query from the real client. Test client revocation and pausing the profile before adding more owners. The browser test uses a simulated phone. It does not prove compatibility with a future WhatsApp version or the server's capacity for 50 simultaneous phones.

## Follow-up of the 15 findings

| Finding from the 0.4.0 review | Change and verification |
| --- | --- |
| A1 · Renewal not requested | Scopes per grant, absolute period and joint revocation. HTTP and mobile rehearsals with simple and renewable reading. |
| A2 · Credentials still valid after recovering the account | Revocation by identity and by application. The mobile rehearsal includes two owners and an administrator, password, second factor and emergency closure. |
| A3 · Duplicate deletions and chats | Equivalences per profile, reconciliation and a warning about old unidentified deletions. Tests with events in different order and restart. |
| A4 · Interrupted reception | Durable confirmation, limits, retry, dates and warnings. Tests of write failure, unexpected shutdown, redelivery and link replacement. |
| A5 · Incomplete migration | Cutover that closes the panel, draining and resumable restore. Tests with interruptions before publishing the backup and after committing SQL. |
| Divergent retention periods | One transaction updates both tables. Rollback and concurrent changes checked. |
| Late confirmation from a receiver | The server checks the generation and the session identifier. The rehearsal rejects earlier events and confirmations. |
| Temporary consent | The date and version of the notice are saved when the profile is created. Historical acceptances still on record are recovered. |
| QR renewal | The replacement confirmation also appears when requesting another QR code. |
| Concurrent updates | Locking from start to finish, images by content and a separate earlier backup. Update rehearsal in Podman. |
| Two installations in one directory | Engine, name and directory are checked. The rehearsal rejects a second installation. |
| Health and notifications | PostgreSQL probe, tunnel probe in the status command and independent email retry. Simulated database and email failures. |
| Missing or incomplete backups | Verification of size, hash and restore. The source administrator password is excluded. Active and closed sessions are tested. |
| Pagination under writes | Cursors per query and profile. The tests interleave history, messages and an alias change. |
| Test discovery | The local suite and the mobile integration have separate entry points. The earlier mode keeps its migration test. |

The integration rehearsals use made-up data. The storage one also checks 50 simulated receivers with MCP searches per profile. The independent test of the base schema uses 150,000 messages and 50 readers in parallel.
