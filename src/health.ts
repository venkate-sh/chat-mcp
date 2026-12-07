// Hourly health check (run by the chat-mcp-health systemd timer). Prints one JSON line with every check, and
// restarts the service once if it is down or not answering. Exit code 1 when something still needs attention.
import { $ } from 'bun'
import { PORT, PUBLIC_URL } from './config'

type Check = { name: string; ok: boolean; detail?: unknown }
const checks: Check[] = []
const add = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) })

async function get(url: string, init: RequestInit & { tailnet?: boolean } = {}) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
    return { status: res.status, body: await res.text() }
  } catch (err) {
    return { status: 0, body: (err as Error).message }
  }
}

const local = `http://127.0.0.1:${PORT}`
const serviceActive = async () => (await $`systemctl --user is-active chat-mcp`.nothrow().text()).trim() === 'active'
const localUp = async () => (await get(`${local}/health`)).status === 200

// 1. Service running and answering locally; restart once if not.
let restarted = false
if (!(await serviceActive()) || !(await localUp())) {
  await $`systemctl --user restart chat-mcp`.nothrow()
  restarted = true
  for (let i = 0; i < 15 && !(await localUp()); i++) await Bun.sleep(1000)
}
add('service_active', await serviceActive(), restarted ? 'restarted by health check' : undefined)

// 2. Server health: WhatsApp connection and the privacy invariant (nothing stored for ungranted chats).
const h = await get(`${local}/health`)
let health: Record<string, any> = {}
try {
  health = JSON.parse(h.body)
} catch {}
add('http_local', h.status === 200, h.status === 200 ? undefined : h.body.slice(0, 200))
add('whatsapp', health.ok === true, { status: health.whatsapp, ...(health.stop_reason ? { reason: health.stop_reason } : {}) })
add('only_granted_chats_stored', health.ungranted_messages_stored === 0, { ungranted: health.ungranted_messages_stored })

// 3. Reachable over the tailnet with a valid certificate (resolved to our own tailnet IP; MagicDNS may be off here).
const host = new URL(PUBLIC_URL).hostname
const ip = (await $`tailscale ip -4`.nothrow().text()).trim().split('\n')[0]
if (ip && PUBLIC_URL.startsWith('https://')) {
  const port = new URL(PUBLIC_URL).port || '443'
  const out = await $`curl -s -m 15 --resolve ${host}:${port}:${ip} -o /dev/null -w %{http_code} ${PUBLIC_URL}/.well-known/oauth-authorization-server`.nothrow().text()
  add('tailnet_https', out.trim() === '200', out.trim() === '200' ? undefined : `HTTP ${out.trim() || 'error'}`)
} else {
  add('tailnet_https', false, 'PUBLIC_URL is not an https tailnet address')
}
const serve = await $`tailscale serve status`.nothrow().text()
add('tailscale_serve', serve.includes(`127.0.0.1:${PORT}`), serve.includes(`127.0.0.1:${PORT}`) ? undefined : 'serve config for this port is missing')

// 4. Errors in the last hour of the log.
const log = `${process.env.HOME}/.local/state/chat-mcp/server.log`
const recent = (await $`journalctl --user -u chat-mcp --since "1 hour ago" -o cat`.nothrow().text()) // restarts etc.
// Only lines written since the previous run (the log has no timestamps); the byte offset is kept in a state file.
const cursorFile = `${process.env.HOME}/.local/state/chat-mcp/health.cursor`
const size = Bun.file(log).size
let from = Number((await Bun.file(cursorFile).text().catch(() => '0')).trim()) || 0
if (from > size) from = 0 // log was truncated or rotated
const tail = size > from ? (await Bun.file(log).slice(from, size).text()).split('\n') : []
await Bun.write(cursorFile, String(size))
const errors = tail.filter(l => /Failed to store|History request failed|Could not look up|Not reconnecting/.test(l))
add('log_errors', errors.length === 0, errors.length ? { count: errors.length, last: errors.at(-1)?.slice(0, 200) } : undefined)
add('restarts_last_hour', (recent.match(/Started chat-mcp/g)?.length ?? 0) <= 2, { starts: recent.match(/Started chat-mcp/g)?.length ?? 0 })

const failed = checks.filter(c => !c.ok)
const report = {
  time: new Date().toISOString(),
  ok: failed.length === 0,
  whatsapp: health.whatsapp,
  granted_chats: health.granted_chats,
  stored_messages: health.stored_messages,
  ...(failed.length ? { failed: failed.map(c => c.name) } : {}),
  checks,
}
console.log(JSON.stringify(report))

if (failed.length) {
  const summary = failed.map(c => `${c.name}${c.detail ? `: ${JSON.stringify(c.detail)}` : ''}`).join('; ')
  // Desktop notification when a session bus is available; the JSON line above is the record either way.
  await $`notify-send -u critical "chat-mcp health check failed" ${summary}`.nothrow().quiet()
  process.exit(1)
}
