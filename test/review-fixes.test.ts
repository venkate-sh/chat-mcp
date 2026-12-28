// Regression tests for the fixes from REVIEW.md (2026-12-08). Each one failed before its fix.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { PUBLIC_URL } from '../src/config'
import { addAlias, db, revokeGrant } from '../src/db'
import { checkUrl, webhooksIdle } from '../src/webhooks'
import { chatPreview, getWaState, historyIdle, lookupMessage, resetSendLimit } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, groupJid, imageMsg, messageCount, textMsg, uid, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
let hits: any[] = []
let slowMs = 0
let receiver: ReturnType<typeof Bun.serve>
let hookUrl = ''

beforeAll(async () => {
  wa = (await env()).wa
  receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json()
      if (slowMs) await Bun.sleep(slowMs)
      hits.push(body)
      return new Response('ok')
    },
  })
  hookUrl = `http://127.0.0.1:${receiver.port}/hook`
})
afterAll(() => receiver.stop(true))
beforeEach(() => {
  hits = []
  slowMs = 0
  resetSendLimit()
})

const revokeMsg = (chat: string, target: any, from: Partial<{ fromMe: boolean; participant: string }> = {}) =>
  ({ key: { remoteJid: chat, id: uid('P'), fromMe: !!from.fromMe, participant: from.participant }, message: { protocolMessage: { type: 0, key: target } }, messageTimestamp: now() }) as any
const editMsg = (chat: string, target: any, text: string, from: Partial<{ fromMe: boolean; participant: string }> = {}) =>
  ({ key: { remoteJid: chat, id: uid('P'), fromMe: !!from.fromMe, participant: from.participant }, message: { protocolMessage: { type: 14, key: target, editedMessage: { conversation: text } } }, messageTimestamp: now() }) as any

async function granted(chat = dmJid(), opts: { canSend?: boolean } = {}) {
  wa.live(textMsg(chat, 'seed', now() - 50, chat.endsWith('@g.us') ? { participant: dmJid() } : {}))
  const conn = await connectAgent([chat], opts)
  await waitFor(() => messageCount(chat) >= 1)
  await historyIdle()
  return { chat, conn }
}

describe('getMessage only returns what a retry may re-send (GHSA-mchp-4q3r-rw7m)', () => {
  test('a received message is never returned for a fromMe key, and lookups are scoped to the chat', async () => {
    const { chat, conn } = await granted(dmJid(), { canSend: true })
    const received = textMsg(chat, 'their words', now())
    wa.live(received)
    expect(lookupMessage({ id: received.key.id, remoteJid: chat, fromMe: true })).toBeUndefined() // retry path
    expect(lookupMessage({ id: received.key.id, remoteJid: chat, fromMe: false })?.conversation).toBe('their words')
    expect(lookupMessage({ id: received.key.id, remoteJid: dmJid(), fromMe: false })).toBeUndefined() // other chat
    const mine = await call(conn, 'send_message', { chat_id: chat, text: 'my words' }, )
    expect(mine.isError).toBe(false)
    expect(lookupMessage({ id: mine.data.id, remoteJid: chat, fromMe: true })).toBeTruthy()
    await conn.close()
  })
})

describe('deleted and edited messages', () => {
  test('a message deleted before its chat was granted is not stored on grant, and its preview disappears', async () => {
    const chat = dmJid()
    const secret = textMsg(chat, 'please forget this', now())
    wa.live(secret)
    expect(chatPreview(chat)?.text).toBe('please forget this')
    wa.live(revokeMsg(chat, secret.key))
    expect(chatPreview(chat)).toBeNull()
    const conn = await connectAgent([chat])
    await historyIdle()
    expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE text = 'please forget this'").get()).toEqual({ n: 0 })
    await conn.close()
  })

  test('a deleted message keeps no content: no text, no media download, no quoting', async () => {
    const { chat, conn } = await granted(dmJid(), { canSend: true })
    const img = imageMsg(chat, now())
    wa.live(img)
    wa.live(revokeMsg(chat, img.key))
    const row = db.query<any, [string]>('SELECT text, raw, media_mime, deleted FROM messages WHERE id = ?').get(img.key.id!)
    expect(row).toEqual({ text: null, raw: null, media_mime: null, deleted: 1 })
    expect((await call(conn, 'get_media', { chat_id: chat, message_id: img.key.id })).isError).toBe(true)
    expect((await call(conn, 'send_message', { chat_id: chat, text: 'x', reply_to: img.key.id })).data).toContain('reply_to')
    await conn.close()
  })

  test('only the author can edit; a group member cannot rewrite someone else\'s message', async () => {
    const chat = groupJid()
    const [alice, mallory] = [dmJid(), dmJid()]
    const { conn } = await granted(chat)
    const m = textMsg(chat, 'original', now(), { participant: alice })
    wa.live(m)
    wa.live(editMsg(chat, m.key, 'forged', { participant: mallory }))
    expect(db.query<any, [string]>('SELECT text, edited FROM messages WHERE id = ?').get(m.key.id!)).toEqual({ text: 'original', edited: 0 })
    wa.live(editMsg(chat, m.key, 'fixed typo', { participant: alice }))
    expect(db.query<any, [string]>('SELECT text FROM messages WHERE id = ?').get(m.key.id!)).toEqual({ text: 'fixed typo' })
    await conn.close()
  })

  test('in a DM only the author can delete', async () => {
    const { chat, conn } = await granted()
    const mine = textMsg(chat, 'mine', now(), { fromMe: true })
    wa.live(mine)
    wa.live(revokeMsg(chat, mine.key, { fromMe: false })) // the other person tries to delete my message
    expect(db.query<any, [string]>('SELECT deleted FROM messages WHERE id = ?').get(mine.key.id!)).toEqual({ deleted: 0 })
    await conn.close()
  })

  test('one delete is announced once, though Baileys reports it twice', async () => {
    const { chat, conn } = await granted()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: hookUrl })
    const m = textMsg(chat, 'oops', now())
    wa.live(m)
    wa.live(revokeMsg(chat, m.key))
    wa.ev.emit('messages.update', [{ key: m.key, update: { messageStubType: 1 } }]) // REVOKE stub
    await webhooksIdle()
    expect(hits.filter(h => h.event === 'delete')).toHaveLength(1)
    await conn.close()
  })
})

describe('webhooks', () => {
  test('events queued behind a slow delivery are dropped once the agent is revoked', async () => {
    const { chat, conn } = await granted()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: hookUrl })
    slowMs = 150
    for (let i = 0; i < 6; i++) wa.live(textMsg(chat, `q${i}`, now() + i))
    await Bun.sleep(50)
    revokeGrant(conn.grantId)
    await webhooksIdle()
    expect(hits.filter(h => h.event === 'message').length).toBeLessThanOrEqual(1) // at most the one already in flight
    await conn.close()
  })

  test('messages delivered as a backlog after a long disconnect still reach webhooks', async () => {
    const { chat, conn } = await granted()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: hookUrl })
    hits = []
    wa.ev.emit('messages.upsert', { messages: [textMsg(chat, 'sent while we were offline', now() - 600)], type: 'append' })
    await webhooksIdle()
    expect(hits.map(h => h.message?.text)).toContain('sent while we were offline')
    await conn.close()
  })

  test('tailnet addresses are checked as IPs, not by name pattern', () => {
    expect(() => checkUrl('http://100.64.evil.example/x')).toThrow()
    expect(() => checkUrl('http://100.100.1.2/x')).not.toThrow()
  })
})

describe('owner pages', () => {
  test('a page reached through another host name (DNS rebinding) is refused', async () => {
    const res = await fetch(`${PUBLIC_URL}/admin/api/state`, { headers: { host: 'evil.example:8796' } })
    expect(res.status).toBe(403)
  })

  test('admin POSTs need the exact JSON type and our own origin', async () => {
    const post = (headers: Record<string, string>) => fetch(`${PUBLIC_URL}/admin/api/sync`, { method: 'POST', headers, body: '{}' })
    expect((await post({ 'content-type': 'text/plain; application/json' })).status).toBe(403)
    expect((await post({ 'content-type': 'application/json', origin: `http://localhost:${new URL(PUBLIC_URL).port}` })).status).not.toBe(403)
    expect((await post({ 'content-type': 'application/json', origin: 'http://evil.example' })).status).toBe(403)
  })
})

describe('other fixes', () => {
  test('/revoke works without client_id (public clients), but not with someone else\'s', async () => {
    const { chat, conn } = await granted()
    await fetch(`${PUBLIC_URL}/revoke`, { method: 'POST', body: new URLSearchParams({ token: conn.refresh, client_id: 'other' }) })
    expect(messageCount(chat)).toBeGreaterThan(0)
    await fetch(`${PUBLIC_URL}/revoke`, { method: 'POST', body: new URLSearchParams({ token: conn.refresh }) })
    expect(messageCount(chat)).toBe(0)
    await conn.close()
  })

  test('a WhatsApp reach-out restriction blocks all sends until it ends', async () => {
    const { chat, conn } = await granted(dmJid(), { canSend: true })
    wa.ev.emit('connection.update', { reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date(Date.now() + 3600_000) } })
    const r = await call(conn, 'send_message', { chat_id: chat, text: 'hello' })
    expect(r.data).toContain('restricted')
    expect((await (await fetch(`${PUBLIC_URL}/health`)).json()).sends_blocked_until).toBeTruthy()
    wa.ev.emit('connection.update', { reachoutTimeLock: { isActive: false } })
    expect((await call(conn, 'send_message', { chat_id: chat, text: 'hello' })).isError).toBe(false)
    await conn.close()
  })

  test('ban-type close codes stop reconnecting', async () => {
    for (const code of [402, 406]) {
      const other = new FakeWhatsApp()
      other.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } })
      await Bun.sleep(10)
      expect(getWaState().status).toBe('stopped')
      expect(getWaState().stopReason).toContain(String(code))
    }
    const { attachSocket } = await import('../src/whatsapp')
    attachSocket(wa as any)
    wa.ev.emit('connection.update', { connection: 'open' })
  })

  test('a business seen only in a group does not become a DM chat; group names are not saved as contacts', async () => {
    const chat = groupJid()
    const biz = dmJid()
    wa.live({ key: { remoteJid: chat, id: uid('B'), fromMe: false, participant: biz }, message: { conversation: 'offer' }, messageTimestamp: now(), verifiedBizName: 'Shop' } as any)
    expect(db.query('SELECT 1 FROM chats WHERE id = ?').get(biz)).toBeNull()
    wa.ev.emit('messaging-history.set', { chats: [], contacts: [{ id: chat, name: 'Old group name' }], messages: [], syncType: 0 })
    expect(db.query('SELECT 1 FROM contacts WHERE id = ?').get(chat)).toBeNull()
  })

  test('merging a person\'s two ids keeps their newer vote', () => {
    const chat = groupJid()
    const lid = `${Math.floor(1e13 + Math.random() * 8e13)}@lid`
    const pn = dmJid()
    db.run("INSERT INTO poll_votes (chat_id, poll_id, voter_id, options, ts) VALUES (?, 'P1', ?, '[\"A\"]', 1000)", [chat, pn])
    db.run("INSERT INTO poll_votes (chat_id, poll_id, voter_id, options, ts) VALUES (?, 'P1', ?, '[\"B\"]', 2000)", [chat, lid])
    addAlias(lid, pn)
    expect(db.query('SELECT voter_id, options FROM poll_votes WHERE chat_id = ?').all(chat)).toEqual([{ voter_id: pn, options: '["B"]' }])
  })
})

describe('identity links cannot be hijacked (cf. Baileys GHSA-gr39-hf76-ppfv)', () => {
  const newLid = () => `${Math.floor(1e13 + Math.random() * 8e13)}@lid`
  const emit = (lid: string, pn: string) => wa.ev.emit('lid-mapping.update', { lid, pn })
  const pnOf = (lid: string) => db.query<{ pn: string }, [string]>('SELECT pn FROM jid_aliases WHERE lid = ?').get(lid)?.pn ?? null

  test('a known lid keeps its number, and a number keeps its lid', () => {
    const [lid, pn] = [newLid(), dmJid()]
    emit(lid, pn)
    expect(pnOf(lid)).toBe(pn)
    emit(lid, dmJid())
    expect(pnOf(lid)).toBe(pn)
    const second = newLid()
    emit(second, pn)
    expect(pnOf(second)).toBeNull()
  })

  test('a forged link does not merge another chat into a granted one', async () => {
    const { chat, conn } = await granted()
    emit(newLid(), chat) // the real link
    const attacker = newLid()
    emit(attacker, chat)
    const before = messageCount(chat)
    wa.live(textMsg(attacker, 'pretending to be them', now()))
    expect(messageCount(chat)).toBe(before)
    await conn.close()
  })

  test('nobody can link themselves to our own number', () => {
    const forged = newLid()
    emit(forged, wa.user.id.replace(/:\d+@/, '@'))
    expect(pnOf(forged)).toBeNull()
  })
})

test('files created by the server are readable by their owner only', async () => {
  const { statSync } = await import('node:fs')
  const { DATA_DIR } = await import('../src/config')
  expect(statSync(`${DATA_DIR}/whatsapp.db`).mode & 0o077).toBe(0)
})
