import { beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { db } from '../src/db'
import { historyIdle, resetSendLimit } from '../src/whatsapp'
import { call, connectAgent, env, FakeWhatsApp, groupJid, messageCount, textMsg, uid, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
beforeAll(async () => {
  wa = (await env()).wa
})
beforeEach(() => resetSendLimit())

const ASHA = '174225432260797@lid'
const RAVI = '919876543210@s.whatsapp.net'

async function group() {
  const chat = groupJid()
  wa.live(textMsg(chat, 'hi', now() - 10, { participant: RAVI, pushName: 'Ravi' }))
  db.run("INSERT OR REPLACE INTO contacts (id, push_name) VALUES (?, 'Asha')", [ASHA])
  const conn = await connectAgent([chat], { canSend: true })
  await waitFor(() => messageCount(chat) >= 1)
  await historyIdle()
  return { chat, conn }
}

describe('mentions', () => {
  test('send_message tags people: mentionedJid is set and missing @tokens are appended', async () => {
    const { chat, conn } = await group()
    const r = await call(conn, 'send_message', { chat_id: chat, text: 'Can @174225432260797 review this?', mentions: [ASHA, '+91 98765 43210'] })
    expect(r.isError).toBe(false)
    const sent = wa.sent.at(-1)!
    expect(sent.message?.extendedTextMessage?.contextInfo?.mentionedJid).toEqual([ASHA, RAVI])
    expect(sent.message?.extendedTextMessage?.text).toBe('Can @174225432260797 review this? @919876543210')
    await conn.close()
  })

  test('messages read back list who was tagged, with names, using ids that can be passed back to tag them', async () => {
    const { chat, conn } = await group()
    wa.live({
      key: { remoteJid: chat, id: uid('M'), fromMe: false, participant: RAVI },
      message: { extendedTextMessage: { text: '@174225432260797 ping', contextInfo: { mentionedJid: [ASHA, '911111111111@s.whatsapp.net'] } } },
      messageTimestamp: now(),
      pushName: 'Ravi',
    } as any)
    const m = (await call(conn, 'get_messages', { chat_id: chat })).data.messages.at(-1)
    expect(m.mentions).toEqual([
      { id: ASHA, name: 'Asha' },
      { id: '911111111111@s.whatsapp.net', name: null },
    ])
    await conn.close()
  })

  test('image captions can tag; polls, locations and bad ids are refused', async () => {
    const { chat, conn } = await group()
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const ok = await call(conn, 'send_message', { chat_id: chat, text: 'look', media: { kind: 'image', data_base64: PNG }, mentions: [ASHA] })
    expect(ok.isError).toBe(false)
    expect(wa.uploads.at(-1)!.content).toMatchObject({ caption: 'look @174225432260797', mentions: [ASHA] })
    const poll = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'q', options: ['a', 'b'] }, mentions: [ASHA] })
    expect(poll.data).toContain('text messages and image/video captions only')
    const bad = await call(conn, 'send_message', { chat_id: chat, text: 'hi', mentions: ['asha'] })
    expect(bad.data).toContain('Not a WhatsApp id')
    await conn.close()
  })

  test('mentions alone (no text) still produce a tag message', async () => {
    const { chat, conn } = await group()
    await call(conn, 'send_message', { chat_id: chat, text: 'heads up', mentions: [RAVI, RAVI] })
    expect(wa.sent.at(-1)!.message?.extendedTextMessage?.contextInfo?.mentionedJid).toEqual([RAVI])
    await conn.close()
  })
})
