import _ from 'lodash'
import { HOST, MCP_URL, PORT } from './config'
import * as admin from './admin'
import { serveMedia } from './media'
import { ownerOnly } from './owner'
import { handleMcp } from './mcp'
import * as oauth from './oauth'
import { db, grantedChatIds } from './db'
import { startWebhooks } from './webhooks'
import { getWaState } from './whatsapp'

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id',
}

function withCors(res: Response) {
  _.forOwn(cors, (v, k) => res.headers.set(k, v))
  return res
}

const preflight = () => new Response(null, { headers: cors })

export function startServer({ port = PORT, hostname = HOST } = {}) {
  startWebhooks()
  return Bun.serve({
    hostname,
    port,
    idleTimeout: 0, // media downloads can stream for a long time
    development: false, // never serve Bun's error page (stack traces, source paths)
    error(err) {
      console.error('Request failed:', err)
      return new Response('Internal error', { status: 500, headers: { 'content-type': 'text/plain' } })
    },
    routes: {
      // Landing page: the consent flow itself is reached through an MCP client, not directly.
      '/': () => {
        const wa = getWaState()
        const status =
          wa.status === 'open' ? `connected as ${wa.me?.name ?? wa.me?.id ?? 'unknown'}`
          : wa.status === 'stopped' ? `stopped: ${wa.stopReason}`
          : wa.status === 'unlinked' ? 'not linked (a QR code is shown when you connect)'
          : 'not linked yet (you will be shown a QR code when you connect)'
        return new Response(
          `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>WhatsApp MCP</title>
<body style="font:15px/1.5 system-ui,sans-serif;max-width:560px;margin:3rem auto;padding:0 1rem">
<h1 style="font-size:1.3rem">WhatsApp MCP server</h1>
<p>WhatsApp: <b>${Bun.escapeHTML(status)}</b></p>
<p>Add this URL as an MCP server in your client. It will open the connect page, where you choose which chats the agent can see:</p>
<pre style="padding:.8rem;border-radius:8px;background:#8881;overflow:auto">${Bun.escapeHTML(MCP_URL)}</pre>
<pre style="padding:.8rem;border-radius:8px;background:#8881;overflow:auto">claude mcp add --transport http whatsapp ${Bun.escapeHTML(MCP_URL)}</pre>
<p><a href="/admin">Manage connections and webhooks</a></p>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      },
      // For the hourly health check. No message content or account details.
      '/health': () => {
        const wa = getWaState()
        const granted = grantedChatIds()
        const q = (sql: string, ...args: string[]) => (db.query(sql).get(...args) as { n: number }).n
        const leaked = granted.length
          ? q(`SELECT COUNT(*) AS n FROM messages WHERE chat_id NOT IN (${granted.map(() => '?').join(',')})`, ...granted)
          : q('SELECT COUNT(*) AS n FROM messages')
        return Response.json(
          {
            // Not linked is fine only while no agent depends on WhatsApp.
            ok: wa.status === 'open' || ((wa.status === 'unlinked' || wa.status === 'qr') && granted.length === 0),
            ...(wa.reachoutLockedUntil ? { sends_blocked_until: new Date(wa.reachoutLockedUntil).toISOString() } : {}),
            whatsapp: wa.status,
            ...(wa.stopReason ? { stop_reason: wa.stopReason } : {}),
            granted_chats: granted.length,
            stored_messages: q('SELECT COUNT(*) AS n FROM messages'),
            ungranted_messages_stored: leaked,
            uptime_seconds: Math.round(process.uptime()),
          },
          { headers: { 'cache-control': 'no-store' } },
        )
      },
      '/.well-known/oauth-protected-resource': () => withCors(oauth.protectedResourceMetadata()),
      '/.well-known/oauth-protected-resource/mcp': () => withCors(oauth.protectedResourceMetadata()),
      '/.well-known/oauth-authorization-server': () => withCors(oauth.authorizationServerMetadata()),
      '/.well-known/openid-configuration': () => withCors(oauth.authorizationServerMetadata()),
      '/register': { POST: async req => withCors(await oauth.register(req)), OPTIONS: preflight },
      '/token': { POST: async req => withCors(await oauth.tokenEndpoint(req)), OPTIONS: preflight },
      '/revoke': { POST: async req => withCors(await oauth.revokeEndpoint(req)), OPTIONS: preflight },
      // Approving access acts as the account owner, so these pages are owner-only (see owner.ts).
      '/authorize': { GET: ownerOnly(oauth.authorizePage), POST: ownerOnly(oauth.authorizeSubmit) },
      '/authorize/status': { GET: ownerOnly(oauth.authorizeStatus) },
      '/authorize/chats': { GET: ownerOnly(oauth.authorizeChats) },
      '/admin': { GET: ownerOnly(admin.page) },
      '/admin/api/state': { GET: ownerOnly(admin.state) },
      '/admin/api/sync': { POST: ownerOnly(admin.sync) },
      '/admin/api/connections/:grant/revoke': { POST: ownerOnly(admin.revoke) },
      '/admin/api/connections/:grant/remove-chat': { POST: ownerOnly(admin.removeChat) },
      '/admin/api/connections/:grant/stop-sending': { POST: ownerOnly(admin.stopSending) },
      '/admin/api/connections/:grant/webhooks': { POST: ownerOnly(admin.addWebhook) },
      '/admin/api/webhooks/:webhook/delete': { POST: ownerOnly(admin.deleteWebhook) },
      '/admin/api/webhooks/:webhook/enable': { POST: ownerOnly(admin.enableWebhook) },
      '/admin/api/webhooks/:webhook/test': { POST: ownerOnly(admin.testWebhook) },
      '/media/:token': { GET: serveMedia, HEAD: serveMedia },
      '/mcp': async req => {
        if (req.method === 'OPTIONS') return preflight()
        const grant = oauth.authenticate(req)
        if (!grant) return withCors(oauth.unauthorized())
        return withCors(await handleMcp(req, grant))
      },
    },
    fetch: () => new Response('Not found', { status: 404 }),
  })
}
