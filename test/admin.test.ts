import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { PUBLIC_URL } from '../src/config'
import { db, isStoredChat } from '../src/db'
import { historyIdle } from '../src/whatsapp'
import { call, connectAgent, dmJid, env, FakeWhatsApp, groupJid, messageCount, textMsg, waitFor } from './helpers'

let wa: FakeWhatsApp
const now = () => Math.floor(Date.now() / 1000)
let receiver: ReturnType<typeof Bun.serve>
let hookUrl = ''
beforeAll(async () => {
  wa = (await env()).wa
  receiver = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') })
  hookUrl = `http://127.0.0.1:${receiver.port}/hook`
})
afterAll(() => receiver.stop(true))
afterEach(() => {
  delete process.env.ADMIN_LOGINS
})

const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(`${PUBLIC_URL}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const state = async () => (await (await fetch(`${PUBLIC_URL}/admin/api/state`)).json()) as any

async function connected(n = 2) {
  const chats = Array.from({ length: n }, (_, i) => (i % 2 ? groupJid() : dmJid()))
  for (const c of chats) wa.live(textMsg(c, `hello ${c}`, now(), { participant: c.endsWith('@g.us') ? dmJid() : undefined }))
  const conn = await connectAgent(chats)
  await waitFor(() => chats.every(c => messageCount(c) >= 1))
  await historyIdle()
  return { conn, chats }
}

describe('management site', () => {
  test('the page and state list connections, their chats and webhooks', async () => {
    const { conn, chats } = await connected()
    await call(conn, 'subscribe_chat', { chat_id: chats[0], url: hookUrl })
    const page = await fetch(`${PUBLIC_URL}/admin`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Connections')
    const s = await state()
    expect(s.whatsapp.status).toBe('open')
    const mine = s.connections.find((c: any) => c.id === conn.grantId)
    expect(mine.client).toBe('Test agent')
    expect(mine.chats.map((c: any) => c.id).sort()).toEqual([...chats].sort())
    expect(mine.chats[0].stored).toBeGreaterThanOrEqual(1)
    expect(mine.webhooks).toHaveLength(1)
    expect(mine.webhooks[0]).toMatchObject({ chat_id: chats[0], url: hookUrl, status: 'active' })
    expect(JSON.stringify(s)).not.toContain('whsec_') // secrets are never listed
    await conn.close()
  })

  test('removing a chat takes it (and its webhooks and messages) away from that agent only', async () => {
    const { conn, chats } = await connected()
    const other = await connectAgent([chats[1]!])
    await call(conn, 'subscribe_chat', { chat_id: chats[0], url: hookUrl })
    await call(conn, 'subscribe_chat', { chat_id: chats[1], url: hookUrl })
    for (const c of chats) {
      expect((await post(`/admin/api/connections/${conn.grantId}/remove-chat`, { chat_id: c })).status).toBe(200)
    }
    // chats[0] was only this agent's: gone. chats[1] is still other's: messages stay.
    expect(messageCount(chats[0]!)).toBe(0)
    expect(messageCount(chats[1]!)).toBeGreaterThanOrEqual(1)
    expect(db.query('SELECT COUNT(*) AS n FROM webhooks WHERE grant_id = ?').get(conn.grantId)).toEqual({ n: 0 })
    // Removing the last chat disconnects the agent.
    expect((await state()).connections.some((c: any) => c.id === conn.grantId)).toBe(false)
    expect((await fetch(`${PUBLIC_URL}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${conn.access}` } })).status).toBe(401)
    expect((await post(`/admin/api/connections/${other.grantId}/remove-chat`, { chat_id: chats[0] })).status).toBe(404)
    await other.close()
  })

  test('the agent sees a removed chat disappear immediately', async () => {
    const { conn, chats } = await connected(3)
    await post(`/admin/api/connections/${conn.grantId}/remove-chat`, { chat_id: chats[2] })
    const listed = (await call(conn, 'list_chats')).data.map((c: any) => c.chat_id)
    expect(listed.sort()).toEqual([chats[0], chats[1]].sort())
    expect((await call(conn, 'get_messages', { chat_id: chats[2] })).isError).toBe(true)
    await conn.close()
  })

  test('there is no way to add a chat to a connection', async () => {
    const { conn } = await connected(1)
    const extra = dmJid()
    wa.live(textMsg(extra, 'x', now()))
    for (const path of [`/admin/api/connections/${conn.grantId}/add-chat`, `/admin/api/connections/${conn.grantId}/chats`]) {
      expect((await post(path, { chat_id: extra })).status).toBe(404)
    }
    // And webhooks can't be used to reach a chat outside the grant.
    const r = await post(`/admin/api/connections/${conn.grantId}/webhooks`, { chat_id: extra, url: hookUrl })
    expect(r.status).toBe(400)
    expect(isStoredChat(extra)).toBe(false)
    await conn.close()
  })

  test('webhooks can be added (secret shown once), tested, re-enabled and deleted', async () => {
    const { conn, chats } = await connected(1)
    const add = await post(`/admin/api/connections/${conn.grantId}/webhooks`, { chat_id: chats[0], url: hookUrl, include_own: true })
    const created = (await add.json()) as any
    expect(add.status).toBe(200)
    expect(created.secret).toStartWith('whsec_')
    expect(created.ping).toBe('delivered')
    expect((await call(conn, 'list_subscriptions')).data[0]).toMatchObject({ subscription_id: created.id, include_own: true })

    expect(await (await post(`/admin/api/webhooks/${created.id}/test`)).json()).toEqual({ ping: 'delivered' })
    db.run('UPDATE webhooks SET disabled_at = unixepoch(), failures = 20 WHERE id = ?', [created.id])
    expect((await post(`/admin/api/webhooks/${created.id}/enable`)).status).toBe(200)
    expect((await state()).connections.find((c: any) => c.id === conn.grantId).webhooks[0].status).toBe('active')
    expect((await post(`/admin/api/webhooks/${created.id}/delete`)).status).toBe(200)
    expect((await post(`/admin/api/webhooks/${created.id}/delete`)).status).toBe(404)
    const bad = await post(`/admin/api/connections/${conn.grantId}/webhooks`, { chat_id: chats[0], url: 'http://example.com' })
    expect(bad.status).toBe(400)
    await conn.close()
  })

  test('disconnect from the site', async () => {
    const { conn, chats } = await connected(1)
    expect((await post(`/admin/api/connections/${conn.grantId}/revoke`)).status).toBe(200)
    expect(messageCount(chats[0]!)).toBe(0)
    expect((await post(`/admin/api/connections/${conn.grantId}/revoke`)).status).toBe(404)
  })

  test('sync asks the phone for more history again, even after it ran out', async () => {
    const chat = dmJid()
    wa.live(textMsg(chat, 'top', now()))
    const conn = await connectAgent([chat])
    await waitFor(() => messageCount(chat) >= 1)
    await historyIdle() // phone had nothing older: chat marked exhausted
    wa.addToPhone(chat, Array.from({ length: 20 }, (_, i) => textMsg(chat, `late${i}`, now() - 500 + i)))
    const r = await post('/admin/api/sync', { chat_id: chat })
    expect(r.status).toBe(200)
    await waitFor(() => messageCount(chat) >= 21, { label: 'synced history' })
    expect((await post('/admin/api/sync', { chat_id: dmJid() })).status).toBe(404)
    await conn.close()
  })

  test('cross-site requests are refused', async () => {
    const { conn } = await connected(1)
    const form = await fetch(`${PUBLIC_URL}/admin/api/connections/${conn.grantId}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    })
    expect(form.status).toBe(403)
    const foreign = await post(`/admin/api/connections/${conn.grantId}/revoke`, {}, { origin: 'https://evil.example' })
    expect(foreign.status).toBe(403)
    expect((await state()).connections.some((c: any) => c.id === conn.grantId)).toBe(true)
    await conn.close()
  })
})

describe('owner-only pages', () => {
  test('with ADMIN_LOGINS set, only that Tailscale login can use /admin and the connect page', async () => {
    process.env.ADMIN_LOGINS = 'owner@example.com'
    const as = (login?: string) => (login ? { 'tailscale-user-login': login } : {})
    for (const path of ['/admin', '/admin/api/state', '/authorize?client_id=x', '/authorize/status', '/authorize/chats']) {
      expect((await fetch(`${PUBLIC_URL}${path}`)).status).toBe(403)
      expect((await fetch(`${PUBLIC_URL}${path}`, { headers: as('intruder@example.com') })).status).toBe(403)
    }
    expect((await fetch(`${PUBLIC_URL}/admin`, { headers: as('Owner@Example.com') })).status).toBe(200)
    expect((await post('/admin/api/sync', { chat_id: 'x' }, as('intruder@example.com'))).status).toBe(403)
    // A non-owner can't approve access through the connect page either.
    const submit = await fetch(`${PUBLIC_URL}/authorize`, { method: 'POST', body: new URLSearchParams({ action: 'approve' }), headers: as('intruder@example.com') })
    expect(submit.status).toBe(403)
    // Agents' own endpoints are unaffected.
    expect((await fetch(`${PUBLIC_URL}/health`)).status).toBe(200)
    expect((await fetch(`${PUBLIC_URL}/mcp`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${PUBLIC_URL}/.well-known/oauth-authorization-server`)).status).toBe(200)
  })
})
