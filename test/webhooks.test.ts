import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { proto } from 'baileys'
import { PUBLIC_URL } from '../src/config'
import { db, revokeGrant, sweep } from '../src/db'
import { checkUrl, sign, webhooksIdle } from '../src/webhooks'
import { historyIdle } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, imageMsg, messageCount, textMsg, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)

// A webhook receiver that records requests and can be told to fail.
type Hit = { path: string; headers: Record<string, string>; raw: string; body: any }
let hits: Hit[] = []
let failNext = 0
let alwaysFail = false
let receiver: ReturnType<typeof Bun.serve>
let base = ''

beforeAll(async () => {
  wa = (await env()).wa
  receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const raw = await req.text()
      if (alwaysFail || failNext > 0) {
        failNext--
        return new Response('nope', { status: 500 })
      }
      hits.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), raw, body: JSON.parse(raw) })
      return new Response('ok')
    },
  })
  base = `http://127.0.0.1:${receiver.port}`
})
afterAll(() => receiver.stop(true))
beforeEach(() => {
  hits = []
  failNext = 0
  alwaysFail = false
})

const events = (path: string) => hits.filter(h => h.path === path && h.body.event !== 'ping')

async function grantedChat(extra: { canSend?: boolean } = {}) {
  const chat = dmJid()
  wa.live(textMsg(chat, 'seed', now() - 5))
  const conn = await connectAgent([chat], extra)
  await waitFor(() => messageCount(chat) >= 1)
  await historyIdle()
  return { chat, conn }
}

describe('webhook subscriptions', () => {
  test('a new message is POSTed with a valid signature, in the get_messages shape', async () => {
    const { chat, conn } = await grantedChat()
    const sub = (await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/a` })).data
    expect(sub.subscription_id).toStartWith('wh_')
    expect(sub.secret).toStartWith('whsec_')
    expect(sub.ping).toBe('delivered')
    expect(hits.find(h => h.body.event === 'ping')).toBeTruthy()

    const m = textMsg(chat, 'ping me when this arrives', now(), { pushName: 'Asha' })
    wa.live(m)
    await webhooksIdle()
    const [hit] = events('/a')
    expect(hit!.body).toMatchObject({
      event: 'message',
      subscription_id: sub.subscription_id,
      chat_id: chat,
      message: { id: m.key.id, chat_id: chat, text: 'ping me when this arrives', sender: 'Asha' },
    })
    const ts = hit!.headers['x-chat-mcp-timestamp']!
    expect(hit!.headers['x-chat-mcp-signature']).toBe(sign(sub.secret, ts, hit!.raw))
    expect(hit!.headers['x-chat-mcp-signature']).not.toBe(sign('whsec_wrong', ts, hit!.raw))
    expect(hit!.headers['x-chat-mcp-event']).toBe('message')
    await conn.close()
  })

  test('media messages carry the media description, edits and deletions are delivered too', async () => {
    const { chat, conn } = await grantedChat()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/b` })
    const img = imageMsg(chat, now())
    wa.live(img)
    wa.live({
      key: { remoteJid: chat, id: 'e1', fromMe: false },
      message: { protocolMessage: { type: 14, key: img.key, editedMessage: { imageMessage: { caption: 'new caption' } } } },
      messageTimestamp: now() + 1,
    } as any)
    wa.live({ key: { remoteJid: chat, id: 'd1', fromMe: false }, message: { protocolMessage: { type: 0, key: img.key } }, messageTimestamp: now() + 2 } as any)
    await webhooksIdle()
    const got = events('/b')
    expect(got.map(h => h.body.event)).toEqual(['message', 'edit', 'delete'])
    expect(got[0]!.body.message.media).toMatchObject({ kind: 'image', mimetype: 'image/jpeg' })
    expect(got[2]!.body.message.text).toBe('[deleted]')
    await conn.close()
  })

  test('history fetched from the phone does not trigger webhooks', async () => {
    const chat = dmJid()
    wa.addToPhone(chat, Array.from({ length: 30 }, (_, i) => textMsg(chat, `old${i}`, now() - 1000 + i)))
    wa.live(textMsg(chat, 'top', now()))
    const conn = await connectAgent([chat])
    await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/c` })
    await waitFor(() => messageCount(chat) >= 31)
    await historyIdle()
    wa.ev.emit('messaging-history.set', {
      chats: [], contacts: [], messages: [textMsg(chat, 'sync', now() - 5000)], syncType: proto.HistorySync.HistorySyncType.ON_DEMAND,
    })
    await webhooksIdle()
    expect(events('/c')).toHaveLength(0)
    await conn.close()
  })

  test("the owner's own messages are only sent with include_own", async () => {
    const { chat, conn } = await grantedChat()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/others` })
    await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/all`, include_own: true })
    wa.live(textMsg(chat, 'mine from phone', now(), { fromMe: true }))
    wa.live(textMsg(chat, 'theirs', now() + 1))
    await webhooksIdle()
    expect(events('/others').map(h => h.body.message.text)).toEqual(['theirs'])
    expect(events('/all').map(h => h.body.message.text)).toContain('mine from phone')
    expect(events('/all').map(h => h.body.message.text)).toContain('theirs')
    await conn.close()
  })

  test('a message we send is announced once, even when WhatsApp echoes it back', async () => {
    const { chat, conn } = await grantedChat()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/echo`, include_own: true })
    const own = textMsg(chat, 'sent from here', now(), { fromMe: true })
    wa.live(own)
    wa.live(own) // the echo
    wa.ev.emit('messages.upsert', { messages: [own], type: 'append' })
    await webhooksIdle()
    expect(events('/echo').map(h => h.body.message.text)).toEqual(['sent from here'])
    await conn.close()
  })

  test('deliveries to one subscription keep their order', async () => {
    const { chat, conn } = await grantedChat()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/order` })
    failNext = 1 // first message needs a retry; later ones must still arrive after it
    for (let i = 0; i < 5; i++) wa.live(textMsg(chat, `n${i}`, now() + i))
    await webhooksIdle()
    expect(events('/order').map(h => h.body.message.text)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4'])
    await conn.close()
  })

  test('failed deliveries are retried, then the subscription is disabled after repeated failures', async () => {
    const { chat, conn } = await grantedChat()
    const sub = (await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/flaky` })).data
    failNext = 2 // two failures, then success on the last retry
    wa.live(textMsg(chat, 'eventually', now()))
    await webhooksIdle()
    expect(events('/flaky').map(h => h.body.message.text)).toEqual(['eventually'])

    alwaysFail = true
    for (let i = 0; i < 3; i++) {
      wa.live(textMsg(chat, `lost${i}`, now() + i))
      await webhooksIdle()
    }
    const listed = (await call(conn, 'list_subscriptions')).data.find((w: any) => w.subscription_id === sub.subscription_id)
    expect(listed.status).toBe('disabled after repeated failures')
    expect(listed.last_error).toBe('HTTP 500')
    alwaysFail = false
    wa.live(textMsg(chat, 'not sent', now() + 10))
    await webhooksIdle()
    expect(events('/flaky').map(h => h.body.message.text)).toEqual(['eventually'])
    await conn.close()
  })

  test('only granted chats can be subscribed, and only by the grant that owns the subscription', async () => {
    const { chat, conn } = await grantedChat()
    const other = dmJid()
    wa.live(textMsg(other, 'x', now()))
    expect((await call(conn, 'subscribe_chat', { chat_id: other, url: `${base}/x` })).data).toContain('Unknown chat_id')
    const sub = (await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/mine` })).data
    const stranger = await grantedChat()
    expect((await call(stranger.conn, 'unsubscribe', { subscription_id: sub.subscription_id })).isError).toBe(true)
    expect((await call(stranger.conn, 'list_subscriptions')).data).toEqual([])
    expect((await call(conn, 'unsubscribe', { subscription_id: sub.subscription_id })).data.removed).toBe(sub.subscription_id)
    wa.live(textMsg(chat, 'after unsubscribe', now()))
    await webhooksIdle()
    expect(events('/mine')).toHaveLength(0)
    await conn.close()
    await stranger.conn.close()
  })

  test('disconnecting the agent deletes its subscriptions and stops deliveries', async () => {
    const { chat, conn } = await grantedChat()
    const sub = (await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/gone` })).data
    revokeGrant(conn.grantId)
    expect(db.query('SELECT 1 FROM webhooks WHERE id = ?').get(sub.subscription_id)).toBeNull()
    wa.live(textMsg(chat, 'after revoke', now()))
    await webhooksIdle()
    expect(events('/gone')).toHaveLength(0)
  })

  test('an expired agent loses its subscriptions in the sweep', async () => {
    const { chat, conn } = await grantedChat()
    const sub = (await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/exp` })).data
    db.run('UPDATE tokens SET expires_at = unixepoch() - 1 WHERE grant_id = ?', [conn.grantId])
    wa.live(textMsg(chat, 'while expired', now()))
    await webhooksIdle()
    expect(events('/exp')).toHaveLength(0) // not stored, not delivered
    sweep()
    expect(db.query('SELECT 1 FROM webhooks WHERE id = ?').get(sub.subscription_id)).toBeNull()
    await conn.close()
  })

  test('URL rules', async () => {
    for (const ok of ['https://example.com/hook', 'http://localhost:9000/x', 'http://127.0.0.1/x', 'http://100.101.1.2/x', 'http://box.tail1234.ts.net/x']) {
      expect(() => checkUrl(ok)).not.toThrow()
    }
    for (const bad of ['http://example.com/x', 'ftp://example.com', 'not a url', 'https://user:pw@example.com', 'http://100.200.1.1/x', 'file:///etc/passwd']) {
      expect(() => checkUrl(bad)).toThrow()
    }
    const { chat, conn } = await grantedChat()
    const r = await call(conn, 'subscribe_chat', { chat_id: chat, url: 'http://example.com/hook' })
    expect(r.isError).toBe(true)
    expect(r.data).toContain('https')
    await conn.close()
  })

  test('a subscription limit per connection', async () => {
    const { chat, conn } = await grantedChat()
    for (let i = 0; i < 20; i++) expect((await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/many${i}` })).isError).toBe(false)
    const r = await call(conn, 'subscribe_chat', { chat_id: chat, url: `${base}/one-too-many` })
    expect(r.isError).toBe(true)
    expect(r.data).toContain('At most 20')
    await conn.close()
  })

  test('the ping reports an unreachable endpoint', async () => {
    const { chat, conn } = await grantedChat()
    const sub = (await call(conn, 'subscribe_chat', { chat_id: chat, url: 'http://127.0.0.1:9/nothing-here' })).data
    expect(sub.ping).toStartWith('failed')
    expect(PUBLIC_URL).toBeTruthy()
    await conn.close()
  })
})
