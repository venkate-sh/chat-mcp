import { isIP } from 'node:net'
import { db, getMessage, isStoredChat, listGrantChats } from './db'
import { formatMessage } from './format'
import { randomToken } from './util'
import { liveChanges, type LiveChange } from './whatsapp'

// Agents subscribe a URL to a chat they can read; every new message, edit or deletion in that chat is POSTed
// to it as JSON, signed with a secret only the subscriber knows. Subscriptions live and die with the grant.

export const MAX_SUBSCRIPTIONS_PER_GRANT = 20
/** Events waiting for one subscription; beyond this new events are dropped (and counted) rather than piling up. */
const MAX_QUEUED = Number(process.env.WEBHOOK_MAX_QUEUED ?? 500)
/** Waits before each retry of a failed delivery. */
const RETRY_DELAYS_MS = (process.env.WEBHOOK_RETRY_DELAYS_MS ?? '2000,15000,60000').split(',').map(Number)
/** Consecutive failed deliveries (after retries) before a subscription is disabled. */
const MAX_FAILURES = Number(process.env.WEBHOOK_MAX_FAILURES ?? 20)
const TIMEOUT_MS = Number(process.env.WEBHOOK_TIMEOUT_MS ?? 10_000)

export type Subscription = {
  id: string
  grant_id: string
  chat_id: string
  url: string
  secret: string
  include_own: number
  created_at: number
  failures: number
  last_error: string | null
  last_delivered_at: number | null
  disabled_at: number | null
}

export class WebhookError extends Error {}

/**
 * https anywhere; plain http only to this machine or the tailnet (100.64.0.0/10, *.ts.net), where traffic
 * doesn't cross the internet unencrypted.
 */
export function checkUrl(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new WebhookError('Not a valid URL.')
  }
  if (u.username || u.password) throw new WebhookError('Put credentials in the URL path or query, not user:password@.')
  if (u.protocol === 'https:') return u
  if (u.protocol !== 'http:') throw new WebhookError('Webhook URLs must be https (or http to localhost / the tailnet).')
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  // Tailnet addresses are checked as IPs, never by name pattern: "100.64.evil.example" is a hostname, not an IP.
  const v4 = isIP(h) === 4 ? h.split('.').map(Number) : null
  const tailnetIp = !!v4 && v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127
  const local = ['localhost', '127.0.0.1', '::1'].includes(h) || h.endsWith('.ts.net') || tailnetIp
  if (!local) throw new WebhookError('Plain http is only allowed to localhost or tailnet addresses; use https.')
  return u
}

export function subscribe(grantId: string, chatId: string, url: string, includeOwn: boolean) {
  checkUrl(url)
  const count = (db.query('SELECT COUNT(*) AS n FROM webhooks WHERE grant_id = ?').get(grantId) as { n: number }).n
  if (count >= MAX_SUBSCRIPTIONS_PER_GRANT) throw new WebhookError(`At most ${MAX_SUBSCRIPTIONS_PER_GRANT} subscriptions per connection.`)
  const sub = { id: `wh_${randomToken(12)}`, secret: `whsec_${randomToken(24)}` }
  db.run(
    'INSERT INTO webhooks (id, grant_id, chat_id, url, secret, include_own, created_at) VALUES (?, ?, ?, ?, ?, ?, unixepoch())',
    [sub.id, grantId, chatId, url, sub.secret, includeOwn ? 1 : 0],
  )
  return sub
}

export function listSubscriptions(grantId: string): Subscription[] {
  return db.query<Subscription, [string]>('SELECT * FROM webhooks WHERE grant_id = ? ORDER BY created_at').all(grantId)
}

/** Only the grant that created a subscription can remove it. */
export function unsubscribe(grantId: string, id: string): boolean {
  return db.run('DELETE FROM webhooks WHERE id = ? AND grant_id = ?', [id, grantId]).changes > 0
}

// ---------- delivery ----------

/** Signature over `${timestamp}.${body}`, so a captured request can't be replayed later with a new timestamp. */
export function sign(secret: string, timestamp: string, body: string) {
  return 'sha256=' + new Bun.CryptoHasher('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

/** The subscription is still allowed to receive this chat: grant live, chat still in the grant, not disabled. */
function stillAllowed(sub: Subscription) {
  const row = db.query<Subscription, [string]>('SELECT * FROM webhooks WHERE id = ?').get(sub.id)
  if (!row || row.disabled_at) return false
  return isStoredChat(sub.chat_id) && listGrantChats(sub.grant_id).some(c => c.id === sub.chat_id)
}

async function post(sub: Subscription, event: string, payload: object) {
  const body = JSON.stringify({ event, subscription_id: sub.id, chat_id: sub.chat_id, ...payload })
  const timestamp = String(Math.floor(Date.now() / 1000))
  const res = await fetch(sub.url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      'content-type': 'application/json',
      'user-agent': 'chat-mcp-webhooks/1',
      'x-chat-mcp-event': event,
      'x-chat-mcp-subscription': sub.id,
      'x-chat-mcp-timestamp': timestamp,
      'x-chat-mcp-signature': sign(sub.secret, timestamp, body),
    },
    body,
  })
  await res.body?.cancel()
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
}

/** Delivers with retries. Records the outcome; disables the subscription after MAX_FAILURES failures in a row. */
export async function deliver(sub: Subscription, event: string, payload: object): Promise<boolean> {
  let lastError = ''
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await Bun.sleep(RETRY_DELAYS_MS[attempt - 1]!)
    // Checked before every attempt, the first included: an event queued behind a slow delivery must not go out
    // after the subscription was removed, disabled or its grant revoked.
    if (!stillAllowed(sub)) return false
    try {
      await post(sub, event, payload)
      db.run('UPDATE webhooks SET failures = 0, last_error = NULL, last_delivered_at = unixepoch() WHERE id = ?', [sub.id])
      return true
    } catch (err) {
      lastError = (err as Error).message
    }
  }
  db.run(
    `UPDATE webhooks SET failures = failures + 1, last_error = ?,
       disabled_at = CASE WHEN failures + 1 >= ? THEN unixepoch() ELSE disabled_at END
     WHERE id = ?`,
    [lastError.slice(0, 300), MAX_FAILURES, sub.id],
  )
  console.error(`Webhook ${sub.id} delivery failed: ${lastError}`)
  return false
}

/** Delivers one change to every subscription on its chat. Deliveries to one subscription keep their order. */
const chains = new Map<string, Promise<unknown>>()
const queued = new Map<string, number>()

function onChange(change: LiveChange) {
  const subs = db
    .query<Subscription, [string]>('SELECT * FROM webhooks WHERE chat_id = ? AND disabled_at IS NULL')
    .all(change.chatId)
  if (!subs.length) return
  const row = getMessage(change.chatId, change.messageId)
  const message = row ? formatMessage(row) : { id: change.messageId }
  for (const sub of subs) {
    if (change.fromMe && !sub.include_own) continue
    if (!stillAllowed(sub)) continue
    const waiting = queued.get(sub.id) ?? 0
    if (waiting >= MAX_QUEUED) {
      db.run('UPDATE webhooks SET last_error = ? WHERE id = ?', [`queue full: events dropped (receiver too slow or down)`, sub.id])
      continue
    }
    queued.set(sub.id, waiting + 1)
    const prev = chains.get(sub.id) ?? Promise.resolve()
    const payload = change.vote ? { message, vote: change.vote } : { message }
    const next = prev
      .then(() => deliver(sub, change.event, payload))
      .catch(() => {})
      .finally(() => queued.set(sub.id, (queued.get(sub.id) ?? 1) - 1))
    chains.set(sub.id, next)
    next.finally(() => {
      if (chains.get(sub.id) === next) {
        chains.delete(sub.id)
        queued.delete(sub.id)
      }
    })
  }
}

/** Sends a `ping` so the subscriber can check its endpoint and signature handling right away (no retries). */
export async function ping(sub: { id: string }): Promise<string> {
  const row = db.query<Subscription, [string]>('SELECT * FROM webhooks WHERE id = ?').get(sub.id)!
  try {
    await post(row, 'ping', {})
    return 'delivered'
  } catch (err) {
    return `failed: ${(err as Error).message}`
  }
}

/** Resolves once every queued delivery has finished (used by tests). */
export async function webhooksIdle() {
  while (chains.size) await Promise.all([...chains.values()])
}

let started = false
export function startWebhooks() {
  if (started) return
  started = true
  liveChanges.on('change', onChange)
}
