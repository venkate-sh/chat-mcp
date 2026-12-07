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

When an agent disconnects, everything only it could see is deleted: when you revoke it (`bun run grants revoke`), when the client revokes its token, or when its tokens expire (30 days unused). A sweep checks every minute and at startup.

Photos, videos, voice notes and documents are not downloaded ahead of time. Messages say what they carry (`media.kind`, type, size, duration), and the `get_media` tool returns a 15-minute link that streams the file from WhatsApp through the server to whoever opens it, without saving a copy. Images can also be returned inline.

If you unlink the server from your phone, the next connect shows a fresh QR code.

New links pair as Chrome (like WhatsApp Web): WhatsApp refuses new "Desktop" companions. If nobody scans the QR code, pairing goes idle until the connect page is opened again.

**Webhooks.** An agent can call `subscribe_chat(chat_id, url)` to have every new message, edit and deletion in a chat it can read POSTed to `url` as JSON (`{event, subscription_id, chat_id, message}`, same message shape as `get_messages`). History fetched from the phone is not sent. Requests carry `x-chat-mcp-timestamp` and `x-chat-mcp-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`, keyed with the secret returned by `subscribe_chat`. URLs must be https, or plain http to localhost / the tailnet. Failed deliveries are retried (2s, 15s, 60s); after 20 failures in a row the subscription is disabled. `list_subscriptions` and `unsubscribe` manage them, and they are deleted when the agent disconnects. Your own messages are only sent with `include_own: true`.

- Data lives in `data/`: `whatsapp.db` (messages of granted chats, plus chat and contact names), `auth/` (WhatsApp session, which gives full access to your account).
- `bun run grants` lists connected agents and what they can see; `bun run grants revoke <id>` cuts one off and deletes what only it could see.
- `bun test` runs the test suite against a fake WhatsApp socket and phone.
- `bun run health` checks the service, WhatsApp connection, tailnet HTTPS and that nothing is stored for ungranted chats; restarts the service if it is down. `/health` on the server returns the same status as JSON (no message content).

**Running on this machine.** `~/.config/systemd/user/chat-mcp.service` runs the server (log: `~/.local/state/chat-mcp/server.log`), published with `sudo tailscale serve --bg --https=8796 http://127.0.0.1:8796`. `chat-mcp-health.timer` runs `bun run health` hourly and appends a JSON line to `~/.local/state/chat-mcp/health.jsonl`; failures also raise a desktop notification.

Env: `PORT`, `HOST` (default `127.0.0.1`), `PUBLIC_URL` (set when exposing through a tunnel), `DATA_DIR`. The server listens on localhost; `sudo tailscale serve --bg $PORT` publishes it over HTTPS to your tailnet (MCP clients require HTTPS for non-localhost OAuth), and `.env` sets `PUBLIC_URL` to that address. The connect page and `/admin` only work for the Tailscale logins in `ADMIN_LOGINS` (taken from the header `tailscale serve` adds); the server refuses to start with an https `PUBLIC_URL` and no `ADMIN_LOGINS`. Disable with `sudo tailscale serve --https=443 off`.

To keep the account from looking like a bot: sending is capped at 5 messages a minute, 30 an hour and 100 a day across all agents. Reconnects back off from 3s up to 10 minutes. If WhatsApp refuses the connection (403), bans or restricts the account (402, 406), rejects the client (405, 409), another session takes over (440) or devices get out of sync (411), the server stops reconnecting and shows why on the landing page; fix the cause, then restart. A logout (401) keeps the old session in `data/auth.logged-out-*` for inspection. If WhatsApp restricts messaging new people, all sends are blocked until it ends.
