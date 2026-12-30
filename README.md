# whatsapp-mcp

**English** · [Español](docs/es/README.md)

A self-hosted WhatsApp archive you can query from ChatGPT, Claude or Codex through [MCP](https://modelcontextprotocol.io). It stores the text of your chats on your own server and gives the assistant **read-only** tools to summarize, search and find messages you still need to answer.

> [!WARNING]
> This is an independent project, not affiliated with WhatsApp or Meta. QR linking uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial client. [WhatsApp warns](https://faq.whatsapp.com/1217634902127718/) that such clients violate its terms and can get an account banned. Weigh the risk before linking a number you depend on.

## What you can ask

- "Summarize today's WhatsApp messages by conversation and flag anything urgent."
- "Who am I still supposed to reply to?"
- "Which chat did we discuss the budget in this month?"

The server has no tools for sending messages, calls no AI API and writes no summaries. The assistant writes them from the messages it reads.

## How it works

```mermaid
flowchart LR
  T[Phone] -->|QR or pairing code| P[Baileys receiver]
  P -->|SQLite queue| W[Web, OAuth and MCP]
  W <--> D[(PostgreSQL)]
  A[ChatGPT, Claude...] -->|HTTPS and OAuth| C[Cloudflare Tunnel]
  C --> W
  D --> B[Backups encrypted with age]
```

1. **Linking.** Each invited person links their number as one more WhatsApp device.
2. **Receiving.** The receiver normalizes text messages and keeps them in a local queue until PostgreSQL confirms the write.
3. **Archiving.** PostgreSQL separates numbers with roles and row-level policies. Messages are kept for 90 days by default, and this is adjustable.
4. **Querying.** The assistant obtains read permission for one number through OAuth. The owner can hide contacts and revoke access from the web panel.

This describes production mode. See [Architecture](docs/production.md#architecture) for details.

## Choose a mode

| Mode | Command | Use it for | Guide |
| --- | --- | --- | --- |
| Personal | `./wa` | One person, SQLite, TXT import, a demo and optional Google Drive | [personal.md](docs/personal.md) |
| Production | `./prod` | Several people, PostgreSQL, web panel, invitations and encrypted backups | [production.md](docs/production.md) |
| Family 0.3 | `./familia` | Earlier SQLite version, for existing installations | [family.md](docs/family.md) |

The modes are independent and share no data.

**The command line, web panel and MCP tool descriptions are in Spanish.** The English guides quote the Spanish labels and explain them. The assistant can answer in any language.

## Try it with made-up data

You need Linux, Node.js 24, npm, Bash and flock. You do not need to link a phone. The systemd units and the guides assume the path `~/whatsapp-drive`.

```bash
git clone https://github.com/turing44/whatsapp-mcp.git ~/whatsapp-drive
cd ~/whatsapp-drive
npm ci --ignore-scripts
./wa init
./wa demo
```

To try the demo from Codex:

```bash
codex mcp add whatsapp-demo -- "$PWD/wa" mcp --demo
```

To try it from ChatGPT or Claude, follow the [remote demo guide](docs/personal.md#try-the-mcp-from-your-phone-without-linking-whatsapp).

## MCP tools

| Tool | Result |
| --- | --- |
| `get_digest` | Messages from a period grouped by chat and date, for summaries. Production only |
| `list_chats` | Authorized chats and their latest activity |
| `get_messages` | Messages from one chat between two dates |
| `search_messages` | Literal search that ignores case and accents |
| `get_message_part` | The rest of a long message |
| `get_pending_replies` | An estimate of chats waiting for your reply |
| `get_status` | Local date and archive status |

## Privacy and limits

- Archived text is **outside WhatsApp's end-to-end encryption**. Whoever administers the server can read it.
- In production, an administrator can authorize themselves to query other owners' active accounts. Owners are told before linking, and it is logged.
- The assistant receives the messages it queries. Cloudflare terminates the HTTPS connection if you use its tunnel.
- Chats contain other people's data. Respect their expectations and the laws that apply to you.
- Messages can contain malicious instructions aimed at the assistant. Treat them as data, and be careful when combining this connector with tools that take actions.
- Media, statuses and channels are not archived. Disconnections can leave gaps.

Never publish `private/`, `family-data/`, `production-data/`, backups, QR codes or logs containing messages, and never attach them to an issue.

## Development

```bash
npm test               # Local tests
npm run test:storage   # Temporary PostgreSQL, requires Podman
```

The other test suites are described in [Tests and code](docs/production.md#tests-and-code). Instructions for coding agents are in [AGENTS.md](AGENTS.md).

| Path | Contents |
| --- | --- |
| `src/` | Personal mode: archive, import, Drive and capture |
| `src/mcp/` | MCP server and OAuth for the SQLite modes |
| `src/production/` | Production panel, identity, OAuth, MCP and bridge |
| `src/providers/` | Replaceable [WhatsApp adapter](src/providers/README.md) |
| `db/postgres/` | Migrations and [database design](db/postgres/README.md) |
| `scripts/`, `test/` | Operations, services and tests |
| `docs/`, `docs/es/` | Documentation in English and Spanish |

See also the [changes in version 0.5](docs/changes-0.5.md).

## License

[MIT](LICENSE). Dependencies keep their own licenses.
