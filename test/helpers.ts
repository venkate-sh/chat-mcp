import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { generateWAMessageContent, proto, type WAMessage } from 'baileys'
import { EventEmitter } from 'node:events'
import { DATA_DIR, PUBLIC_URL } from '../src/config'
import { db } from '../src/db'
import { sha256 } from '../src/util'
import { attachSocket } from '../src/whatsapp'

// Tests purge and sweep the database: never let them touch a real one (e.g. ./data when the preload didn't run).
if (!DATA_DIR.includes('chat-mcp-test-')) {
  throw new Error(`Refusing to run tests against DATA_DIR=${DATA_DIR}; run \`bun test\` from the repo root so test/setup.ts applies.`)
}

let seq = 0
export const uid = (p = 'id') => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`
export const dmJid = () => `91${Math.floor(1e9 + Math.random() * 8e9)}@s.whatsapp.net`
export const groupJid = () => `1203630${Math.floor(1e10 + Math.random() * 8e10)}@g.us`

export function textMsg(chat: string, text: string, ts: number, extra: Partial<WAMessage['key']> & { pushName?: string } = {}): WAMessage {
  const { pushName, ...key } = extra
  return {
    key: { remoteJid: chat, id: uid('M'), fromMe: false, ...key },
    message: { conversation: text },
    messageTimestamp: ts,
    pushName: pushName ?? 'Friend',
  } as WAMessage
}

export function imageMsg(chat: string, ts: number, size = 1234): WAMessage {
  // A protobuf instance, as Baileys delivers it (its toJSON writes bytes as base64: storage must cope).
  return proto.WebMessageInfo.fromObject({
    key: { remoteJid: chat, id: uid('IMG'), fromMe: false },
    message: {
      imageMessage: {
        url: 'https://mmg.whatsapp.net/fake',
        mimetype: 'image/jpeg',
        fileLength: size,
        caption: 'look at this',
        mediaKey: new Uint8Array(32).fill(7),
        directPath: '/v/fake',
      },
    },
    messageTimestamp: ts,
    pushName: 'Friend',
  }) as unknown as WAMessage
}

export function videoMsg(chat: string, ts: number): WAMessage {
  return proto.WebMessageInfo.fromObject({
    key: { remoteJid: chat, id: uid('VID'), fromMe: false },
    message: {
      videoMessage: { url: 'https://mmg.whatsapp.net/v', mimetype: 'video/mp4', fileLength: 50_000_000, seconds: 42, mediaKey: new Uint8Array(32).fill(7), directPath: '/v/x' },
    },
    messageTimestamp: ts,
  }) as unknown as WAMessage
}

/**
 * A stand-in for the WhatsApp socket plus the user's phone. The phone holds each chat's full history and,
 * like the real one, answers an on-demand history request with messages older than the anchor.
 */
export class FakeWhatsApp {
  ev = new EventEmitter()
  user = { id: '919999999999:5@s.whatsapp.net', name: 'Me' }
  phone = new Map<string, WAMessage[]>()
  historyRequests: { count: number; key: WAMessage['key']; tsMs: number }[] = []
  sent: WAMessage[] = []
  reuploads = 0
  /** When false the phone ignores history requests (offline phone). */
  phoneOnline = true

  constructor() {
    attachSocket(this as any)
    this.ev.emit('connection.update', { connection: 'open' })
  }

  /** Puts messages on the phone (as history the server can fetch later). */
  addToPhone(chat: string, msgs: WAMessage[]) {
    const list = this.phone.get(chat) ?? []
    list.push(...msgs)
    list.sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp))
    this.phone.set(chat, list)
  }

  /** A message arriving live. */
  live(msg: WAMessage) {
    this.addToPhone(msg.key.remoteJid!, [msg])
    this.ev.emit('messages.upsert', { messages: [msg], type: 'notify' })
  }

  /** The initial history sync right after pairing. */
  initialSync(chats: { id: string; name?: string }[], messages: WAMessage[], progress = 100) {
    for (const m of messages) this.addToPhone(m.key.remoteJid!, [m])
    this.ev.emit('messaging-history.set', {
      chats,
      contacts: [],
      messages,
      syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
      progress,
    })
  }

  async fetchMessageHistory(count: number, key: WAMessage['key'], tsMs: number) {
    this.historyRequests.push({ count, key, tsMs })
    if (!this.phoneOnline) return 'req'
    const all = this.phone.get(key.remoteJid!) ?? []
    // Like the real phone: everything before the anchor message in the chat's own order (falls back to time).
    const at = all.findIndex(m => m.key.id === key.id)
    const before = at >= 0 ? all.slice(0, at) : all.filter(m => Number(m.messageTimestamp) * 1000 < tsMs)
    const older = before.slice(-count)
    setTimeout(() => {
      this.ev.emit('messaging-history.set', {
        chats: [],
        contacts: [],
        messages: older,
        syncType: proto.HistorySync.HistorySyncType.ON_DEMAND,
      })
    }, 15)
    return 'req'
  }

  sentOptions: any[] = []
  uploads: { kind: string; bytes: Buffer; content: any }[] = []
  async sendMessage(chat: string, content: any, options: any = {}) {
    this.sentOptions.push(options)
    if (content.text !== undefined) {
      // Built by Baileys, as a real send is (extendedTextMessage, with contextInfo.mentionedJid for tags).
      const message = await generateWAMessageContent(content, {} as any)
      const m = { key: { remoteJid: chat, id: uid('M'), fromMe: true }, message, messageTimestamp: Math.floor(Date.now() / 1000) } as WAMessage
      this.sent.push(m)
      return m
    }
    const media = (['image', 'video', 'audio', 'document', 'sticker'] as const).find(k => content[k])
    let message: any
    if (media) {
      // Media would be uploaded to WhatsApp's CDN; record what would be sent instead.
      this.uploads.push({ kind: media, bytes: Buffer.from(content[media]), content })
      message = proto.Message.fromObject({
        [`${media}Message`]: {
          mimetype: content.mimetype,
          fileLength: content[media].length,
          caption: content.caption,
          fileName: content.fileName,
          ptt: content.ptt,
          mediaKey: new Uint8Array(32).fill(7),
          url: 'https://mmg.whatsapp.net/sent',
          directPath: '/v/sent',
        },
      })
    } else {
      // Built by Baileys itself, so polls, events, locations and contacts have the shape a real send produces.
      message = await generateWAMessageContent(content, {} as any)
    }
    const m = { key: { remoteJid: chat, id: uid('POLL'), fromMe: true }, message, messageTimestamp: Math.floor(Date.now() / 1000) } as WAMessage
    this.sent.push(m)
    return m
  }

  async updateMediaMessage(m: WAMessage) {
    this.reuploads++
    const copy = structuredClone(m) as any
    copy.message.imageMessage.directPath = '/v/reuploaded'
    return copy
  }

  async groupFetchAllParticipating() {
    return {}
  }
}

export async function waitFor<T>(fn: () => T | Promise<T>, { timeout = 5000, label = 'condition' } = {}): Promise<T> {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(20)
  }
}

export const messageCount = (chat: string) =>
  db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chat)!.n
export const totalMessages = () => db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM messages').get()!.n

// ---------- OAuth: connect an agent the way an MCP client would ----------

export type Connection = { grantId: string; access: string; refresh: string; clientId: string; mcp: Client; close(): Promise<void> }

export async function connectAgent(chats: string[], { canSend = false, exchange = true } = {}): Promise<Connection & { code: string }> {
  const redirect = 'https://client.test/callback'
  const reg = await fetch(`${PUBLIC_URL}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test agent', redirect_uris: [redirect] }),
  })
  const { client_id } = (await reg.json()) as { client_id: string }
  const verifier = uid('verifier-') + 'x'.repeat(40)
  const params = {
    client_id,
    redirect_uri: redirect,
    state: 'st',
    code_challenge: sha256(verifier),
    code_challenge_method: 'S256',
    response_type: 'code',
  }
  const page = await fetch(`${PUBLIC_URL}/authorize?${new URLSearchParams(params)}`)
  const cookie = page.headers.get('set-cookie')!.split(';')[0]!
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!
  const form = new URLSearchParams({ ...params, csrf, action: 'approve' })
  for (const c of chats) form.append('chat', c)
  if (canSend) form.set('can_send', 'on')
  const submit = await fetch(`${PUBLIC_URL}/authorize`, { method: 'POST', body: form, headers: { cookie }, redirect: 'manual' })
  const location = submit.headers.get('location')
  if (!location) throw new Error(`authorize failed: ${submit.status} ${await submit.text()}`)
  const code = new URL(location).searchParams.get('code')!
  const grantId = db.query<{ grant_id: string }, [string]>('SELECT grant_id FROM auth_codes WHERE code_hash = ?').get(sha256(code))!.grant_id
  if (!exchange) return { grantId, code, access: '', refresh: '', clientId: client_id, mcp: null as any, close: async () => {} }

  const tok = await fetch(`${PUBLIC_URL}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: redirect, code_verifier: verifier }),
  })
  const t = (await tok.json()) as { access_token: string; refresh_token: string }
  const mcp = new Client({ name: 'test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${t.access_token}` } },
  })
  await mcp.connect(transport)
  return { grantId, code, access: t.access_token, refresh: t.refresh_token, clientId: client_id, mcp, close: () => mcp.close() }
}

/** Calls a tool and parses its JSON text result. */
export async function call(c: Connection, name: string, args: Record<string, unknown> = {}) {
  const res = (await c.mcp.callTool({ name, arguments: args })) as { content: any[]; isError?: boolean }
  const text = res.content.find(x => x.type === 'text')?.text ?? ''
  let data: any = text
  try {
    data = JSON.parse(text)
  } catch {}
  return { data, isError: !!res.isError, content: res.content }
}

// One server and one fake WhatsApp for the whole run (test files share a process).
let shared: { wa: FakeWhatsApp } | null = null
export async function env() {
  if (!shared) {
    const { startServer } = await import('../src/server')
    startServer()
    shared = { wa: new FakeWhatsApp() }
  }
  return shared
}
