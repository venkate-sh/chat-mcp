import { beforeAll, describe, expect, test } from 'bun:test'
import { historyIdle } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, messageCount, textMsg, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
beforeAll(async () => {
  wa = (await env()).wa
})

/** Walks a chat back to the start with next_before, collecting every message text, newest page first. */
async function readAll(conn: any, chat: string, limit: number) {
  const pages: string[][] = []
  let before: string | undefined
  for (let i = 0; i < 100; i++) {
    const { data, isError } = await call(conn, 'get_messages', { chat_id: chat, limit, ...(before ? { before } : {}) })
    expect(isError).toBe(false)
    pages.push(data.messages.map((m: any) => m.text))
    if (!data.has_more) return pages.reverse().flat()
    expect(data.next_before).toBeString()
    before = data.next_before
  }
  throw new Error('paging did not terminate')
}

describe('get_messages paging', () => {
  test('defaults to the latest messages, in chronological order', async () => {
    const chat = dmJid()
    const t = now() - 1000
    for (let i = 0; i < 5; i++) wa.live(textMsg(chat, `m${i}`, t + i))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 5)
    await historyIdle()
    const { data } = await call(conn, 'get_messages', { chat_id: chat, limit: 3 })
    expect(data.messages.map((m: any) => m.text)).toEqual(['m2', 'm3', 'm4'])
    expect(data.has_more).toBe(true)
    await conn.close()
  })

  test('messages sharing a second at a page boundary are neither skipped nor repeated', async () => {
    const chat = dmJid()
    const t = now() - 1000
    // 12 messages, all in the same second: any timestamp-based boundary would lose some.
    const burst = Array.from({ length: 12 }, (_, i) => textMsg(chat, `burst${i}`, t))
    for (const m of burst) wa.live(m)
    wa.live(textMsg(chat, 'after burst', t + 1))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 13)
    await historyIdle()
    const all = await readAll(conn, chat, 5)
    expect(all).toHaveLength(13)
    expect(new Set(all).size).toBe(13)
    expect(all.at(-1)).toBe('after burst')
    expect(all.slice(0, 12).sort()).toEqual(burst.map(m => m.message!.conversation!).sort())
    await conn.close()
  })

  test('paging back walks through history the phone sends, then reports has_more: false', async () => {
    const chat = dmJid()
    const t0 = now() - 100_000
    // 260 messages on the phone, with pairs sharing a second.
    wa.addToPhone(chat, Array.from({ length: 259 }, (_, i) => textMsg(chat, `p${i}`, t0 + Math.floor(i / 2))))
    wa.live(textMsg(chat, 'newest', t0 + 1000))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 100)
    await historyIdle()
    const all = await readAll(conn, chat, 40)
    expect(all).toHaveLength(260)
    expect(new Set(all).size).toBe(260)
    expect(all[0]).toBe('p0')
    expect(all.at(-1)).toBe('newest')
    await conn.close()
  })

  test('an ISO timestamp still works as `before`; bad values are rejected', async () => {
    const chat = dmJid()
    const t = now() - 1000
    for (let i = 0; i < 4; i++) wa.live(textMsg(chat, `x${i}`, t + i * 60))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 4)
    await historyIdle()
    const iso = new Date((t + 120) * 1000).toISOString()
    const { data } = await call(conn, 'get_messages', { chat_id: chat, before: iso })
    expect(data.messages.map((m: any) => m.text)).toEqual(['x0', 'x1'])
    for (const before of ['yesterday', 'c1.not-base64-json']) {
      const r = await call(conn, 'get_messages', { chat_id: chat, before })
      expect(r.isError).toBe(true)
      expect(r.data).toContain('`before` must be')
    }
    const r = await call(conn, 'get_messages', { chat_id: chat, after: 'soon' })
    expect(r.isError).toBe(true)
    await conn.close()
  })

  test('with `after`, has_more only counts messages inside the window', async () => {
    const chat = dmJid()
    const t = now() - 1000
    for (let i = 0; i < 6; i++) wa.live(textMsg(chat, `w${i}`, t + i * 60))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 6)
    await historyIdle()
    const after = new Date((t + 150) * 1000).toISOString() // w3, w4, w5 are inside
    const first = (await call(conn, 'get_messages', { chat_id: chat, after, limit: 2 })).data
    expect(first.messages.map((m: any) => m.text)).toEqual(['w4', 'w5'])
    expect(first.has_more).toBe(true)
    const second = (await call(conn, 'get_messages', { chat_id: chat, after, limit: 2, before: first.next_before })).data
    expect(second.messages.map((m: any) => m.text)).toEqual(['w3'])
    expect(second.has_more).toBe(false)
    await conn.close()
  })
})
