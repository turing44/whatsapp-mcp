# Family archive 0.5 · Production guide

**English** · [Español](es/produccion.md)

**Shared connector URL** — `https://wa.example.com/mcp`

> `wa.example.com` is a placeholder. Use your own domain. The panel and the `./prod` commands are in Spanish, so labels are quoted as they appear, followed by their meaning.

The website is for signing in, managing numbers and inviting people. Conversations are queried from an MCP assistant. Each authorization gives read access to one WhatsApp account. There are no sending tools and no automatic summary jobs. It uses neither Google Drive nor a paid AI API.

**If you are coming from version 0.4**, review [the changes and authorizations](changes-0.5.md). Apply `./prod actualizar` before enabling the public address. Clients need a new authorization.

## First activation on a prepared server

1. Create a [named Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) under **Networking → Tunnels**. Copy only the connector token. Do not install another cloudflared process on the server.
2. In a private terminal, as your normal user, run the commands below. Enter the token at the hidden prompt, and then the first administrator's email. A private single-use invitation is shown, valid for 48 hours. The token and the invitation give sensitive access. Do not paste them into a chat or capture them in a screenshot.

```bash
cd ~/whatsapp-drive
./prod activar
```

3. In Cloudflare, add a published application route to the tunnel for **wa** on **example.com**, with no path restriction, service **HTTP** and destination **127.0.0.1:8787**. The full service is `http://127.0.0.1:8787`. The tunnel container shares the web server's network. Do not change the Host header. Check that the domain name is free before assigning it. Use HTTPS on the public side, with no cache and no additional sign-in challenges. OAuth needs the whole domain, including the discovery paths.
4. Check that the tunnel is active in Cloudflare and that the root shows the panel. An anonymous request to `/mcp` must return 401. Open your invitation in your usual browser, create a password and enable the second factor under **Seguridad de la cuenta** (Account security). Store the recovery codes privately. To replace an administrator invitation that has not been used yet, run `./prod admin you@example.com`.
5. As administrator, generate an invitation for each person from the panel and deliver it privately. The email identifies the invited person. The panel generates a link, and the administrator chooses how to share it. Password access is granted to whoever holds the link.

## Connect ChatGPT, Claude or another application

Start the connection from the person's own assistant account. Add the MCP server with the shared URL and OAuth authorization with dynamic registration. If your mobile app only lets you use connectors that already exist, create the connector on the web with the same account. The QR code appears in the authorization browser that the application opens.

1. Sign in to your invited account. If it is your first time, name the number, review the conditions and press **Vincular WhatsApp** (Link WhatsApp).
2. With two devices, open WhatsApp on your phone, go to **Linked devices → Link a device** and scan the QR code shown on the other device.
3. With a single phone, expand **Estoy usando el mismo teléfono** (I am using the same phone), enter your number with the international prefix and request the code. Follow WhatsApp's option to link with a phone number, and return to the browser. If WhatsApp does not offer that option, show the QR code on another screen. Do not share QR codes or pairing codes.
4. Once linking is confirmed, choose the account and press **Autorizar lectura** (Authorize reading). Check the callback domain. The assistant's request expires after 15 minutes. If it expires, restart authorization. A completed link is kept even if you close the page.
5. Try "List my chats and summarize what I still need to answer today. Point out deleted messages." To add another number, use **Añadir otro WhatsApp** (Add another WhatsApp) and authorize another connection in the client if it supports several.

ChatGPT and Claude have preconfigured callbacks. For another client that supports discovery, dynamic registration, OAuth 2.0 with PKCE S256 and MCP over HTTP, add its **exact** callback URL to `callbacks` in the private configuration. HTTPS is accepted, as is HTTP on the local loopback address. Review the provider first. Do not use wildcards. The client must support `none` or `client_secret_post`. Compatibility with every client is not guaranteed. See the [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

## Connection with the assistant

In the authorization browser, leave **Mantener la conexión** (Keep the connection) checked if you want the assistant to be able to renew access. Read permission is still limited to one hour per credential. Each valid renewal issues another single-use refresh credential and restarts the 30-day period. If you clear the checkbox or the client does not support renewal, the authorization lasts one hour at most. Under **Mis cuentas** (My accounts) you can see the state of each application's permission, its expiry in UTC and, once it happens, the latest renewal. You can revoke permissions at any time.

Earlier authorizations keep their limits. If **Sin renovación** (No renewal) appears, authorize the connector in ChatGPT again and keep the box checked. This does not need another WhatsApp QR code. The server accepts clients registered with `refresh_token` even if they only request `whatsapp.read`. The client has to store and use the issued credential. If it asks for access again, check the panel and see the [OpenAI guide on renewal](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

## Queries for summarizing conversations

To summarize the day, try "Use get_digest to summarize today's WhatsApp messages by conversation and flag what is urgent". On [ChatGPT web](https://chatgpt.com/), open the connection and press **Refresh** so that it detects the tool. Check that `get_digest` appears and start a new conversation. See the [OpenAI guide on refreshing metadata](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/#refresh-metadata).

- `get_digest` gathers the text of the permitted chats in a single paginated query. ChatGPT or Claude writes the summary. No other API is involved, and neither summaries nor results are cached.
- With no options, it uses the profile's current day. It accepts `period` with `today`, `yesterday` or `last_7_days`. It also accepts `from` and `to` together, up to 31 days inclusive. To narrow the reading, use `kind` with `direct` or `group`, or name a single chat with `chat` or `name`. Name matching ignores accents and case and prefers an exact match. If there are several candidates, it returns options without text so that you can choose the chat.
- Each page groups up to 250 messages and limits the blocks to 24 KiB before metadata is added. Each chat has its own author directory per page. To compare authors between pages, use `author_id` within the same chat. Follow `next_cursor` with the same filters, and fetch the rest of long messages with `get_message_part`. The archive's coverage warnings still apply.
- To find a phrase, use `search_messages`. For pending replies, use `get_pending_replies` directly. The earlier tools are still available, and paginated queries return up to 50 records by default.

## Contact access

Under **Mis cuentas → Acceso a contactos** (My accounts → Contact access), search for a name or filter by type, clear the entries you want to hide and press **Guardar cambios** (Save changes). All new contacts are allowed by default. The **Sin acceso** (No access) filter lets you review and undo the selection. Changes apply in PostgreSQL from the next query, for all of that profile's MCP clients and administrators. Only the owner can change the exceptions. A change invalidates earlier pagination cursors and keeps the authorizations.

- Clearing a person hides the whole direct chat and the messages identified as theirs in groups, including those that arrive later. Clearing a group hides only that group.
- The list includes the chats in the archive and the people identified in groups. When a name is missing, use the pseudonym and the example group. A person may have two identifiers until WhatsApp communicates that they are equivalent. If they appear separately, clear both. When they are merged, the restriction prevails.
- Capture and retention continue. Checking the box again gives access to the retained history. Mentions, quotes copied by other people, results of queries already started and text already delivered to an assistant may remain visible.

## Contact names

MCP gives priority to the name you saved in your address book when WhatsApp shares it with the linked device. If you see a profile name, go to **Mis cuentas** as the owner and press **Actualizar nombres de la agenda** (Update address book names) while the session is connected. Wait at least a minute between attempts. Query your assistant again from the first page. The MCP permission and the WhatsApp session are kept.

- In individual conversations, `list_chats` returns `saved_contact` to indicate whether a saved name was found. If it is missing, the available chat title or the profile name is used.
- In groups, the group title is kept. If the sender's name is unknown, their pseudonym is kept. `from_me` identifies your own messages, even if a contact is called "Yo". To tell apart people with the same name in a chat, use `author_id`.
- The refresh processes the contacts WhatsApp delivers in memory. It saves only names associated with individual chats or senders in the archive, separated by profile. MCP permissions also allow these names to be seen. They apply to earlier messages and are kept in encrypted backups. If a contact disappears from the address book, the last known name may remain. Changes made in the panel do not edit the phone's address book.

## What is archived and who can query it

- All supported chats with text and links. The initial history is limited to seven days and 1,000 messages per run, if WhatsApp delivers them. Media files, statuses, channels, view-once messages and identifiable disappearing messages are excluded. There is not always enough metadata to detect disappearing messages. Disconnections, failures or write queue limits can leave gaps.
- Identifiable deletions mark the message as deleted. The text is kept until it expires. Initial retention is 90 days per number, adjustable from 1 to 3,650 days. When you shorten the period, queries stop showing expired messages and maintenance periodically removes the rows. Chat names and account data have an independent life cycle. Data may remain in earlier backups until they rotate.
- **The administrator can authorize reading of other owners' active accounts through MCP.** Owners are told before linking, and it is recorded in the owner's recent authorizations. The query log keeps the time, user, account reference and action for 90 days. Neither the query body nor the message body is logged.
- **Revocar** (Revoke) invalidates the current permissions for that number, including the administrator's. While it remains enabled, the administrator can authorize again. **Pausar** (Pause) stops the receiver and prevents new authorizations until you resume. Queries in progress may finish. To close the WhatsApp session, also remove the device from the phone. To replace an invalidated session, use **Volver a vincular** (Link again) with the same number. Each number stays associated with its initial profile.
- The web identity and the PostgreSQL roles separate profiles. The shared web service can derive the readers' credentials. The server operator and the backup service have privileged access. Active databases and session keys are protected by local permissions. Disk encryption is recommended. The backup is encrypted with age. Cloudflare terminates the HTTPS connection, and each assistant receives the data its client queries.
- [Baileys](https://github.com/WhiskeySockets/Baileys) is an unofficial client that works as a linked device. It may suffer incompatible changes, disconnections or account restrictions. The application does not guarantee complete capture. Before inviting others, test with non-sensitive data and go over the privacy policy with each owner.

## Architecture

| Container | Responsibility and access |
| --- | --- |
| `wa-prod-web` | Panel, identity, OAuth, seven MCP tools and event persistence. Does not mount the WhatsApp sessions |
| `wa-prod-provider` | Local bridge and WhatsApp adapter. One session and SQLite queue per number, without PostgreSQL credentials |
| `wa-prod-db` | PostgreSQL 18 with no TCP listener. Identities, archive, per-number roles, row permissions, OAuth and audit |
| `wa-prod-backup` | Encrypted backup with no network. Uses an administrative database connection and only the public age recipient |
| `wa-prod-tunnel` | cloudflared with the token in a file. Starts once the token is configured |

Each receiver keeps its own session inside the same provider container. A process failure can affect all of them. The application talks to the bridge over private Unix sockets and accepts normalized events. Only the adapter knows the WhatsApp protocol. See [the provider contract](../src/providers/README.md) to replace Baileys. The SQLite session contains the device keys. Production messages are stored in PostgreSQL.

Accounts are created in an installation independent of `./wa` and `./familia`. Those earlier archives are left intact. Historical SQLite archives are not imported automatically.

## Private configuration and alerts

The values are in `production-data/config/app/settings.json`. Edit it only on the server and keep mode 600. The example uses made-up data. Leave out the Google keys and the SMTP object if you are not configuring them yet.

```json
{
  "origin": "https://wa.example.com",
  "callbacks": [],
  "googleClientId": "client-identifier",
  "googleClientSecret": "client-secret",
  "smtp": {
    "host": "smtp.example.org",
    "port": 465,
    "user": "alerts@example.org",
    "password": "application-password",
    "from": "alerts@example.org",
    "to": "admin@example.org"
  }
}
```

Google requires a web application OAuth client with the exact callback `https://wa.example.com/auth/google/callback`. Only a verified email that matches the invitation is accepted. Someone registered with a password can link Google from **Seguridad** (Security). The optional second factor also applies with Google.

After changing settings, run `./prod parar` and `./prod iniciar`. Alerts need your own SMTP server with TLS. They report persistent failures of receivers and maintenance, and late backups. A complete shutdown of the host or of the web service itself requires external monitoring. Emails do not carry conversations.

## Operation on Linux

Use a normal user, Bash, flock, GNU utilities and rootless Podman with pasta. Docker can be selected with `WA_ENGINE=docker`, but it has not been validated natively. No port is opened on the host. The first installation downloads dependencies and the PostgreSQL and cloudflared images.

```bash
cd ~/whatsapp-drive
./prod preparar
./prod configurar wa.example.com
./prod iniciar
./prod estado
```

| Command | Purpose |
| --- | --- |
| `./prod preparar` | Build the images |
| `./prod configurar DOMAIN` | Initialize a private environment |
| `./prod iniciar` | Start and apply migrations |
| `./prod parar` | Shut down without deleting data |
| `./prod estado` | Check services, tunnel and latest backup |
| `./prod actualizar` | Back up, rebuild and restart the services |
| `./prod activar` | Configure the tunnel and create the first invitation |
| `./prod admin EMAIL` | Create a private administrator invitation |
| `./prod token` | Store the Cloudflare token privately |
| `./prod copia` | Create an encrypted local backup |
| `./prod verificar BACKUP KEY` | Rehearse recovery in a disposable destination |
| `./prod restaurar BACKUP KEY` | Recover into an empty installation |
| `./prod corte` | Stop the source and produce the final migration backup |
| `./prod cancelar-corte` | Allow the source to start again |
| `./prod privacidad` | Export current removals, exclusions and retention periods |
| `./prod revisar FILE` | Apply removals, exclusions and periods before publishing |
| `./prod publicar` | Publish the tunnel after a restore |

On a server that is already configured, keep the previous package, check the backup and run `./prod actualizar`. The update holds the installation lock, builds the images, stops access and leaves a `wa-update-*.age` backup outside the rotation before migrating. It applies pending migrations in one transaction. Images are identified by their content. Review and update the pinned versions before publishing each new version.

If the process is interrupted, resume with the same code and `./prod actualizar`. If a container was left in a failed shutdown state, first use `./prod parar`. If the migration fails without changing the schema, the launcher tries to start the previous images. If the schema was already committed, keep the data and the earlier backup. To recover the previous version, bring up a separate destination compatible with the earlier schema and validate the restore before switching traffic. Keep the original installation until you have checked messages and permissions later than the backup. Do not reuse the directory with another engine or another installation name.

The unit `scripts/whatsapp-production.service` assumes the project is in `~/whatsapp-drive`. To install it on a new server with a systemd user instance, run `loginctl enable-linger "$USER"` and `systemctl --user enable --now "$PWD/scripts/whatsapp-production.service"`. If the terminal session cannot reach the bus, use `systemctl --user --machine="$USER@.host" status whatsapp-production.service`. This unit coordinates startup and shutdown. To check the containers, use `./prod estado`. Verify startup after a physical reboot in a maintenance window.

## Backups and moving servers

A backup is created when the backup service starts and every hour after that. The latest 24 are kept in `production-data/backups/`. Manual backups also count toward the rotation. Messages, WhatsApp sessions, encrypted or derived passwords, PostgreSQL roles and the tunnel token are sensitive data. Keep the key `production-data/keys/recovery.agekey` protected and store another copy of it off the server. After verifying it, you can remove the private key from the host and keep the file `backups/recipient` to encrypt new backups.

**Losing the whole server also destroys the local backups.** The one-hour objective only covers failures where storage is recoverable and backups are correct. Watch the free space. The container uses a 2 GiB in-memory temporary filesystem for backup and restore. If the archive grows, adjust `WA_BACKUP_TMP_GB` and check RAM use and backup time.

The periodic backup first captures the sessions and queues and then dumps PostgreSQL. It may repeat events or leave out later activity. The service verifies the size and hash of the latest backup every five minutes and publishes the result for alerts. `./prod estado` checks it again. Schedule regular rehearsals with `./prod verificar ~/copia.age ~/recovery.agekey` and the private key under your control. The rehearsal uses a disposable database and does not open the tunnel. Final and pre-update backups are kept separately. Review their space and expiry.

### Planned migration

1. On the source, disable automatic startup and avoid new operations. Keep the exact code of the version you are moving. Run the cutover and export the private inventory after it finishes.

```bash
umask 077
./prod corte
./prod privacidad > ~/privacidad.json
```

The cutover closes the tunnel and the website, keeps writing available for events already received and stops the receivers. A pending queue prevents the final backup from completing. In that case, with the destination off, run `./prod cancelar-corte`, `./prod parar` and `./prod iniciar`, recover the connection and wait for the queues to empty before repeating. Do not run two copies with the same sessions.

2. Transfer the code, the final file `wa-migration-*.age` and the inventory to the new server. Carry the private key separately. Verify the SHA-256 hash shown by the cutover and the origin of the inventory over a trusted channel. Restoring SQL implies administrative privileges. Inventory validation checks the origin, date and cutover, but does not replace a trusted channel.

3. In a new folder with the extracted code and no previous data, use the final backup as `~/copia.age`.

```bash
./prod preparar
./prod restaurar ~/copia.age ~/recovery.agekey
./prod revisar ~/privacidad.json
./prod iniciar
./prod estado
```

If the restore is interrupted, repeat `./prod restaurar` with the same files. A marker prevents a half-restored destination from starting. If the data does not match, keep the directory for diagnosis and return to an empty destination. The review requires the version 3 inventory generated with this update. It applies removals, the shortest retention period and the union of the exclusions in the backup and the inventory. If you recover an earlier backup, review the checkboxes before reauthorizing MCP. An old periodic backup needs a current inventory from the same installation, later than the backup. Store that inventory off the server too, and update it when removals, periods or contact exceptions change. If you have lost it, keep the service private until you can reliably reconstruct those decisions.

4. The destination starts unpublished. Review the domain, the credentials and changes later than the backup. Passwords, second factor and recovery codes return to the date of the backup. Web sessions, invitations and OAuth permissions are discarded. Numbers are left paused.

5. With the source off and the destination verified, use `./prod token` if the token is missing, then `./prod publicar` and `./prod estado`. Resume the receivers on the website. If WhatsApp invalidated a session, link the number again. Authorize the connectors again and verify automatic startup.

## Tests and code

With Node 24, run `npm ci --ignore-scripts` and `npm test`. The three tests that need a temporary PostgreSQL run with `npm run test:storage`. The rehearsal `bash db/postgres/test.sh` verifies the base design with 50 made-up accounts. To test backups, build the helper with `podman build -t localhost/wa-pg-backup-test -f Dockerfile.backup .` and use `npm run test:backup`. The rehearsal `bash scripts/test-release.sh` builds two temporary installations with Podman, checks the lock and the update, migrates without a tunnel and cleans up the test data.

For the mobile flow, `bash scripts/test-production.sh` requires Podman, Chromium, openssl, playwright-core and the path to the executable in `CHROMIUM_PATH`. It runs the real panel with local HTTPS, a simulated provider and a disposable PostgreSQL. The OAuth callback is intercepted inside Chromium. It does not connect a real phone.
