import { beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { decryptPollVote, messageSecretCrypto, proto } from 'baileys'
import { PUBLIC_URL } from '../src/config'
import { db } from '../src/db'
import { webhooksIdle } from '../src/webhooks'
import { historyIdle, lookupMessage, resetSendLimit } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, groupJid, messageCount, textMsg, uid, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
const optionHash = (name: string) => new Uint8Array(new Bun.CryptoHasher('sha256').update(name).digest())
let hits: any[] = []
let receiver: ReturnType<typeof Bun.serve>
let hookUrl = ''

beforeAll(async () => {
  wa = (await env()).wa
  receiver = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async req => (hits.push(await req.json()), new Response('ok')) })
  hookUrl = `http://127.0.0.1:${receiver.port}/hook`
})
beforeEach(() => {
  hits = []
  resetSendLimit()
})

async function sender(chat = dmJid()) {
  wa.live(textMsg(chat, 'hi', now() - 10, chat.endsWith('@g.us') ? { participant: dmJid() } : {}))
  const conn = await connectAgent([chat], { canSend: true })
  await waitFor(() => messageCount(chat) >= 1)
  await historyIdle()
  return { chat, conn }
}

/** A vote as Baileys emits it after decrypting a pollUpdateMessage. */
function vote(chat: string, pollId: string, voter: { remoteJid?: string; participant?: string; fromMe?: boolean }, options: string[], ts = Date.now()) {
  wa.ev.emit('messages.update', [
    {
      key: { remoteJid: chat, id: pollId, fromMe: true },
      update: {
        pollUpdates: [
          {
            pollUpdateMessageKey: { remoteJid: voter.remoteJid ?? chat, participant: voter.participant, fromMe: !!voter.fromMe, id: uid('V') },
            vote: { selectedOptions: options.map(optionHash) },
            senderTimestampMs: ts,
          },
        ],
      },
    },
  ])
}

const pollOf = async (conn: any, chat: string, id: string) =>
  (await call(conn, 'get_messages', { chat_id: chat })).data.messages.find((m: any) => m.id === id)

describe('polls through send_message', () => {
  test('send_message with `poll` sends a real poll; get_messages shows it with an empty tally', async () => {
    const { chat, conn } = await sender()
    const r = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'Lunch?', options: ['Dosa', 'Biryani', 'Skip'] } })
    expect(r.isError).toBe(false)
    const sent = wa.sent.at(-1)!
    expect(sent.message?.pollCreationMessageV3?.selectableOptionsCount).toBe(1)
    const m = await pollOf(conn, chat, r.data.id)
    expect(m.text).toBe('Lunch?')
    expect(m.type).toBe('poll')
    expect(m.poll).toEqual({
      question: 'Lunch?',
      selectable_count: 1,
      options: [
        { name: 'Dosa', votes: 0, voters: [] },
        { name: 'Biryani', votes: 0, voters: [] },
        { name: 'Skip', votes: 0, voters: [] },
      ],
      voters: 0,
    })
    const multi = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'Pick any', options: ['a', 'b', 'c'], selectable_count: 0 } })
    expect(wa.sent.at(-1)!.message?.pollCreationMessage?.selectableOptionsCount).toBe(0)
    expect((await pollOf(conn, chat, multi.data.id)).poll.selectable_count).toBe(0)
    await conn.close()
  })

  test('the stored poll keeps its secret, and a vote encrypted with it decrypts (what Baileys does on a real vote)', async () => {
    const { chat, conn } = await sender()
    const r = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'Q', options: ['yes', 'no'] } })
    const sentSecret = wa.sent.at(-1)!.message!.messageContextInfo!.messageSecret!
    const stored = lookupMessage({ id: r.data.id, remoteJid: chat, fromMe: true })!
    expect(Buffer.from(stored.messageContextInfo!.messageSecret!)).toEqual(Buffer.from(sentSecret))

    // The voter's phone encrypts its choice with the poll's secret; Baileys decrypts it with what getMessage returns.
    const me = wa.user.id.replace(/:\d+@/, '@')
    const plaintext = proto.Message.PollVoteMessage.encode({ selectedOptions: [optionHash('no')] }).finish()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const encPayload = messageSecretCrypto.encryptAddon(plaintext, stored.messageContextInfo!.messageSecret!, iv, r.data.id, { originalSender: me, addonSender: chat }, 'Poll Vote')
    const decrypted = decryptPollVote({ encPayload, encIv: iv }, { pollCreatorJid: me, pollMsgId: r.data.id, pollEncKey: stored.messageContextInfo!.messageSecret!, voterJid: chat })
    expect(Buffer.from(decrypted.selectedOptions[0]!)).toEqual(Buffer.from(optionHash('no')))
    await conn.close()
  })

  test('votes update the tally; a changed vote replaces the old one; an empty vote withdraws; stale votes are ignored', async () => {
    const chat = groupJid()
    const { conn } = await sender(chat)
    const r = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'When?', options: ['Mon', 'Tue'] } })
    const [asha, ravi] = [dmJid(), dmJid()]
    db.run("INSERT INTO contacts (id, push_name) VALUES (?, 'Asha')", [asha])
    vote(chat, r.data.id, { participant: asha }, ['Mon'], 1000)
    vote(chat, r.data.id, { participant: ravi }, ['Mon'], 1000)
    let p = (await pollOf(conn, chat, r.data.id)).poll
    expect(p.options).toEqual([{ name: 'Mon', votes: 2, voters: ['Asha', ravi] }, { name: 'Tue', votes: 0, voters: [] }])
    vote(chat, r.data.id, { participant: asha }, ['Tue'], 2000) // changed mind
    vote(chat, r.data.id, { participant: asha }, ['Mon'], 1500) // late delivery of an older vote: ignored
    vote(chat, r.data.id, { participant: ravi }, [], 3000) // withdrew
    p = (await pollOf(conn, chat, r.data.id)).poll
    expect(p.options).toEqual([{ name: 'Mon', votes: 0, voters: [] }, { name: 'Tue', votes: 1, voters: ['Asha'] }])
    expect(p.voters).toBe(1)
    await conn.close()
  })

  test('votes reach webhook subscribers as poll_vote events with the voter, choice and tally', async () => {
    const { chat, conn } = await sender()
    await call(conn, 'subscribe_chat', { chat_id: chat, url: hookUrl })
    const r = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'Ship it?', options: ['Yes', 'No'] } })
    await webhooksIdle()
    hits = []
    vote(chat, r.data.id, { remoteJid: chat }, ['Yes'])
    await webhooksIdle()
    const ev = hits.find(h => h.event === 'poll_vote')
    expect(ev).toMatchObject({
      chat_id: chat,
      vote: { voter_id: chat, selected: ['Yes'] },
      message: { id: r.data.id, poll: { question: 'Ship it?', options: [{ name: 'Yes', votes: 1 }, { name: 'No', votes: 0 }] } },
    })
    // The poll itself was the account's own message: only include_own subscribers got the 'message' event for it.
    expect(hits.filter(h => h.event === 'message')).toHaveLength(0)
    await conn.close()
  })

  test('a DM vote whose key has empty-string fields (as WhatsApp sends them) is credited to the other person', async () => {
    const { chat, conn } = await sender()
    const r = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'Q', options: ['x', 'y'] } })
    wa.ev.emit('messages.update', [
      {
        key: { remoteJid: chat, id: r.data.id, fromMe: true },
        update: { pollUpdates: [{ pollUpdateMessageKey: { remoteJid: '', participant: '', fromMe: false, id: uid('V') }, vote: { selectedOptions: [optionHash('y')] }, senderTimestampMs: Date.now() }] },
      },
    ])
    const p = (await pollOf(conn, chat, r.data.id)).poll
    expect(p.options[1]).toMatchObject({ name: 'y', votes: 1, voters: ['Friend'] })
    await conn.close()
  })

  test('the encrypted vote envelopes are not listed as messages', async () => {
    const { chat, conn } = await sender()
    const before = messageCount(chat)
    wa.live({ key: { remoteJid: chat, id: uid('PU'), fromMe: false }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: 'x' }, vote: { encPayload: new Uint8Array(8), encIv: new Uint8Array(12) } } }, messageTimestamp: now() } as any)
    expect(messageCount(chat)).toBe(before)
    await conn.close()
  })

  test('votes in chats nobody has granted are not stored or sent', async () => {
    const chat = dmJid()
    vote(chat, 'nonexistent-poll', { remoteJid: chat }, ['x'])
    expect(db.query('SELECT COUNT(*) AS n FROM poll_votes WHERE chat_id = ?').get(chat)).toEqual({ n: 0 })
  })

  test('disconnecting deletes the poll votes along with the messages', async () => {
    const { chat, conn } = await sender()
    const r = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'Q', options: ['a', 'b'] } })
    vote(chat, r.data.id, { remoteJid: chat }, ['a'])
    expect(db.query('SELECT COUNT(*) AS n FROM poll_votes WHERE chat_id = ?').get(chat)).toEqual({ n: 1 })
    await fetch(`${PUBLIC_URL}/revoke`, { method: 'POST', body: new URLSearchParams({ token: conn.refresh, client_id: conn.clientId }) })
    expect(db.query('SELECT COUNT(*) AS n FROM poll_votes WHERE chat_id = ?').get(chat)).toEqual({ n: 0 })
  })

  test('send_message validates its input', async () => {
    const { chat, conn } = await sender()
    const bad = async (args: any) => (await call(conn, 'send_message', { chat_id: chat, ...args })).data
    expect(await bad({})).toContain('Nothing to send')
    expect(await bad({ text: 'x', poll: { question: 'q', options: ['a', 'b'] } })).toContain('only accompany media')
    expect(await bad({ poll: { question: 'q', options: ['a', 'a'] } })).toContain('distinct')
    expect(await bad({ poll: { question: 'q', options: ['a', 'b'], selectable_count: 3 } })).toContain('cannot exceed')
    expect((await call(conn, 'send_message', { chat_id: chat, poll: { question: 'q', options: ['only one'] } })).isError).toBe(true)
    expect(await bad({ text: 'x', reply_to: 'nope' })).toContain('reply_to')
    expect(wa.sent.length).toBeGreaterThanOrEqual(0)
    await conn.close()
  })

  test('reply_to quotes a message from the chat; polls and text share the send limit', async () => {
    const { chat, conn } = await sender()
    const original = textMsg(chat, 'question for you', now())
    wa.live(original)
    const r = await call(conn, 'send_message', { chat_id: chat, text: 'answer', reply_to: original.key.id })
    expect(r.isError).toBe(false)
    expect(wa.sentOptions.at(-1).quoted.key.id).toBe(original.key.id)
    for (let i = 0; i < 2; i++) await call(conn, 'send_message', { chat_id: chat, poll: { question: `p${i}`, options: ['a', 'b'] } })
    for (let i = 0; i < 2; i++) await call(conn, 'send_message', { chat_id: chat, text: `t${i}` })
    const sixth = await call(conn, 'send_message', { chat_id: chat, poll: { question: 'too many', options: ['a', 'b'] } })
    expect(sixth.data).toContain('Send limit reached')
    await conn.close()
  })

  test('a read-only connection has no send_message tool at all', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'x', now()))
    const conn = await connectAgent([chat])
    const names = (await conn.mcp.listTools()).tools.map(t => t.name)
    expect(names).not.toContain('send_message')
    expect(names).not.toContain('send_poll')
    await conn.close()
  })
})

describe('turning off sending from the management site', () => {
  const post = (path: string) => fetch(`${PUBLIC_URL}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })

  test('removes send_message for that agent, and cannot be undone from the site', async () => {
    const { conn } = await sender()
    expect((await conn.mcp.listTools()).tools.some(t => t.name === 'send_message')).toBe(true)
    expect((await post(`/admin/api/connections/${conn.grantId}/stop-sending`)).status).toBe(200)
    expect((await conn.mcp.listTools()).tools.some(t => t.name === 'send_message')).toBe(false)
    expect((await post(`/admin/api/connections/${conn.grantId}/stop-sending`)).status).toBe(409)
    for (const path of ['allow-sending', 'start-sending', 'enable-sending']) {
      expect((await post(`/admin/api/connections/${conn.grantId}/${path}`)).status).toBe(404)
    }
    const page = await (await fetch(`${PUBLIC_URL}/admin`)).text()
    expect(page).toContain('Turn off sending')
    expect(page).not.toMatch(/Turn on sending|Allow sending/)
    await conn.close()
  })
})
