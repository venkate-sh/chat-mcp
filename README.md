# WhatsApp MCP server

Links to your WhatsApp account through Baileys (as a linked device) and makes chats available over MCP. When you connect an agent, you choose which DMs, groups, and channels it can see. Only those chats' messages are stored (SQLite); every other chat is just a name in the list.

```bash
bun install
cp .env.example .env   # set PORT and PUBLIC_URL
bun start
```

Connect an MCP client to `$PUBLIC_URL/mcp` (or `http://localhost:$PORT/mcp` on this machine). The connect page has two steps:

1. **Link WhatsApp**: shown only if the server isn't linked yet. Scan the QR code from WhatsApp > Settings > Linked devices.
2. **Choose chats**: tabs for Chats, Groups, Businesses and Channels. The agent can only see the chats you tick.

When you approve chats, the server asks your phone for their recent history (100 messages each, 50 per request, one request at a time) and keeps them in sync from then on. Agents get older messages by paging back with `get_messages`, which fetches more from the phone when needed; the phone has to be online for that. Messages of chats nobody is connected to are never stored.

When an agent disconnects, everything only it could see is deleted: when you revoke it (`bun run grants revoke`), when the client revokes its token, or when its tokens expire (30 days unused). A sweep checks every 10 minutes and at startup.

Photos, videos, voice notes and documents are not downloaded ahead of time. Messages say what they carry (`media.kind`, type, size, duration), and the `get_media` tool returns a 15-minute link that streams the file from WhatsApp through the server to whoever opens it, without saving a copy. Images can also be returned inline.

If you unlink the server from your phone, the next connect shows a fresh QR code.

- Data lives in `data/`: `whatsapp.db` (messages of granted chats, plus chat and contact names), `auth/` (WhatsApp session, which gives full access to your account).
- `bun run grants` lists connected agents and what they can see; `bun run grants revoke <id>` cuts one off and deletes what only it could see.
- `bun test` runs the test suite against a fake WhatsApp socket and phone.

Env: `PORT`, `HOST` (default `127.0.0.1`), `PUBLIC_URL` (set when exposing through a tunnel), `DATA_DIR`. The server listens on localhost; `sudo tailscale serve --bg $PORT` publishes it over HTTPS to your tailnet (MCP clients require HTTPS for non-localhost OAuth), and `.env` sets `PUBLIC_URL` to that address. There is no password: anyone on your tailnet can open the connect page. Disable with `sudo tailscale serve --https=443 off`.

To keep the account from looking like a bot: sending is capped at 5 messages a minute, 30 an hour and 100 a day across all agents. Reconnects back off from 3s up to 10 minutes. If WhatsApp refuses the connection (403), another session takes over (440) or devices get out of sync (411), the server stops reconnecting and shows why on the landing page; fix the cause, then restart.
