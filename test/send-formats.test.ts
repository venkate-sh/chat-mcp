import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { webhooksIdle } from '../src/webhooks'
import { historyIdle, resetSendLimit } from '../src/whatsapp'
import { isPrivateAddress } from '../src/outgoing-media'
import { call, connectAgent, dmJid, env, FakeWhatsApp, messageCount, textMsg, uid, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
let hits: any[] = []
let receiver: ReturnType<typeof Bun.serve>
let hookUrl = ''

beforeAll(async () => {
  wa = (await env()).wa
  receiver = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async req => (hits.push(await req.json()), new Response('ok')) })
  hookUrl = `http://127.0.0.1:${receiver.port}/hook`
})
afterAll(() => receiver.stop(true))
beforeEach(() => {
  hits = []
  resetSendLimit()
})

async function sender() {
  const chat = dmJid()
  wa.live(textMsg(chat, 'hi', now() - 10))
  const conn = await connectAgent([chat], { canSend: true })
  await waitFor(() => messageCount(chat) >= 1)
  await historyIdle()
  return { chat, conn }
}
const lastSent = () => wa.sent.at(-1)!
const send = (conn: any, chat: string, args: any) => call(conn, 'send_message', { chat_id: chat, ...args })

describe('send_message formats', () => {
  test('image from base64 with a caption; the type is sniffed and it shows up as media', async () => {
    const { chat, conn } = await sender()
    const r = await send(conn, chat, { text: 'look', media: { kind: 'image', data_base64: PNG.toString('base64') } })
    expect(r.isError).toBe(false)
    const up = wa.uploads.at(-1)!
    expect(up.kind).toBe('image')
    expect(up.bytes).toEqual(PNG)
    expect(up.content).toMatchObject({ caption: 'look', mimetype: 'image/png' })
    const m = (await call(conn, 'get_messages', { chat_id: chat })).data.messages.find((x: any) => x.id === r.data.id)
    expect(m).toMatchObject({ type: 'image', text: 'look', media: { kind: 'image', mimetype: 'image/png', size_bytes: PNG.length } })
    await conn.close()
  })

  test('document keeps its file name; audio can be a voice note; video and sticker go through', async () => {
    const { chat, conn } = await sender()
    const pdf = Buffer.from('%PDF-1.4 fake')
    await send(conn, chat, { media: { kind: 'document', data_base64: pdf.toString('base64'), file_name: 'invoice.pdf' } })
    expect(wa.uploads.at(-1)!.content).toMatchObject({ mimetype: 'application/pdf', fileName: 'invoice.pdf' })
    await send(conn, chat, { media: { kind: 'audio', data_base64: Buffer.from('OggS fake').toString('base64'), voice_note: true } })
    expect(wa.uploads.at(-1)!.content).toMatchObject({ ptt: true, mimetype: 'audio/ogg; codecs=opus' })
    await send(conn, chat, { media: { kind: 'video', data_base64: Buffer.from('xxxxftypmp42').toString('base64') } })
    expect(wa.uploads.at(-1)!.content.mimetype).toBe('video/mp4')
    resetSendLimit()
    await send(conn, chat, { media: { kind: 'sticker', data_base64: PNG.toString('base64') } })
    expect(wa.uploads.at(-1)!.kind).toBe('sticker')
    const unknown = await send(conn, chat, { media: { kind: 'document', data_base64: Buffer.from('plain words').toString('base64') } })
    expect(unknown.data).toContain('mimetype')
    expect((await send(conn, chat, { media: { kind: 'image', data_base64: PNG.toString('base64') , voice_note: true } })).data).toContain('voice_note')
    await conn.close()
  })

  test('media URLs: https to public addresses only, never this machine, the LAN or the tailnet', async () => {
    const { chat, conn } = await sender()
    const before = wa.uploads.length
    for (const url of ['http://example.com/a.png', 'https://127.0.0.1/x.png', 'https://localhost/x.png', 'https://192.168.0.1/x', 'https://100.72.70.7/x', 'https://[::1]/x', 'https://user:pw@example.com/x']) {
      const r = await send(conn, chat, { media: { kind: 'image', url } })
      expect(r.isError).toBe(true)
    }
    expect((await send(conn, chat, { media: { kind: 'image' } })).data).toContain('exactly one')
    expect(wa.uploads.length).toBe(before)
    for (const ip of ['10.1.2.3', '172.20.0.1', '169.254.1.1', '100.100.100.100', '0.0.0.0', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:127.0.0.1']) expect(isPrivateAddress(ip)).toBe(true)
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) expect(isPrivateAddress(ip)).toBe(false)
    await conn.close()
  })

  test('location and contact cards', async () => {
    const { chat, conn } = await sender()
    await send(conn, chat, { location: { latitude: 13.0827, longitude: 80.2707, name: 'Chennai Central', address: 'Park Town' } })
    expect(lastSent().message?.locationMessage).toMatchObject({ degreesLatitude: 13.0827, degreesLongitude: 80.2707, name: 'Chennai Central' })
    const r = await send(conn, chat, { contact: { name: 'Asha K', phone: '+91 98765 43210', org: 'Xito' } })
    const card = lastSent().message?.contactMessage
    expect(card?.displayName).toBe('Asha K')
    expect(card?.vcard).toContain('TEL;type=CELL;type=VOICE;waid=919876543210:+919876543210')
    expect(card?.vcard).toContain('ORG:Xito;')
    const m = (await call(conn, 'get_messages', { chat_id: chat })).data.messages.find((x: any) => x.id === r.data.id)
    expect(m.text).toBe('Asha K')
    expect((await send(conn, chat, { location: { latitude: 200, longitude: 0 } })).isError).toBe(true)
    expect((await send(conn, chat, { contact: { name: 'x', phone: 'call me maybe' } })).isError).toBe(true)
    await conn.close()
  })

  test('event invitation; RSVPs become a tally and event_response webhooks', async () => {
    const { chat, conn } = await sender()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: hookUrl })
    const start = new Date(Date.now() + 86_400_000).toISOString()
    const r = await send(conn, chat, { event: { name: 'Team dinner', start, description: 'Bring friends', location: 'Adyar' } })
    expect(r.isError).toBe(false)
    expect(lastSent().message?.eventMessage?.name).toBe('Team dinner')
    expect(lastSent().message?.messageContextInfo?.messageSecret).toBeTruthy()
    await webhooksIdle()
    hits = []
    wa.ev.emit('messages.update', [
      {
        key: { remoteJid: chat, id: r.data.id, fromMe: true },
        update: { eventResponses: [{ eventResponseMessageKey: { remoteJid: chat, id: uid('R'), fromMe: false }, senderTimestampMs: Date.now(), response: { response: 1 } }] },
      },
    ])
    await webhooksIdle()
    const m = (await call(conn, 'get_messages', { chat_id: chat })).data.messages.find((x: any) => x.id === r.data.id)
    expect(m.event).toMatchObject({ name: 'Team dinner', description: 'Bring friends', location: 'Adyar', responses: { going: ['Friend'], maybe: [], not_going: [] } }) // the name they set in WhatsApp
    expect(m.event.start).toBe(new Date(Math.floor(Date.parse(start) / 1000) * 1000).toISOString())
    expect(hits.find(h => h.event === 'event_response')).toMatchObject({ vote: { voter_id: chat, selected: ['going'] }, message: { id: r.data.id } })
    expect((await send(conn, chat, { event: { name: 'x', start: 'tomorrow-ish' } })).data).toContain('ISO')
    expect((await send(conn, chat, { event: { name: 'x', start, end: start } })).data).toContain('after')
    await conn.close()
  })

  test('only one format per message, and text only as a media caption', async () => {
    const { chat, conn } = await sender()
    const two = await send(conn, chat, { location: { latitude: 1, longitude: 1 }, contact: { name: 'a', phone: '+123456789' } })
    expect(two.data).toContain('one format')
    expect((await send(conn, chat, { text: 'hi', location: { latitude: 1, longitude: 1 } })).data).toContain('caption')
    await conn.close()
  })
})
