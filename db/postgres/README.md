# PostgreSQL and the move to production

**English** · [Español](../../docs/es/postgresql.md)

## Scope of the initial rehearsal

This document preserves the design evaluation that preceded version 0.4. The [current deployment](../../docs/production.md) applies all numbered migrations on a new installation. The rehearsal described here uses only 001 and does not modify the other installations. To test the remaining migrations, use the integration scripts in the current guide.

## Database choice

| Option | Value for up to 50 people | Operating cost |
| --- | --- | --- |
| SQLite per number | Very easy to copy and enough for a text prototype | The MCP has access to every directory. Permissions depend on the code, and migrations are repeated per file |
| PostgreSQL in a dedicated container | Row permissions, integrity between accounts and chats, indexes, transactions and online logical backups | The server, its credentials, updates and external backups must be maintained |
| Managed PostgreSQL | The provider can take on part of the maintenance and recovery | Recurring cost, network dependency and data outside the server |
| MariaDB or MySQL | They also support the expected volume | Another isolation mechanism equivalent to the one tested with PostgreSQL policies would have to be designed |

The proposed decision is local PostgreSQL 18 for application data. The main argument is the separation of permissions in the database. Volume alone is no reason to leave SQLite. The [PostgreSQL documentation on row policies](https://www.postgresql.org/docs/18/ddl-rowsecurity.html) explains the exceptions for owners, superusers and accounts with BYPASSRLS. None of those privileges should be granted to the MCP or to the receivers.

## Reproducible test

From the project root, with Podman and its official image available, run `bash db/postgres/test.sh`. It uses two temporary containers with in-memory storage, networking disabled and no published ports. The image name is a maintenance tag of the 18 branch. Before deployment, pin a reviewed image by digest and define how it is updated.

- 50 test accounts with the same chat names, identifiers and message keys. Each has 1,000 messages in each of three chats. One is private, and another has capture paused but keeps access to its history.
- 50 read connections launched in parallel check both the count and the expected content, with no account filter in the query. A connection with no assignment is also tested.
- A receiver can insert into a permitted chat. The test checks that it cannot read messages, write to another account or capture in a paused chat. Repeating a message keeps a single row.
- Removing the chat permission hides the history. When an account is disabled, the other keeps its access.
- The test recreates the roles without passwords in a new instance and transfers a logical dump through a local pipe. It checks 150,001 rows and the restored access policies. This tests the SQL archive. It does not include WhatsApp sessions, credentials, code, OAuth permissions or the management of encrypted backups.

The rehearsal uses synthetic data. It does not measure the capacity to maintain 50 real WhatsApp sockets, sustained performance, resource use per receiver or the latency of mobile applications.

## Limits of the isolation

The schema ties the WhatsApp account to a stable identifier. Each service connection is associated with an account and a function through `session_user`. A reader queries only permitted chats. A receiver inserts only into chats with capture enabled. The composite foreign key prevents accounts and chats from being mixed. A role with no link sees no messages. No parameters sent by the AI are used to assign the profile.

The service must select the read credentials from the verified OAuth permission. Connections of different database users are not interchangeable. The connection budget must include readers, receivers and administration. Keep a global limit, timeouts and release of idle connections. When removing a profile, delete the links and close its connections before rotating the secrets. Do not reuse role names from earlier accounts.

An application that holds all the credentials could access several profiles if compromised. The host administrator can also read the content. If confidentiality from that administrator is required, you have to rethink where capture runs and who controls the keys before migrating.

## Priority changes before adding users

| Area | Proposed work | Acceptance criterion |
| --- | --- | --- |
| User access | Private invitations, individual authentication, second factor, recovery and closing sessions. Mobile panel separate from the MCP | Each owner links their phone, chooses chats and removes permissions without logging in to the server |
| Privacy | Separate capture and MCP access, initial denial, message expiry and deletion per account | Revoking hides the history, and an old restore does not resurrect deleted permissions or data |
| Credentials | Separate the OAuth store from the archive and the WhatsApp credentials. Initially keep each receiver's session in its own private directory | The reader does not mount sessions or have migration privileges. The receiver has only its identity and destination |
| Reception | Use asynchronous writes with limits, deduplication, retries and disconnection control. Test what happens if the database stops responding | An outage is detected, does not mix accounts, and known gaps are communicated to the owner |
| Query quality | Instants in UTC, time zone per owner, stable order and pagination, indexes by date and chat, search with and without accents | The six tools keep their behavior, including long messages, clock changes and limited queries |
| Operation | Persistent startup, receiver restart with progressive waiting, availability checks and alerts | Restarting the server recovers the service. A fallen tunnel, invalid session, insufficient space and late backups are detected |
| Observability | Log authorization and status events with internal identifiers. Omit text, JIDs, QR codes, full queries and tokens | Review logs during failures and check that they contain no private data |
| Continuity | Automatic encrypted backups off the server, separate key, periodic restores on another machine | Document and measure the maximum data loss and the recovery time. Validate permissions before reopening the tunnel |
| Delivery | Versioned images, automatic tests per change, a staging environment and reversible updates | Deploy from scratch with the code package and a trusted backup. Maintain a rollback procedure |

At the time of the review, the development server had about 40 GiB free on the project partition. Disk use is shared with other processes. Persistent user startup was still pending. The [Baileys library](https://github.com/WhiskeySockets/Baileys) is an unofficial integration and requires a real pilot with volunteer accounts. A complete history cannot be promised. The named tunnel stabilizes the address, but a single server is still a single point of failure.

## Proposed migration sequence

1. Confirm the type of users, control of the keys, and the access and retention rules. Separate the identities of people, WhatsApp numbers and permissions per application.
2. Prepare the PostgreSQL container with no public port, role provisioning, secret management and the administration service. Separate the OAuth tables from the messages and require new authorizations after the migration.
3. Implement the asynchronous adapters of the receiver and the MCP. Keep the Baileys credentials isolated. Test the OAuth → tool → PostgreSQL chain and the isolation of reused connections.
4. Rehearse a verifiable import of the existing archives, comparing counts, aliases, identifiers, times and permissions. The current historical data uses local time without a UTC offset. Record possible ambiguities at clock changes.
5. Make an encrypted backup, stop the writers, import and validate privately. Keep the originals intact. If you return to the previous version after reopening capture, first reconcile the new messages and revocations.
6. Check a complete restore on another server and restart the service. Enable one number first and then a small group. Measure memory, connections, space, latency and disconnections before expanding.

The [PostgreSQL backup options](https://www.postgresql.org/docs/18/backup.html) let you choose between periodic dumps and continuous recovery according to the data loss you can tolerate. The availability of the archive and real-time reception must be evaluated separately.
