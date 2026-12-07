import { beforeAll, describe, expect, test } from 'bun:test'
import { PUBLIC_URL } from '../src/config'
import { call, connectAgent, dmJid, env, FakeWhatsApp, groupJid, messageCount, textMsg, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
beforeAll(async () => {
  wa = (await env()).wa
})

describe('MCP tools respect the grant', () => {
  test('list_chats, get_messages and search only see granted chats', async () => {
    const mine = dmJid(), group = groupJid(), secret = dmJid()
    wa.live(textMsg(mine, 'invoice for march attached', now()))
    wa.live(textMsg(group, 'march meetup?', now(), { participant: dmJid(), pushName: 'Ravi' }))
    wa.live(textMsg(secret, 'march salary details', now()))
    const conn = await connectAgent([mine, group])
    await waitFor(() => messageCount(mine) && messageCount(group))

    const { tools } = await conn.mcp.listTools()
    expect(tools.map(t => t.name).sort()).toEqual(['get_media', 'get_messages', 'list_chats', 'list_subscriptions', 'search_messages', 'subscribe_chat', 'unsubscribe'])

    const chats = (await call(conn, 'list_chats')).data
    expect(chats.map((c: any) => c.chat_id).sort()).toEqual([mine, group].sort())

    const hits = (await call(conn, 'search_messages', { query: 'MARCH' })).data
    expect(hits.map((m: any) => m.text).sort()).toEqual(['invoice for march attached', 'march meetup?'])
    expect(hits.find((m: any) => m.chat_id === group).sender).toBe('Ravi')

    for (const [tool, args] of [
      ['get_messages', { chat_id: secret }],
      ['search_messages', { query: 'march', chat_id: secret }],
    ] as const) {
      const r = await call(conn, tool, args)
      expect(r.isError).toBe(true)
      expect(r.data).toContain('Unknown chat_id')
    }
    expect(wa.historyRequests.some(r => r.key.remoteJid === secret)).toBe(false)
    await conn.close()
  })

  test('search treats % and _ literally', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, '100% sure', now()))
    wa.live(textMsg(chat, '100 sure', now() + 1))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 2)
    const hits = (await call(conn, 'search_messages', { query: '100%' })).data
    expect(hits.map((m: any) => m.text)).toEqual(['100% sure'])
    await conn.close()
  })

  test('send_message only exists with send permission, stores the sent message, and is rate limited', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'hi', now()))
    const readOnly = await connectAgent([chat])
    expect((await readOnly.mcp.listTools()).tools.some(t => t.name === 'send_message')).toBe(false)

    const sender = await connectAgent([chat], { canSend: true })
    ;(await import('../src/whatsapp')).resetSendLimit()
    const sentBefore = wa.sent.length
    await waitFor(() => messageCount(chat) >= 1)
    const results = []
    for (let i = 0; i < 6; i++) results.push(await call(sender, 'send_message', { chat_id: chat, text: `msg ${i}` }))
    expect(results.slice(0, 5).every(r => r.data.sent === true)).toBe(true)
    expect(results[5]!.isError).toBe(true)
    expect(results[5]!.data).toContain('Send limit reached')
    expect(wa.sent.length - sentBefore).toBe(5)
    expect(messageCount(chat)).toBe(6)
    const other = dmJid()
    wa.live(textMsg(other, 'x', now()))
    expect((await call(sender, 'send_message', { chat_id: other, text: 'nope' })).data).toContain('Unknown chat_id')
    await readOnly.close()
    await sender.close()
  })

  test('the consent page lists every chat with an in-memory preview, while storing none of them', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'preview me', now()))
    const reg = await fetch(`${PUBLIC_URL}/register`, {
      method: 'POST',
      body: JSON.stringify({ client_name: 'picker', redirect_uris: ['https://client.test/cb'] }),
      headers: { 'content-type': 'application/json' },
    })
    const { client_id } = await reg.json()
    const q = new URLSearchParams({ client_id, redirect_uri: 'https://client.test/cb', state: 's', code_challenge: 'c', code_challenge_method: 'S256', response_type: 'code' })
    const page = await fetch(`${PUBLIC_URL}/authorize?${q}`)
    const cookie = page.headers.get('set-cookie')!.split(';')[0]!
    expect((await fetch(`${PUBLIC_URL}/authorize/chats`)).status).toBe(401)
    const list = await (await fetch(`${PUBLIC_URL}/authorize/chats`, { headers: { cookie } })).json()
    const row = list.find((c: any) => c.id === chat)
    expect(row).toMatchObject({ last_text: 'preview me', message_count: 0 })
    expect(messageCount(chat)).toBe(0)
    const status = await (await fetch(`${PUBLIC_URL}/authorize/status`, { headers: { cookie } })).json()
    expect(status.status).toBe('open')
    expect(status.stats.chats).toBeGreaterThan(0)
  })

  test('requests without a valid token get a 401 with discovery info', async () => {
    const res = await fetch(`${PUBLIC_URL}/mcp`, { method: 'POST', headers: { authorization: 'Bearer nope' } })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata')
    const meta = await (await fetch(`${PUBLIC_URL}/.well-known/oauth-authorization-server`)).json()
    expect(meta.revocation_endpoint).toBe(`${PUBLIC_URL}/revoke`)
  })
})
