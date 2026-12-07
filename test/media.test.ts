import { beforeAll, describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { Readable } from 'node:stream'
import { DATA_DIR, PUBLIC_URL } from '../src/config'
import { db, revokeGrant } from '../src/db'
import { deps } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, imageMsg, messageCount, textMsg, videoMsg, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
let downloads = 0
let failFirstWithExpired = false

beforeAll(async () => {
  wa = (await env()).wa
  // Stand-in for WhatsApp's CDN: returns bytes based on the message type, and can simulate an expired URL.
  deps.downloadMedia = async (msg, reupload) => {
    downloads++
    if (failFirstWithExpired) {
      failFirstWithExpired = false
      msg = await reupload(msg)
    }
    const content = msg.message!
    // What the real download needs: the media key as bytes, not a base64 string.
    const key = (content.imageMessage ?? content.videoMessage)?.mediaKey
    if (!(key instanceof Uint8Array) || key[0] !== 7) throw new Error('media key did not survive storage as bytes')
    if (content.videoMessage) return Readable.from((async function* () {
      for (let i = 0; i < 64; i++) yield Buffer.alloc(16 * 1024, i) // 1 MiB in chunks, like a real stream
    })())
    return Readable.from([PIXEL])
  }
})

async function grantedChatWith(...msgs: ((chat: string) => any)[]) {
  const chat = dmJid()
  const made = msgs.map(f => f(chat))
  for (const m of made) wa.live(m)
  const conn = await connectAgent([chat])
  await waitFor(() => messageCount(chat) >= made.length)
  return { chat, conn, msgs: made }
}

describe('media', () => {
  test('messages show what media they carry, without downloading it', async () => {
    const before = downloads
    const { chat, conn, msgs } = await grantedChatWith(c => imageMsg(c, now() - 2), c => videoMsg(c, now() - 1))
    const got = await call(conn, 'get_messages', { chat_id: chat })
    const [img, vid] = got.data.messages
    expect(img).toMatchObject({ id: msgs[0].key.id, type: 'image', text: 'look at this', media: { kind: 'image', mimetype: 'image/jpeg', size_bytes: 1234 } })
    expect(vid).toMatchObject({ type: 'video', media: { kind: 'video', mimetype: 'video/mp4', size_bytes: 50_000_000, duration_seconds: 42 } })
    expect(downloads).toBe(before)
    await conn.close()
  })

  test('get_media returns a download link that streams the file, and nothing is written to disk', async () => {
    const { chat, conn, msgs } = await grantedChatWith(c => videoMsg(c, now()))
    const filesBefore = readdirSync(DATA_DIR, { recursive: true }).sort()
    const got = await call(conn, 'get_media', { chat_id: chat, message_id: msgs[0].key.id })
    expect(got.isError).toBe(false)
    expect(got.data).toMatchObject({ kind: 'video', mimetype: 'video/mp4', duration_seconds: 42 })
    expect(got.data.download_url).toStartWith(`${PUBLIC_URL}/media/`)
    const res = await fetch(got.data.download_url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('video/mp4')
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${msgs[0].key.id}.mp4"`)
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.length).toBe(64 * 16 * 1024)
    expect(body[16 * 1024 * 63]).toBe(63)
    const filesAfter = readdirSync(DATA_DIR, { recursive: true }).sort()
    expect(filesAfter.filter(f => !String(f).startsWith('whatsapp.db'))).toEqual(filesBefore.filter(f => !String(f).startsWith('whatsapp.db')))
    // HEAD works without downloading.
    const d = downloads
    const head = await fetch(got.data.download_url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(downloads).toBe(d)
    await conn.close()
  })

  test('inline=true returns the image itself', async () => {
    const { chat, conn, msgs } = await grantedChatWith(c => imageMsg(c, now()))
    const got = await call(conn, 'get_media', { chat_id: chat, message_id: msgs[0].key.id, inline: true })
    const image = got.content.find((c: any) => c.type === 'image')
    expect(image.mimeType).toBe('image/jpeg')
    expect(Buffer.from(image.data, 'base64')).toEqual(PIXEL)
    await conn.close()
  })

  test('an expired CDN copy is re-uploaded from the phone and the new location saved', async () => {
    const { chat, conn, msgs } = await grantedChatWith(c => imageMsg(c, now()))
    failFirstWithExpired = true
    const r = wa.reuploads
    const got = await call(conn, 'get_media', { chat_id: chat, message_id: msgs[0].key.id, inline: true })
    expect(got.isError).toBe(false)
    expect(wa.reuploads).toBe(r + 1)
    const raw = db.query<{ raw: string }, [string, string]>('SELECT raw FROM messages WHERE chat_id = ? AND id = ?').get(chat, msgs[0].key.id)!.raw
    expect(raw).toContain('/v/reuploaded')
    await conn.close()
  })

  test('links are refused when tampered with, or after the agent disconnects', async () => {
    const { chat, conn, msgs } = await grantedChatWith(c => imageMsg(c, now()))
    const { data } = await call(conn, 'get_media', { chat_id: chat, message_id: msgs[0].key.id })
    const url: string = data.download_url
    const [body, mac] = url.split('/media/')[1]!.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), c: dmJid() })).toString('base64url')
    expect((await fetch(`${PUBLIC_URL}/media/${forged}.${mac}`)).status).toBe(403)
    expect((await fetch(`${PUBLIC_URL}/media/garbage`)).status).toBe(403)
    expect((await fetch(url)).status).toBe(200)
    revokeGrant(conn.grantId)
    expect((await fetch(url)).status).toBe(403)
  })

  test('expired links are refused', async () => {
    const { chat, conn, msgs } = await grantedChatWith(c => imageMsg(c, now()))
    const realNow = Date.now
    const { data } = await call(conn, 'get_media', { chat_id: chat, message_id: msgs[0].key.id })
    Date.now = () => realNow() + 16 * 60_000
    try {
      expect((await fetch(data.download_url)).status).toBe(403)
    } finally {
      Date.now = realNow
    }
    await conn.close()
  })

  test('get_media errors clearly for text messages, unknown ids and other chats', async () => {
    const { chat, conn, msgs } = await grantedChatWith(c => textMsg(c, 'just text', now()))
    expect((await call(conn, 'get_media', { chat_id: chat, message_id: msgs[0].key.id })).data).toContain('no media')
    expect((await call(conn, 'get_media', { chat_id: chat, message_id: 'nope' })).data).toContain('not found')
    const other = dmJid()
    wa.live(imageMsg(other, now()))
    const r = await call(conn, 'get_media', { chat_id: other, message_id: 'x' })
    expect(r.isError).toBe(true)
    expect(r.data).toContain('Unknown chat_id')
    await conn.close()
  })
})
