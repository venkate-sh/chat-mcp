import { beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'
import { PUBLIC_URL } from '../src/config'
import { chatAnchor, db, isStoredChat, purgeUngrantedMessages, revokeGrant, sweep, upsertChat } from '../src/db'
import { chatPreview, ensureHistory, fetchOlder, getWaState, historyIdle } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, groupJid, messageCount, textMsg, totalMessages, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
beforeAll(async () => {
  wa = (await env()).wa
})

describe('only granted chats are stored', () => {
  test('a live message in an ungranted chat is not stored, but the chat is listed with a preview', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'secret dinner plans', now()))
    expect(messageCount(chat)).toBe(0)
    expect(db.query('SELECT text FROM messages WHERE text = ?').get('secret dinner plans')).toBeNull()
    expect(chatAnchor(chat)?.id).toBeTruthy()
    expect(chatPreview(chat)?.text).toBe('secret dinner plans')
  })

  test('initial history sync stores no message content before anything is granted', async () => {
    const a = dmJid(), g = groupJid()
    const before = totalMessages()
    const t = now() - 10_000
    wa.initialSync(
      [{ id: a, name: 'Alice' }, { id: g, name: 'Family' }],
      [textMsg(a, 'a1', t), textMsg(a, 'a2', t + 1), textMsg(g, 'g1', t + 2, { participant: dmJid() })],
    )
    expect(totalMessages()).toBe(before)
    expect(db.query<{ name: string }, [string]>('SELECT name FROM chats WHERE id = ?').get(g)?.name).toBe('Family')
  })

  test('granting a chat fetches its history from the phone: seeds the latest message, then pages back to 100', async () => {
    const chat = dmJid()
    const t0 = now() - 100_000
    // 180 messages on the phone; only the newest arrives live while the server is running.
    wa.addToPhone(chat, Array.from({ length: 179 }, (_, i) => textMsg(chat, `old ${i}`, t0 + i)))
    const newest = textMsg(chat, 'newest', t0 + 500)
    wa.live(newest)
    expect(messageCount(chat)).toBe(0)

    const reqsBefore = wa.historyRequests.length
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 100, { label: '100 messages' })
    await Bun.sleep(100)
    expect(messageCount(chat)).toBe(100)
    const reqs = wa.historyRequests.slice(reqsBefore).filter(r => r.key.remoteJid === chat)
    // First request is anchored on the real newest message (seeded from memory), and asks for at most 50.
    expect(reqs[0]!.key.id).toBe(newest.key.id!)
    expect(reqs.every(r => r.count <= 50)).toBe(true)
    expect(reqs.length).toBe(2)
    // Stored history is contiguous and ends with the newest message.
    const got = await call(conn, 'get_messages', { chat_id: chat, limit: 3 })
    expect(got.data.messages.map((m: any) => m.text)).toEqual(['old 177', 'old 178', 'newest'])
    await conn.close()
  })

  test('after a server restart (no message in memory) the chat is anchored on the remembered key', async () => {
    const chat = dmJid()
    const t0 = now() - 50_000
    wa.addToPhone(chat, Array.from({ length: 30 }, (_, i) => textMsg(chat, `h${i}`, t0 + i)))
    const last = wa.phone.get(chat)!.at(-1)!
    // Simulate: we only know the key of the newest message (persisted), not its content.
    db.run(
      `INSERT INTO chats (id, kind, last_message_at, anchor_id, anchor_jid, anchor_from_me, anchor_ts) VALUES (?, 'dm', ?, ?, ?, 0, ?)`,
      [chat, Number(last.messageTimestamp), last.key.id!, chat, Number(last.messageTimestamp)],
    )
    const reqsBefore = wa.historyRequests.length
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 29, { label: 'anchored history' })
    const first = wa.historyRequests.slice(reqsBefore).find(r => r.key.remoteJid === chat)!
    expect(first.key.id).toBe(last.key.id!)
    await conn.close()
  })

  test('live messages after granting are stored; other chats still are not', async () => {
    const granted = dmJid(), other = dmJid()
    wa.live(textMsg(granted, 'hello', now()))
    wa.live(textMsg(other, 'hidden', now()))
    const conn = await connectAgent([granted])
    await waitFor(() => messageCount(granted) >= 1)
    wa.live(textMsg(granted, 'after grant', now() + 1))
    wa.live(textMsg(other, 'still hidden', now() + 1))
    expect(messageCount(granted)).toBe(2)
    expect(messageCount(other)).toBe(0)
    await conn.close()
  })

  test('edits and deletes apply to stored chats', async () => {
    const chat = dmJid()
    const m = textMsg(chat, 'typo', now())
    wa.live(m)
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    wa.live({
      key: { remoteJid: chat, id: 'edit1', fromMe: false },
      message: { protocolMessage: { type: 14, key: m.key, editedMessage: { conversation: 'fixed' } } },
      messageTimestamp: now() + 1,
    } as any)
    let got = await call(conn, 'get_messages', { chat_id: chat })
    expect(got.data.messages.at(-1)).toMatchObject({ text: 'fixed', edited: true })
    wa.live({
      key: { remoteJid: chat, id: 'del1', fromMe: false },
      message: { protocolMessage: { type: 0, key: m.key } },
      messageTimestamp: now() + 2,
    } as any)
    got = await call(conn, 'get_messages', { chat_id: chat })
    expect(got.data.messages.at(-1).text).toBe('[deleted]')
    await conn.close()
  })

  test('a message addressed by @lid lands in the granted phone-number chat', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'first', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    const lid = `${Math.floor(1e13 + Math.random() * 8e13)}@lid`
    wa.live(textMsg(lid, 'via lid', now() + 1, { remoteJidAlt: chat } as any))
    expect(messageCount(chat)).toBe(2)
    expect(messageCount(lid)).toBe(0)
    await conn.close()
  })
})

describe('disconnecting deletes what only that agent could see', () => {
  test('revoking through the OAuth revocation endpoint purges the chat', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'bye soon', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    const res = await fetch(`${PUBLIC_URL}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: conn.refresh, client_id: conn.clientId }),
    })
    expect(res.status).toBe(200)
    expect(messageCount(chat)).toBe(0)
    expect(isStoredChat(chat)).toBe(false)
    // The access token is dead too.
    const mcp = await fetch(`${PUBLIC_URL}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${conn.access}` } })
    expect(mcp.status).toBe(401)
    // New messages are no longer stored.
    wa.live(textMsg(chat, 'after revoke', now() + 1))
    expect(messageCount(chat)).toBe(0)
  })

  test('the revocation endpoint ignores a token presented by a different client', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'keep', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    await fetch(`${PUBLIC_URL}/revoke`, { method: 'POST', body: new URLSearchParams({ token: conn.refresh, client_id: 'someone-else' }) })
    expect(messageCount(chat)).toBe(1)
    await conn.close()
  })

  test('a chat shared with two agents survives one of them disconnecting', async () => {
    const shared = dmJid(), onlyA = dmJid()
    wa.live(textMsg(shared, 's', now()))
    wa.live(textMsg(onlyA, 'a', now()))
    const a = await connectAgent([shared, onlyA])
    const b = await connectAgent([shared])
    await waitFor(() => messageCount(shared) >= 1 && messageCount(onlyA) >= 1)
    expect(revokeGrant(a.grantId)).toBe(true)
    expect(messageCount(shared)).toBe(1)
    expect(messageCount(onlyA)).toBe(0)
    const listed = await call(b, 'list_chats')
    expect(listed.data.map((c: any) => c.chat_id)).toEqual([shared])
    await a.close()
    await b.close()
  })

  test('`bun run grants revoke` from another process purges too', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'cli', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    const out = await $`bun run src/grants.ts revoke ${conn.grantId}`.env({ ...process.env }).text()
    expect(out).toContain('Revoked')
    expect(messageCount(chat)).toBe(0)
    await conn.close()
  })

  test('an agent whose tokens all expired is disconnected by the sweep', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'expiring', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    db.run('UPDATE tokens SET expires_at = unixepoch() - 1 WHERE grant_id = ?', [conn.grantId])
    const { expired } = sweep()
    expect(expired).toContain(conn.grantId)
    expect(messageCount(chat)).toBe(0)
    await conn.close()
  })

  test('a consent that was never exchanged for tokens stops counting once the code expires', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'abandoned', now()))
    const { grantId } = await connectAgent([chat], { exchange: false })
    await waitFor(() => messageCount(chat) >= 1)
    db.run('UPDATE auth_codes SET expires_at = unixepoch() - 1 WHERE grant_id = ?', [grantId])
    expect(isStoredChat(chat)).toBe(false)
    sweep()
    expect(messageCount(chat)).toBe(0)
  })

  test('startup purge removes messages stored by older versions for ungranted chats', () => {
    const chat = dmJid()
    upsertChat(chat, 'dm', 'Legacy')
    db.run(`INSERT INTO messages (chat_id, id, from_me, ts, type, text) VALUES (?, 'legacy1', 0, 1, 'conversation', 'old data')`, [chat])
    expect(purgeUngrantedMessages()).toBeGreaterThanOrEqual(1)
    expect(messageCount(chat)).toBe(0)
    expect(db.query<{ secure_delete: number }, []>('PRAGMA secure_delete').get()!.secure_delete).toBe(1)
  })
})

describe('fetching history on demand', () => {
  test('get_messages pulls older pages from the phone as the agent scrolls back', async () => {
    const chat = dmJid()
    const t0 = now() - 200_000
    wa.addToPhone(chat, Array.from({ length: 250 }, (_, i) => textMsg(chat, `m${i}`, t0 + i)))
    wa.live(textMsg(chat, 'latest', t0 + 1000))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 100)
    await historyIdle()
    // Ask for 30 messages before the oldest we have: requires another page from the phone.
    const oldest = db.query<{ ts: number }, [string]>('SELECT MIN(ts) AS ts FROM messages WHERE chat_id = ?').get(chat)!.ts
    const got = await call(conn, 'get_messages', { chat_id: chat, limit: 30, before: new Date(oldest * 1000).toISOString() })
    expect(got.data.messages).toHaveLength(30)
    expect(got.data.messages.at(-1).text).toBe(`m${oldest - t0 - 1}`)
    await conn.close()
  })

  test('when the phone has nothing older, the tool says so and stops asking', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'only message', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    await historyIdle() // initial fetch finds nothing older
    const reqs = wa.historyRequests.length
    const got = await call(conn, 'get_messages', { chat_id: chat, limit: 50 })
    expect(got.data.messages).toHaveLength(1)
    expect(got.data.has_more).toBe(false)
    expect(got.data.next_before).toBeUndefined()
    expect(wa.historyRequests.length).toBe(reqs) // remembered as exhausted
    await conn.close()
  })

  test('an offline phone makes the tool return what is stored, without hanging', async () => {
    const chat = dmJid()
    wa.addToPhone(chat, [textMsg(chat, 'older', now() - 100)])
    wa.live(textMsg(chat, 'newer', now()))
    wa.phoneOnline = false
    try {
      const conn = await connectAgent([chat])
      await waitFor(() => messageCount(chat) >= 1)
      const started = Date.now()
      const got = await call(conn, 'get_messages', { chat_id: chat, limit: 10 })
      expect(Date.now() - started).toBeLessThan(5000)
      expect(got.data.messages.map((m: any) => m.text)).toEqual(['newer'])
      // Silence is not "no more history": once the phone is back, the next read fetches the older message.
      expect(got.data.has_more).toBe(true)
      wa.phoneOnline = true
      const again = await call(conn, 'get_messages', { chat_id: chat, limit: 10 })
      expect(again.data.messages.map((m: any) => m.text)).toEqual(['older', 'newer'])
      await conn.close()
    } finally {
      wa.phoneOnline = true
    }
  })

  test('concurrent fetches for one chat share a single phone request', async () => {
    const chat = dmJid()
    wa.addToPhone(chat, Array.from({ length: 200 }, (_, i) => textMsg(chat, `c${i}`, now() - 1000 + i)))
    wa.live(textMsg(chat, 'top', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 100)
    await historyIdle()
    const before = wa.historyRequests.filter(r => r.key.remoteJid === chat).length
    const [x, y, z] = await Promise.all([fetchOlder(chat, 20), fetchOlder(chat, 20), fetchOlder(chat, 20)])
    expect(x).toBe(20)
    expect([y, z]).toEqual([20, 20])
    expect(wa.historyRequests.filter(r => r.key.remoteJid === chat).length).toBe(before + 1)
    await conn.close()
  })

  test('requests are spaced out and never overlap', async () => {
    await historyIdle()
    const chats = [dmJid(), dmJid(), dmJid()]
    for (const c of chats) {
      wa.addToPhone(c, Array.from({ length: 5 }, (_, i) => textMsg(c, `p${i}`, now() - 100 + i)))
      wa.live(textMsg(c, 'top', now()))
    }
    const start = wa.historyRequests.length
    const conn = await connectAgent(chats)
    await historyIdle()
    await waitFor(() => chats.every(c => messageCount(c) >= 6))
    await historyIdle()
    const mine = wa.historyRequests.slice(start).filter(r => chats.includes(r.key.remoteJid!))
    expect(mine.length).toBeGreaterThanOrEqual(3)
    await conn.close()
  })

  test('history is never requested for a chat that is not granted', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'x', now()))
    await historyIdle()
    const reqs = wa.historyRequests.length
    expect(await fetchOlder(chat)).toBe(0)
    await ensureHistory(chat)
    expect(wa.historyRequests.length).toBe(reqs)
  })
})

describe('connection safety', () => {
  test('fatal disconnect codes stop reconnecting and are reported', async () => {
    const other = new FakeWhatsApp() // separate socket so the shared one can be restored after
    other.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } })
    await Bun.sleep(20)
    expect(getWaState().status).toBe('stopped')
    expect(getWaState().stopReason).toContain('440')
    // Restore the shared fake as the active socket.
    const { attachSocket } = await import('../src/whatsapp')
    attachSocket(wa as any)
    wa.ev.emit('connection.update', { connection: 'open' })
    expect(getWaState().status).toBe('open')
  })
})

describe('pairing', () => {
  test('unscanned QR codes put pairing to sleep until the connect page asks again', async () => {
    const { getWaState, attachSocket } = await import('../src/whatsapp')
    const wa = (await import('./helpers')).env
    const shared = (await wa()).wa
    const other = new FakeWhatsApp()
    ;(other as any).authState = { creds: {} } // never paired
    other.ev.emit('connection.update', { qr: 'qr-data' })
    await Bun.sleep(20)
    expect(getWaState().status).toBe('qr')
    other.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } })
    await Bun.sleep(20)
    expect(getWaState().status).toBe('unlinked')
    attachSocket(shared as any)
    shared.ev.emit('connection.update', { connection: 'open' })
    expect(getWaState().status).toBe('open')
  })
})
