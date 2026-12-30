# Family WhatsApp over MCP (0.3)

**English** · [Español](es/familia.md)

> This is the earlier SQLite version, kept for existing installations. For a new one, use [Production](production.md). `wa.example.com` is a placeholder for your own domain.

Everyone uses **https://wa.example.com/mcp** in their own ChatGPT or Claude account. A Cloudflare tunnel delivers requests to a shared MCP server. The authorization code assigns a profile to the OAuth permission. The AI does not receive a profile selector. Each number has its own receiver, session and SQLite archive.

## What each part can read

- The owner scans the QR code with their phone, agrees which chats to archive and separately authorizes which ones the AI can query. Start with a test conversation. Avoid confidential information and chats with disappearing messages or advanced privacy.
- The connector allows reading text. It has no tools for writing to WhatsApp. Only new, recognized text messages are archived while the receiver is connected. There may be gaps. Edits and deletions are not synchronized. Aliases and pseudonyms do not remove personal data from the text.
- The receiver uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial client that works as a linked device. WhatsApp may change the protocol, disconnect it or restrict the account. The receiver holds the credentials of a linked device and may receive other chats even though the archive filters by identifier.
- The server administrator can read the data and generate codes for any profile. The shared MCP mounts everyone's archives read-only and enforces isolation in the application. A serious failure of the MCP or the host could affect everyone. Local data needs disk protection and system permissions. Only the backup is encrypted automatically.
- Cloudflare terminates the HTTPS connection. The AI provider processes whatever its tools retrieve. Family mode uses neither Google Drive nor an OpenAI API key. Do not share the Linux account or the AI account between people. Never send codes, QR codes, sessions or tokens in a chat.

## Preparation

On Linux with Bash, coreutils, flock and rootless Podman with pasta and podman-compose. Alternatively, Docker Engine with Docker Compose v2 and permission to use it, selected with `export WA_ENGINE=docker` before the commands. Development uses Podman. Always use the same Linux user, without sudo. The preparation steps need network access to download images and packages.

```bash
cd ~/whatsapp-drive
./familia preparar
./familia configurar wa.example.com
./familia crear alicia
./familia iniciar
./familia estado
```

On an installation that is already prepared, `./familia estado` is enough. Do not create existing profiles again. Without a token, the MCP listens only on its container's local loopback. No port is published on the server. Family mode uses `family-data/` and leaves personal mode in `private/` and its demo intact.

## A fixed address

The demo's [quick tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) gives a random address with no availability guarantee. Use [a named tunnel managed by Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) to keep the URL when you move servers. It depends on the server, its network and Cloudflare. A single server is still a single point of failure.

1. In Cloudflare, open **Networking → Tunnels** and create a Cloudflared tunnel for the family. Copy only the connector token shown in the installation instructions. The container already takes care of running cloudflared.
2. On the server, run `./familia token`, paste the token at the hidden prompt and run `./familia iniciar`. Check in Cloudflare that the tunnel is listed as **Healthy**.
3. In the tunnel, add a published application route for the subdomain `wa` of `example.com`, with no path, type **HTTP** and destination **127.0.0.1:8787**. The full service is `http://127.0.0.1:8787`. The tunnel container shares the MCP's network. Keep the original Host, without overriding it. First check that the DNS name is not in use.
4. Publish the whole domain so that OAuth and discovery work. Require HTTPS at the edge. Avoid caching, logging bodies or credentials, and interactive challenges on that domain. The connector requires its own authentication. In a browser, the root must show the URL. A request to `/mcp` without permission must return 401. The public interface includes neither administration nor QR codes.
5. After validating the new domain, you can close the demo in its own terminal with Ctrl+C. The old domain's authorization does not carry over to the new one.

## Link each person

For another person, first run `./familia crear ana` and replace `alicia` with `ana` in the steps below. The profile identifier starts with a lowercase letter and accepts up to 24 lowercase letters, digits and hyphens. Profiles start with no chats. The initial time zone is `Europe/Dublin`.

```bash
./familia vincular alicia
```

In WhatsApp, the owner opens **Linked devices → Link a device** and scans the QR code in the private terminal. Wait for the connection notice. Generate activity in a single test chat to recognize its identifier, note it down privately and press Ctrl+C. This step only shows identifiers. No messages are archived. If the account was already linked, it may connect without showing another QR code. The archive stays associated with that number.

```bash
./familia agregar alicia prueba
./familia permitir alicia prueba
./familia recibir alicia
./familia estado
```

`agregar` (add) asks for the chat identifier in the terminal and enables local capture. `permitir` (allow) gives MCP access to the local history of that alias, including future messages. The alias is a short name of your choice. After you see **WhatsApp conectado** (WhatsApp connected), send a test text and check that it can be read.

Add **https://wa.example.com/mcp** as an MCP server with OAuth and dynamic registration in the owner's application. When the form opens from the application, check the domain. The administrator privately generates the code for the correct profile with **one** of these commands.

```bash
./familia codigo alicia chatgpt
./familia codigo alicia claude
```

In that form, enter your own profile, for example `alicia`, and paste the code. Both must match. It expires in ten minutes and works once. Another code for the same person and application replaces the earlier one without affecting anyone else. Existing permissions stay active until they expire or are revoked. In the app, ask "Which chats am I authorized to read? Summarize today's chat prueba and give the times". If the result is partial, check the state of the receiver.

## Access control and operation

- `./familia revocar alicia` invalidates that profile's permissions, renewals and pending codes in both applications. Queries already started may finish. The receiver keeps running.
- `./familia pausar alicia` stops that person's receiver. The authorized history can still be read. After pausing, use `./familia ocultar alicia prueba` to remove MCP access, or `./familia retirar alicia prueba` to remove future capture too. Earlier text remains in SQLite and in existing backups. Do not reuse an alias for another source. Resume with `./familia recibir alicia`.
- If the phone invalidated the session and a QR code no longer appears, run `./familia pausar alicia`, then `./familia revincular alicia`, and scan with the same number. Wait for the linking notice and press Ctrl+C. After confirmation, run `./familia recibir alicia`. The command uses a clean session and keeps the earlier one in a private directory `family-data/.relink-*`, which backups exclude. If you cancel, review the linked devices on the phone and close any unused session.
- To remove someone, revoke, pause and close the linked device from their phone. Protect the old archives and backups too.
- `./familia parar` stops everything and keeps the enabled profiles for the next `./familia iniciar`. If you update the code, stop, prepare the images again and start. `./familia estado` reports on the tunnel process, but an end-to-end check requires verifying the domain. If the receiver stops, check the device and run linking in the foreground.
- The optional user service `scripts/whatsapp-familia.service` assumes the project is in `~/whatsapp-drive`. With a working systemd user instance, install it with `install -Dm644 scripts/whatsapp-familia.service ~/.config/systemd/user/whatsapp-familia.service`, then `systemctl --user daemon-reload` and `systemctl --user enable --now whatsapp-familia.service`. To start without a login session, the administrator must enable persistence with `loginctl enable-linger USER`. Verify it after rebooting. If it is not active, run `./familia iniciar` manually.

## Encrypted backup and moving servers

```bash
./familia parar
./familia copia
```

Keep the age password in a password manager and copy the file `copia.age` off the server. The backup contains the code included when you ran `preparar`, profiles, messages, WhatsApp sessions, configuration and the tunnel token. **It does not include OAuth permissions**, to avoid reactivating revoked access. It does not include engine images, the personal installation, the demo state or the installed systemd service. If you were only making a routine backup, run `./familia iniciar` again.

To migrate, leave the old server stopped and disable its automatic startup. On the new one, install the container engine and Compose, extract the code package into an auxiliary folder, enter it and run the following with a trusted backup of your own.

```bash
./familia preparar
./familia restaurar ~/copia.age ~/whatsapp-drive
cd ~/whatsapp-drive
./familia preparar
./familia estado
./familia iniciar
```

The destination must be new. Review the chat authorizations before starting, especially if the backup is old. Check the tunnel, the sessions and each owner's access. Reconnect each application with a new code. If WhatsApp invalidated a session, it has to be linked again. Do not start two copies with the same sessions. An interrupted restore can leave decrypted data in a private `.partial.*` directory. Protect it, and delete it after reviewing the failure.

## Maintenance tests

`npm test`, with Node 24 and the dependencies installed, tests the tools, identity linking and permission isolation with made-up data. `python3 scripts/test-family.py` requires Podman, podman-compose, pexpect and the prepared images. It uses a temporary installation and a local substitute for cloudflared to check the network, permissions, backup and restore without contacting WhatsApp or publishing the tunnel.
