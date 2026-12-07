import { PUBLIC_URL } from './config'
import { BASE_CSS } from './consent-page'
import { db, disableSending, listGrantChats, liveGrants, removeChatFromGrant, revokeGrant } from './db'
import { tailscaleLogin } from './owner'
import { listSubscriptions, ping, subscribe, WebhookError } from './webhooks'
import { getWaState, syncChat } from './whatsapp'

// The management site: see connected agents, take chats away from them (never add: that only happens through
// the agent's own consent flow), disconnect them, and manage webhooks. Owner-only (see owner.ts).

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const fail = (status: number, error: string) => json({ error }, status)

/** POSTs must be same-origin JSON: a cross-site page can't send that without a CORS preflight we never answer. */
function sameOrigin(req: Request): boolean {
  // Exact type: `text/plain; application/json` contains the string but is a CORS "simple" type.
  if ((req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') return false
  // Browsers always send Origin on POST; it must be our public origin (never one derived from the request's Host).
  const origin = req.headers.get('origin')
  return !origin || origin === new URL(PUBLIC_URL).origin
}

async function body(req: Request): Promise<Record<string, unknown>> {
  return ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
}

const grantExists = (id: string) => liveGrants().some(g => g.id === id)

export function state(req: Request) {
  const wa = getWaState()
  return json({
    viewer: tailscaleLogin(req),
    whatsapp: { status: wa.status, me: wa.me, stopReason: wa.stopReason },
    connections: liveGrants().map(g => ({
      id: g.id,
      client: g.client ?? 'Unknown client',
      can_send: !!g.can_send,
      created_at: g.created_at,
      last_active_at: g.last_used_at,
      chats: listGrantChats(g.id).map(c => ({
        id: c.id,
        name: c.name ?? c.id.split('@')[0],
        kind: c.is_business ? 'business' : c.kind,
        stored: c.message_count,
        last_message_at: c.last_message_at,
      })),
      webhooks: listSubscriptions(g.id).map(w => ({
        id: w.id,
        chat_id: w.chat_id,
        url: w.url,
        include_own: !!w.include_own,
        status: w.disabled_at ? 'disabled' : w.failures ? 'failing' : 'active',
        failures: w.failures,
        last_error: w.last_error,
        last_delivered_at: w.last_delivered_at,
        created_at: w.created_at,
      })),
    })),
  })
}

type P = Request & { params: Record<string, string> }

export async function revoke(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  return revokeGrant(req.params.grant!) ? json({ ok: true }) : fail(404, 'No such connection')
}

export async function stopSending(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  if (!grantExists(req.params.grant!)) return fail(404, 'No such connection')
  return disableSending(req.params.grant!) ? json({ ok: true }) : fail(409, 'Sending is already off')
}

export async function removeChat(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  const { chat_id } = await body(req)
  if (typeof chat_id !== 'string') return fail(400, 'chat_id is required')
  if (!grantExists(req.params.grant!)) return fail(404, 'No such connection')
  return removeChatFromGrant(req.params.grant!, chat_id) ? json({ ok: true }) : fail(404, 'That chat is not part of this connection')
}

export async function addWebhook(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  const grantId = req.params.grant!
  if (!grantExists(grantId)) return fail(404, 'No such connection')
  const { chat_id, url, include_own } = await body(req)
  if (typeof chat_id !== 'string' || typeof url !== 'string') return fail(400, 'chat_id and url are required')
  if (!listGrantChats(grantId).some(c => c.id === chat_id)) return fail(400, 'Webhooks can only be added for chats this connection can read')
  try {
    const sub = subscribe(grantId, chat_id, url.trim(), include_own === true)
    return json({ id: sub.id, secret: sub.secret, ping: await ping(sub) })
  } catch (err) {
    if (err instanceof WebhookError) return fail(400, err.message)
    throw err
  }
}

export async function deleteWebhook(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  const { changes } = db.run('DELETE FROM webhooks WHERE id = ?', [req.params.webhook!])
  return changes ? json({ ok: true }) : fail(404, 'No such webhook')
}

export async function enableWebhook(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  const { changes } = db.run('UPDATE webhooks SET disabled_at = NULL, failures = 0, last_error = NULL WHERE id = ?', [req.params.webhook!])
  return changes ? json({ ok: true }) : fail(404, 'No such webhook')
}

export async function testWebhook(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  if (!db.query('SELECT 1 FROM webhooks WHERE id = ?').get(req.params.webhook!)) return fail(404, 'No such webhook')
  return json({ ping: await ping({ id: req.params.webhook! }) })
}

export async function sync(req: P) {
  if (!sameOrigin(req)) return fail(403, 'Cross-origin request refused')
  const { chat_id } = await body(req)
  if (typeof chat_id !== 'string') return fail(400, 'chat_id is required')
  const covered = liveGrants().some(g => listGrantChats(g.id).some(c => c.id === chat_id))
  if (!covered) return fail(404, 'No connection can read that chat')
  if (getWaState().status !== 'open') return fail(409, 'WhatsApp is not connected')
  syncChat(chat_id)
  return json({ ok: true })
}

export function page() {
  return new Response(PAGE, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'",
    },
  })
}

const PAGE = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400..600&family=Source+Serif+4:opsz,wght@8..60,400..600&display=swap">
<title>WhatsApp MCP · Connections</title>
<style>${BASE_CSS}
.shell{max-width:760px}
header.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:28px}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;color:var(--ink)}
.viewer{font-size:13px;color:var(--muted)}
.status{display:flex;align-items:center;gap:10px;padding:14px 18px;border:1px solid var(--line);border-radius:14px;background:var(--surface);margin-bottom:28px;font-size:14px}
.dot{width:9px;height:9px;border-radius:50%;background:var(--faint);flex:none}
.dot.ok{background:var(--ok)} .dot.bad{background:var(--clay)}
.conn{margin-bottom:22px}
.conn-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px;border-bottom:1px solid var(--line)}
.conn-head h2{font:400 21px/1.25 var(--serif);color:var(--ink);margin:0 0 4px}
.meta{font-size:13px;color:var(--muted);display:flex;flex-wrap:wrap;gap:4px 14px}
.pill{display:inline-block;font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--surface-2);border:1px solid var(--line);color:var(--muted)}
.pill.send{background:var(--clay-soft);border-color:transparent;color:var(--clay-strong)}
.pill.ok{background:var(--ok-soft);border-color:transparent;color:var(--ok)}
.pill.bad{background:var(--clay-soft);border-color:transparent;color:var(--clay-strong)}
.section{padding:14px 20px 16px;border-bottom:1px solid var(--line)}
.section:last-child{border-bottom:0}
.section h3{font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0 0 8px}
.item{display:flex;align-items:center;gap:12px;padding:9px 0;border-top:1px solid var(--line)}
.item:first-of-type{border-top:0}
.item .grow{flex:1;min-width:0}
.item .title{color:var(--ink);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item .sub{font-size:12.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.actions{display:flex;gap:6px;flex:none}
button{font:inherit;cursor:pointer}
.b{font-size:13px;font-weight:500;padding:6px 11px;border-radius:9px;border:1px solid var(--line-strong);background:var(--surface);color:var(--text)}
.b:hover{background:var(--surface-2)}
.b:disabled{opacity:.5;cursor:default}
.b.danger{color:var(--clay-strong)}
.b.danger:hover{background:var(--clay-soft);border-color:transparent}
.b.primary{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.empty{font-size:13.5px;color:var(--muted);padding:6px 0}
form.add{display:grid;grid-template-columns:1fr;gap:8px;margin-top:10px;padding:12px;border:1px dashed var(--line-strong);border-radius:12px}
form.add .row2{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
select,input[type=url]{font:inherit;font-size:14px;padding:8px 10px;border-radius:9px;border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);min-width:0}
input[type=url]{flex:1 1 260px}
label.chk{font-size:13px;color:var(--muted);display:flex;align-items:center;gap:6px}
.secret{margin-top:8px;padding:10px 12px;border-radius:10px;background:var(--ok-soft);font-size:13px;color:var(--text);word-break:break-all}
.secret code{background:transparent;border:0;padding:0}
.err{margin-top:8px;font-size:13px;color:var(--clay-strong)}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:var(--ink);color:var(--bg);padding:10px 16px;border-radius:10px;font-size:14px;box-shadow:var(--shadow)}
.intro{color:var(--muted);font-size:14px;margin:-12px 0 26px}
@media (max-width:560px){.conn-head{flex-direction:column}.item{flex-wrap:wrap}.actions{width:100%;justify-content:flex-end}}
</style></head>
<body><main class="shell">
<header class="top">
  <div class="brand"><span class="brand-mark"><svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2z"/></svg></span>WhatsApp MCP</div>
  <div class="viewer" id="viewer"></div>
</header>
<h1>Connections</h1>
<p class="intro">Agents you've approved and the chats they can read. You can take chats away or disconnect an agent here; to give an agent more chats, reconnect it from the agent.</p>
<div class="status" id="wa"><span class="dot"></span><span>Loading…</span></div>
<div id="list"></div>
</main>
<div class="toast" id="toast" hidden></div>
<script>
const $ = s => document.querySelector(s)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
let data = null
const revealed = {} // webhook id -> secret, shown once after creation

function ago(ts) {
  if (!ts) return 'never'
  const s = Math.max(0, Date.now() / 1000 - ts)
  if (s < 90) return 'just now'
  if (s < 5400) return Math.round(s / 60) + ' min ago'
  if (s < 129600) return Math.round(s / 3600) + ' h ago'
  return Math.round(s / 86400) + ' days ago'
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3500)
}
async function api(path, payload) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload ?? {}) })
  const out = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(out.error || 'Request failed (' + r.status + ')')
  return out
}
async function load() {
  const r = await fetch('/admin/api/state', { cache: 'no-store' })
  if (!r.ok) { $('#list').innerHTML = '<p class="empty">Could not load (' + r.status + ').</p>'; return }
  data = await r.json()
  render()
}

function render() {
  $('#viewer').textContent = data.viewer ? 'Signed in as ' + data.viewer : ''
  const wa = data.whatsapp
  const ok = wa.status === 'open'
  const label = ok ? 'WhatsApp connected' + (wa.me ? ' as ' + (wa.me.name || wa.me.id.split('@')[0].split(':')[0]) : '')
    : wa.status === 'stopped' ? 'WhatsApp stopped: ' + wa.stopReason
    : wa.status === 'unlinked' || wa.status === 'qr' ? 'WhatsApp not linked. Connect an agent to see the QR code.'
    : 'WhatsApp ' + wa.status + '…'
  $('#wa').innerHTML = '<span class="dot ' + (ok ? 'ok' : wa.status === 'stopped' ? 'bad' : '') + '"></span><span>' + esc(label) + '</span>'

  if (!data.connections.length) { $('#list').innerHTML = '<p class="empty">No agents are connected.</p>'; return }
  $('#list').innerHTML = data.connections.map(c => {
    const chatName = id => (c.chats.find(x => x.id === id) || {}).name || id.split('@')[0]
    const chats = c.chats.map(ch =>
      '<div class="item"><div class="grow"><div class="title">' + esc(ch.name) + '</div><div class="sub">' +
      esc(ch.kind) + ' · ' + ch.stored + ' stored · last message ' + esc(ago(ch.last_message_at)) + '</div></div>' +
      '<div class="actions"><button class="b" data-act="sync" data-chat="' + esc(ch.id) + '" title="Fetch older messages from your phone">Sync</button>' +
      '<button class="b danger" data-act="remove-chat" data-grant="' + c.id + '" data-chat="' + esc(ch.id) + '" data-name="' + esc(ch.name) + '">Remove</button></div></div>'
    ).join('')
    const hooks = c.webhooks.length ? c.webhooks.map(w => {
      const pill = w.status === 'active' ? '<span class="pill ok">active</span>' : '<span class="pill bad">' + w.status + '</span>'
      const sub = esc(chatName(w.chat_id)) + (w.include_own ? ' · incl. own' : '') + ' · last delivery ' + esc(ago(w.last_delivered_at)) + (w.last_error ? ' · ' + esc(w.last_error) : '')
      return '<div class="item"><div class="grow"><div class="title">' + esc(w.url) + '</div><div class="sub">' + pill + ' ' + sub + '</div>' +
        (revealed[w.id] ? '<div class="secret">Signing secret (shown once): <code>' + esc(revealed[w.id]) + '</code></div>' : '') + '</div>' +
        '<div class="actions">' + (w.status === 'disabled' ? '<button class="b" data-act="enable" data-hook="' + w.id + '">Re-enable</button>' : '') +
        '<button class="b" data-act="test" data-hook="' + w.id + '">Test</button>' +
        '<button class="b danger" data-act="delete-hook" data-hook="' + w.id + '">Delete</button></div></div>'
    }).join('') : '<p class="empty">No webhooks.</p>'
    const form = '<form class="add" data-grant="' + c.id + '"><div class="row2"><select name="chat_id" aria-label="Chat">' +
      c.chats.map(ch => '<option value="' + esc(ch.id) + '">' + esc(ch.name) + '</option>').join('') + '</select>' +
      '<input type="url" name="url" placeholder="https://… (http only for localhost / tailnet)" required aria-label="Webhook URL"></div>' +
      '<div class="row2"><label class="chk"><input type="checkbox" name="include_own"> Include my own messages</label><span style="flex:1"></span>' +
      '<button class="b primary" type="submit">Add webhook</button></div><div class="err" hidden></div></form>'
    return '<section class="card conn"><div class="conn-head"><div><h2>' + esc(c.client) + '</h2><div class="meta">' +
      '<span>Connected ' + esc(ago(c.created_at)) + '</span><span>Last active ' + esc(ago(c.last_active_at)) + '</span>' +
      (c.can_send ? '<span class="pill send">can send</span>' : '<span class="pill">read only</span>') + '</div></div>' +
      '<div class="actions">' + (c.can_send ? '<button class="b" data-act="stop-send" data-grant="' + c.id + '" data-name="' + esc(c.client) + '">Turn off sending</button>' : '') +
      '<button class="b danger" data-act="revoke" data-grant="' + c.id + '" data-name="' + esc(c.client) + '">Disconnect</button></div></div>' +
      '<div class="section"><h3>Chats · ' + c.chats.length + '</h3>' + chats + '</div>' +
      '<div class="section"><h3>Webhooks · ' + c.webhooks.length + '</h3>' + hooks + form + '</div></section>'
  }).join('')
}

document.addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]')
  if (!b) return
  const { act, grant, chat, hook, name } = b.dataset
  try {
    if (act === 'revoke') {
      if (!confirm('Disconnect ' + name + '? It loses access immediately, its webhooks are deleted, and messages no other agent can read are deleted.')) return
      await api('/admin/api/connections/' + grant + '/revoke'); toast('Disconnected')
    } else if (act === 'stop-send') {
      if (!confirm('Stop ' + name + ' from sending messages and polls? Turning it back on needs a new approval from the agent.')) return
      await api('/admin/api/connections/' + grant + '/stop-sending'); toast('Sending turned off')
    } else if (act === 'remove-chat') {
      if (!confirm('Remove ' + name + ' from this agent? Its webhooks for this chat are deleted, and the chat can only be added back by reconnecting the agent.')) return
      await api('/admin/api/connections/' + grant + '/remove-chat', { chat_id: chat }); toast('Removed ' + name)
    } else if (act === 'sync') {
      b.disabled = true
      await api('/admin/api/sync', { chat_id: chat }); toast('Fetching history. Keep WhatsApp open on your phone.')
      setTimeout(load, 8000)
    } else if (act === 'delete-hook') {
      if (!confirm('Delete this webhook?')) return
      await api('/admin/api/webhooks/' + hook + '/delete'); toast('Webhook deleted')
    } else if (act === 'enable') {
      await api('/admin/api/webhooks/' + hook + '/enable'); toast('Webhook re-enabled')
    } else if (act === 'test') {
      b.disabled = true
      const r = await api('/admin/api/webhooks/' + hook + '/test'); toast('Ping ' + r.ping)
    }
    await load()
  } catch (err) { toast(err.message); b.disabled = false }
})

document.addEventListener('submit', async e => {
  const f = e.target.closest('form.add')
  if (!f) return
  e.preventDefault()
  const err = f.querySelector('.err'); err.hidden = true
  const btn = f.querySelector('button[type=submit]'); btn.disabled = true
  try {
    const r = await api('/admin/api/connections/' + f.dataset.grant + '/webhooks', {
      chat_id: f.chat_id.value, url: f.url.value, include_own: f.include_own.checked,
    })
    revealed[r.id] = r.secret
    toast(r.ping === 'delivered' ? 'Webhook added; test ping delivered' : 'Webhook added; test ping ' + r.ping)
    await load()
  } catch (x) { err.textContent = x.message; err.hidden = false; btn.disabled = false }
})

load()
setInterval(() => { if (!document.hidden && !document.querySelector('form.add input:focus')) load() }, 15000)
</script></body></html>`
