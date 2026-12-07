import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  toNumber,
  useMultiFileAuthState,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from 'baileys'
import { $ } from 'bun'
import type { Readable } from 'node:stream'
import QRCode from 'qrcode'
import { DATA_DIR } from './config'
import * as store from './db'
import { createLogger } from './logger'

const logger = createLogger(process.env.LOG_LEVEL ?? 'warn')
const AUTH_DIR = `${DATA_DIR}/auth`
// WhatsApp only accepts logins with the same client type used when pairing, so remember it.
const DESKTOP_MARKER = `${DATA_DIR}/paired-as-desktop`

let sock: WASocket | undefined

// ---------- connection state (drives the QR step of the consent flow) ----------

export type WaStatus = 'starting' | 'qr' | 'open' | 'reconnecting' | 'stopped'

const state = {
  status: 'starting' as WaStatus,
  qr: null as string | null,
  me: null as { id: string; name: string | null } | null,
  lastHistoryAt: 0,
  historyProgress: null as number | null,
  /** Why the server gave up reconnecting (status 'stopped'); needs a human before it tries again. */
  stopReason: null as string | null,
}

export function getWaState() {
  return {
    status: state.status,
    qr: state.status === 'qr' ? state.qr : null,
    me: state.me,
    stopReason: state.stopReason,
    // History arrives in chunks for a while after linking; treat it as ongoing until chunks stop.
    syncing: state.status === 'open' && Date.now() - state.lastHistoryAt < 20_000,
    progress: state.historyProgress,
  }
}

export function getSocket() {
  if (!sock?.user) throw new Error('WhatsApp is not connected')
  return sock
}

// ---------- normalisation ----------

function chatKind(jid: string): store.ChatKind {
  if (isJidGroup(jid)) return 'group'
  if (isJidNewsletter(jid)) return 'newsletter'
  if (isJidStatusBroadcast(jid)) return 'status'
  if (isJidBroadcast(jid)) return 'broadcast'
  return 'dm'
}

/** One ID per person: prefer the phone-number JID over the anonymous @lid when we know the mapping. */
function canonical(jid: string, alt?: string | null): string {
  const id = jidNormalizedUser(jid)
  if (!isLidUser(id)) return id
  if (alt && isPnUser(alt)) store.addAlias(id, jidNormalizedUser(alt))
  return store.pnForLid(id) ?? id
}

function learnAlias(a?: string | null, b?: string | null) {
  if (!a || !b) return
  const [x, y] = [jidNormalizedUser(a), jidNormalizedUser(b)]
  if (isLidUser(x) && isPnUser(y)) store.addAlias(x, y)
  else if (isLidUser(y) && isPnUser(x)) store.addAlias(y, x)
}

function textOf(content: proto.IMessage): string | null {
  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    content.documentMessage?.fileName ??
    content.documentWithCaptionMessage?.message?.documentMessage?.caption ??
    content.templateMessage?.hydratedTemplate?.hydratedContentText ??
    content.interactiveMessage?.body?.text ??
    content.buttonsMessage?.contentText ??
    content.listMessage?.description ??
    content.pollCreationMessage?.name ??
    content.pollCreationMessageV3?.name ??
    content.contactMessage?.displayName ??
    content.locationMessage?.name ??
    content.locationMessage?.address ??
    content.reactionMessage?.text ??
    null
  )
}

function quotedIdOf(content: proto.IMessage, type: string): string | null {
  if (type === 'reactionMessage') return content.reactionMessage?.key?.id ?? null
  const inner = (content as Record<string, any>)[type]
  return inner?.contextInfo?.stanzaId ?? null
}

// ---------- ingestion ----------

/** Message types that carry a downloadable file, and the kind reported to agents. */
const MEDIA_TYPES: Record<string, string> = {
  imageMessage: 'image',
  videoMessage: 'video',
  ptvMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
}

export function mediaKind(type: string | null | undefined): string | null {
  return type ? (MEDIA_TYPES[`${type}Message`] ?? null) : null
}

function mediaInfo(content: proto.IMessage, type: string): store.MediaInfo | null {
  if (!MEDIA_TYPES[type]) return null
  const m = (content as Record<string, any>)[type]
  if (!m) return null
  return {
    mime: m.mimetype ?? null,
    size: m.fileLength != null ? toNumber(m.fileLength) : null,
    seconds: m.seconds ?? null,
    name: m.fileName ?? null,
  }
}

/**
 * Newest message per chat, kept in memory only. It gives the consent page a preview for chats we don't
 * store, and seeds a chat with a real message (the phone needs one as a history anchor) once it is granted.
 */
const latest = new Map<string, { msg: WAMessage; ts: number; text: string | null; fromMe: boolean }>()

export function chatPreview(chatId: string): { text: string | null; fromMe: boolean } | null {
  const l = latest.get(chatId)
  return l ? { text: l.text, fromMe: l.fromMe } : null
}

/** Processes one message. Returns the chat id when its content was stored (the chat is granted), else null. */
function ingest(msg: WAMessage): string | null {
  const { key } = msg
  if (!key.remoteJid || !key.id) return null
  const content = normalizeMessageContent(msg.message)
  if (!content) return null // stubs: joins, missed calls, etc.

  learnAlias(key.remoteJid, key.remoteJidAlt)
  learnAlias(key.participant, key.participantAlt)
  const chatId = canonical(key.remoteJid, key.remoteJidAlt)
  const type = getContentType(content)
  if (!type || type === 'senderKeyDistributionMessage') return null

  if (type === 'protocolMessage') {
    // Edits and deletions only touch rows we already store; for other chats there is nothing to update.
    const p = content.protocolMessage!
    const target = p.key?.id
    if (!target) return null
    if (p.type === proto.Message.ProtocolMessage.Type.REVOKE) store.deleteMessage(chatId, target)
    if (p.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && p.editedMessage) {
      store.editMessage(chatId, target, textOf(normalizeMessageContent(p.editedMessage) ?? {}))
    }
    return null
  }

  const kind = chatKind(chatId)
  const shortType = type.replace(/Message$/, '')
  const ts = toNumber(msg.messageTimestamp) || Math.floor(Date.now() / 1000)
  const text = textOf(content)
  const senderId = key.fromMe
    ? null
    : key.participant
      ? canonical(key.participant, key.participantAlt)
      : kind === 'dm'
        ? chatId
        : null

  // Metadata is kept for every chat so the consent page can list them; content only for granted chats.
  store.touchChat(chatId, kind, ts, { id: key.id, remoteJid: key.remoteJid, fromMe: !!key.fromMe })
  const prev = latest.get(chatId)
  if (!prev || ts >= prev.ts) latest.set(chatId, { msg, ts, text, fromMe: !!key.fromMe })
  if (senderId && (msg.pushName || msg.verifiedBizName)) {
    store.upsertContact(senderId, null, msg.pushName, msg.verifiedBizName)
  }
  if (kind === 'dm' && !key.fromMe && store.BUSINESS_MESSAGE_TYPES.includes(shortType)) store.markBusiness(chatId)

  if (!store.isStoredChat(chatId)) return null
  store.saveMessage({
    chatId,
    id: key.id,
    senderId,
    senderName: key.fromMe ? null : (msg.pushName ?? null),
    fromMe: !!key.fromMe,
    ts,
    type: shortType,
    text,
    quotedId: quotedIdOf(content, type),
    raw: JSON.stringify(msg, BufferJSON.replacer),
    media: mediaInfo(content, type),
  })
  return chatId
}

function safely<T>(label: string, fn: () => T): T | undefined {
  try {
    return fn()
  } catch (err) {
    console.error(`Failed to store ${label}:`, err)
  }
}

/** Messages seen in history sync this session (most are not stored); shown as import progress. */
let historyMessagesSeen = 0
export const historySeen = () => historyMessagesSeen

export function storeHistory({ chats, contacts, messages, lidPnMappings, syncType }: BaileysEventMap['messaging-history.set']) {
  for (const { lid, pn } of lidPnMappings ?? []) safely('lid mapping', () => learnAlias(lid, pn))
  for (const c of contacts) {
    safely('contact', () => {
      learnAlias(c.lid, c.phoneNumber)
      store.upsertContact(canonical(c.id, c.phoneNumber), c.name, c.notify, c.verifiedName)
    })
  }
  for (const c of chats) {
    safely('chat', () => {
      if (!c.id) return
      const id = canonical(c.id, c.pnJid)
      store.upsertChat(id, chatKind(id), c.name)
    })
  }
  const stored = new Set<string>()
  for (const m of messages) {
    const chatId = safely('message', () => ingest(m))
    if (chatId) stored.add(chatId)
  }
  historyMessagesSeen += messages.length
  for (const chatId of stored) notifyHistory(chatId)
  // Requests go out one at a time, so an on-demand reply (even an empty one) answers the one in flight.
  if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) answerInFlight?.()
}

async function syncGroupNames(s: WASocket) {
  try {
    const groups = await s.groupFetchAllParticipating()
    for (const g of Object.values(groups)) store.upsertChat(g.id, 'group', g.subject)
  } catch (err) {
    logger.warn({ err }, 'could not fetch group names')
  }
}

// ---------- socket lifecycle ----------

/** Disconnects that a retry won't fix and that WhatsApp may read as abuse if we keep retrying. */
const FATAL_DISCONNECTS: Record<number, string> = {
  [DisconnectReason.forbidden]: 'WhatsApp refused the connection (403); the account may be restricted.',
  [DisconnectReason.connectionReplaced]: 'Another session for this device took over (440); is a second copy of this server running?',
  [DisconnectReason.multideviceMismatch]: 'Multi-device mismatch (411); unlink this device on your phone and pair again.',
}

const RECONNECT_BASE_MS = 3_000
const RECONNECT_MAX_MS = 10 * 60_000
let reconnectAttempts = 0

/** Exponential backoff with jitter: 3s, 6s, 12s, ... capped at 10 minutes. Reset once a connection opens. */
function nextReconnectDelay() {
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempts++)
  return delay / 2 + Math.random() * (delay / 2)
}

export async function startWhatsApp() {
  // Sessions linked before full-history support were paired as a browser tab and must keep logging in as one.
  const legacyBrowserPairing = (await Bun.file(`${AUTH_DIR}/creds.json`).exists()) && !(await Bun.file(DESKTOP_MARKER).exists())
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR)

  const s = makeWASocket({
    auth,
    logger,
    // Pair as a desktop app so the phone sends full history, like WhatsApp Desktop does.
    browser: Browsers.macOS('Desktop'),
    syncFullHistory: !legacyBrowserPairing,
    shouldSyncHistoryMessage: () => true,
    markOnlineOnConnect: false,
  })
  s.ev.on('creds.update', saveCreds)
  attachSocket(s, { legacyBrowserPairing })
}

/** Wires a socket's events into the store. Split from startWhatsApp so tests can attach a fake socket. */
export function attachSocket(s: WASocket, { legacyBrowserPairing = false } = {}) {
  sock = s

  s.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      state.status = 'qr'
      state.qr = qr
      console.log('Scan this QR in WhatsApp > Linked devices > Link a device (or open the MCP connect page):')
      console.log(await QRCode.toString(qr, { type: 'terminal', small: true }))
    }
    if (connection === 'open') {
      reconnectAttempts = 0
      state.status = 'open'
      state.qr = null
      state.me = s.user ? { id: jidNormalizedUser(s.user.id), name: s.user.name ?? s.user.notify ?? null } : null
      console.log(`WhatsApp connected as ${s.user?.id}`)
      if (legacyBrowserPairing) {
        console.log('This link was made in browser mode, so only recent history is synced. Unlink it on your phone to re-pair with full history.')
      } else if (!(await Bun.file(DESKTOP_MARKER).exists())) {
        await Bun.write(DESKTOP_MARKER, new Date().toISOString())
      }
      syncGroupNames(s)
      ensureHistoryAll(store.grantedChatIds())
    }
    if (connection === 'close') {
      const code = (lastDisconnect?.error as any)?.output?.statusCode
      state.me = null
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone: forget the session and offer a fresh QR. Stored messages are kept.
        console.log('WhatsApp session was unlinked. Starting a new pairing.')
        await $`rm -rf ${AUTH_DIR} ${DESKTOP_MARKER}`
        state.status = 'starting'
        setTimeout(startWhatsApp, 1000)
        return
      }
      const fatal = FATAL_DISCONNECTS[code]
      if (fatal) {
        // Retrying these just looks like a misbehaving client to WhatsApp. Wait for a restart.
        state.status = 'stopped'
        state.stopReason = fatal
        console.error(`WhatsApp connection closed (${code}): ${fatal} Not reconnecting; restart the server once this is resolved.`)
        return
      }
      // restartRequired is the normal handshake right after pairing: reconnect at once, it isn't a failure.
      const delay = code === DisconnectReason.restartRequired ? 0 : nextReconnectDelay()
      state.status = 'reconnecting'
      console.log(`WhatsApp connection closed (${code}), reconnecting in ${Math.round(delay / 1000)}s...`)
      setTimeout(startWhatsApp, delay)
    }
  })

  s.ev.on('messaging-history.set', data => {
    const type = proto.HistorySync.HistorySyncType[data.syncType ?? -1] ?? data.syncType
    console.log(`History (${type}): ${data.chats.length} chats, ${data.messages.length} messages, ${data.contacts.length} contacts`)
    state.lastHistoryAt = Date.now()
    if (typeof data.progress === 'number') state.historyProgress = data.progress
    storeHistory(data)
  })

  s.ev.on('lid-mapping.update', ({ lid, pn }) => safely('lid mapping', () => learnAlias(lid, pn)))

  s.ev.on('contacts.upsert', contacts => {
    for (const c of contacts) {
      safely('contact', () => {
        learnAlias(c.lid, c.phoneNumber)
        store.upsertContact(canonical(c.id, c.phoneNumber), c.name, c.notify, c.verifiedName)
      })
    }
  })
  s.ev.on('contacts.update', contacts => {
    for (const c of contacts) {
      safely('contact', () => {
        if (c.id) store.upsertContact(canonical(c.id, c.phoneNumber), c.name, c.notify, c.verifiedName)
      })
    }
  })

  s.ev.on('chats.upsert', chats => {
    for (const c of chats) {
      safely('chat', () => {
        if (!c.id) return
        const id = canonical(c.id, c.pnJid)
        store.upsertChat(id, chatKind(id), c.name)
      })
    }
  })

  s.ev.on('groups.upsert', groups => safely('groups', () => groups.forEach(g => store.upsertChat(g.id, 'group', g.subject))))
  s.ev.on('groups.update', groups =>
    safely('groups', () => groups.forEach(g => g.id && g.subject && store.upsertChat(g.id, 'group', g.subject))),
  )

  s.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages) safely('message', () => ingest(m))
  })

  s.ev.on('messages.update', updates => {
    for (const { key, update } of updates) {
      safely('message update', () => {
        if (!key.remoteJid || !key.id) return
        if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
          store.deleteMessage(canonical(key.remoteJid, key.remoteJidAlt), key.id)
        }
      })
    }
  })
}

// ---------- on-demand history ----------
//
// Messages are only kept for granted chats, so a newly granted chat starts (nearly) empty. We ask the phone
// for older messages, 50 at a time, anchored on the oldest message we have. Replies arrive asynchronously as
// an ON_DEMAND history sync. Requests go out one at a time and spaced apart, like a person scrolling up.

/** Messages to fetch for a chat as soon as it is granted. */
export const INITIAL_HISTORY = 100
const PAGE = 50 // WhatsApp's maximum per request
const REQUEST_GAP_MS = Number(process.env.HISTORY_REQUEST_GAP_MS ?? 2000)
const REPLY_WAIT_MS = Number(process.env.HISTORY_REPLY_WAIT_MS ?? 15_000)
const SETTLE_MS = Number(process.env.HISTORY_SETTLE_MS ?? 500) // replies can come in more than one chunk
const EXHAUSTED_FOR_MS = 30 * 60_000

const waiters = new Map<string, Set<() => void>>()
let answerInFlight: (() => void) | null = null
const inflight = new Map<string, Promise<number>>()
const exhaustedUntil = new Map<string, number>()
let queue: Promise<unknown> = Promise.resolve()
let lastRequestAt = 0

function notifyHistory(chatId: string) {
  for (const wake of waiters.get(chatId) ?? []) wake()
}

/** Resolves true when history for this chat arrives, false after `ms`. */
function waitForHistory(chatId: string, ms: number): { done: Promise<boolean>; cancel: () => void } {
  let wake!: () => void
  let timer: Timer
  const done = new Promise<boolean>(resolve => {
    wake = () => resolve(true)
    timer = setTimeout(() => resolve(false), ms)
  })
  const set = waiters.get(chatId) ?? new Set()
  set.add(wake)
  waiters.set(chatId, set)
  const cancel = () => {
    clearTimeout(timer)
    set.delete(wake)
    if (!set.size) waiters.delete(chatId)
  }
  done.finally(cancel)
  return { done, cancel }
}

/** Runs history requests one at a time, at least REQUEST_GAP_MS apart. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now()
    if (wait > 0) await Bun.sleep(wait)
    try {
      return await fn()
    } finally {
      lastRequestAt = Date.now()
    }
  })
  queue = run.catch(() => {})
  return run
}

/** Resolves once no history request is queued or in flight (used by tests). */
export async function historyIdle() {
  for (;;) {
    const q = queue
    await q
    if (q === queue && !historyJobs) return
    await Bun.sleep(5)
  }
}
let historyJobs = 0

/** False once the phone has had nothing older to give for this chat (rechecked after 30 minutes). */
export function mayHaveOlder(chatId: string): boolean {
  const kind = store.chatKindOf(chatId)
  return (kind === 'dm' || kind === 'group') && (exhaustedUntil.get(chatId) ?? 0) < Date.now()
}

/**
 * Asks the phone for up to `count` (max 50) messages older than what we have. Resolves with how many new
 * messages were stored. Concurrent calls for the same chat share one request.
 */
export function fetchOlder(chatId: string, count = PAGE): Promise<number> {
  const existing = inflight.get(chatId)
  if (existing) return existing
  const p = serial(() => requestPage(chatId, Math.max(1, Math.min(count, PAGE)))).finally(() => inflight.delete(chatId))
  inflight.set(chatId, p)
  return p
}

async function requestPage(chatId: string, count: number): Promise<number> {
  const s = sock
  if (!s?.user || state.status !== 'open' || !store.isStoredChat(chatId) || !mayHaveOlder(chatId)) return 0
  const before = store.messageCount(chatId)

  let anchor = store.oldestMessage(chatId)
  if (!anchor) {
    // Nothing stored yet. Seed with the newest message seen this session; failing that, anchor on its key.
    const seen = latest.get(chatId)
    if (seen && ingest(seen.msg)) anchor = store.oldestMessage(chatId)
    else anchor = store.chatAnchor(chatId)
  }
  if (!anchor) return 0 // never saw a message in this chat: nothing to anchor a request on

  const reply = waitForHistory(chatId, REPLY_WAIT_MS)
  answerInFlight = () => notifyHistory(chatId)
  try {
    await s.fetchMessageHistory(count, { remoteJid: anchor.remoteJid, id: anchor.id, fromMe: anchor.fromMe }, anchor.ts * 1000)
  } catch (err) {
    reply.cancel()
    answerInFlight = null
    console.error(`History request failed for ${chatId}:`, err)
    return store.messageCount(chatId) - before
  }
  if (await reply.done) await Bun.sleep(SETTLE_MS)
  answerInFlight = null
  const added = store.messageCount(chatId) - before
  if (added === 0) exhaustedUntil.set(chatId, Date.now() + EXHAUSTED_FOR_MS)
  return added
}

/** Fetches history until the chat has `target` messages or the phone runs out. */
export async function ensureHistory(chatId: string, target = INITIAL_HISTORY) {
  historyJobs++
  try {
    for (let i = 0; i < Math.ceil(target / PAGE) + 1; i++) {
      const have = store.messageCount(chatId)
      if (have >= target || !mayHaveOlder(chatId)) return
      if ((await fetchOlder(chatId, target - have)) <= 0) return
    }
  } finally {
    historyJobs--
  }
}

/** Fetches initial history for several chats, one after another. */
export async function ensureHistoryAll(chatIds: string[]) {
  historyJobs++
  try {
    await ensureEach(chatIds)
  } finally {
    historyJobs--
  }
}

async function ensureEach(chatIds: string[]) {
  for (const id of chatIds) {
    try {
      await ensureHistory(id)
    } catch (err) {
      console.error(`History fetch failed for ${id}:`, err)
    }
  }
}

// ---------- media (downloaded only when asked for, streamed, never written to disk) ----------

export class MediaError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export const deps = {
  /** Opens a decrypting stream of a message's media from WhatsApp's CDN. Replaced in tests. */
  downloadMedia: (msg: WAMessage, reuploadRequest: (m: WAMessage) => Promise<WAMessage>): Promise<Readable> =>
    downloadMediaMessage(msg, 'stream', {}, { logger, reuploadRequest }),
}

export type MediaMeta = { kind: string; mime: string; size: number | null; seconds: number | null; fileName: string }

function extFor(mime: string) {
  const sub = mime.split('/')[1]?.split(';')[0]?.trim() || 'bin'
  return { jpeg: 'jpg', quicktime: 'mov', 'x-matroska': 'mkv', mpeg: 'mp3' }[sub] ?? sub
}

/** Describes a stored message's media, or throws MediaError if there is none. */
export function mediaMeta(chatId: string, messageId: string): { meta: MediaMeta; msg: WAMessage } {
  const raw = store.rawMessage(chatId, messageId)
  if (!raw) throw new MediaError('Message not found', 404)
  const msg = JSON.parse(raw, BufferJSON.reviver) as WAMessage
  const content = normalizeMessageContent(msg.message)
  const type = content ? getContentType(content) : undefined
  const info = content && type ? mediaInfo(content, type) : null
  if (!info || !type) throw new MediaError('This message has no media', 400)
  const mime = info.mime ?? 'application/octet-stream'
  const fileName = (info.name ?? `${messageId}.${extFor(mime)}`).replace(/[\r\n"\\/]/g, '_')
  return { meta: { kind: MEDIA_TYPES[type]!, mime, size: info.size, seconds: info.seconds, fileName }, msg }
}

/** Streams a message's media straight from WhatsApp. If the CDN copy expired, asks the phone to re-upload. */
export async function openMedia(chatId: string, messageId: string): Promise<{ meta: MediaMeta; stream: Readable }> {
  const { meta, msg } = mediaMeta(chatId, messageId)
  const s = getSocket()
  const reupload = async (m: WAMessage) => {
    const updated = await s.updateMediaMessage(m)
    store.updateRawMessage(chatId, messageId, JSON.stringify(updated, BufferJSON.replacer))
    return updated
  }
  try {
    return { meta, stream: await deps.downloadMedia(msg, reupload) }
  } catch (err) {
    throw new MediaError(`Could not download from WhatsApp: ${(err as Error).message}`, 502)
  }
}

// ---------- outgoing rate limit ----------

/** Caps on outgoing messages across all agents, so a looping agent can't spam from the account. */
const SEND_LIMITS = [
  { windowMs: 60_000, max: 5 },
  { windowMs: 60 * 60_000, max: 30 },
  { windowMs: 24 * 60 * 60_000, max: 100 },
]
const sendLog: number[] = []

export class SendRateLimited extends Error {}

function takeSendSlot() {
  const now = Date.now()
  const longest = SEND_LIMITS.at(-1)!.windowMs
  while (sendLog.length && sendLog[0]! <= now - longest) sendLog.shift()
  for (const { windowMs, max } of SEND_LIMITS) {
    const inWindow = sendLog.filter(t => t > now - windowMs)
    if (inWindow.length >= max) {
      const retryIn = Math.ceil((inWindow[0]! + windowMs - now) / 1000)
      throw new SendRateLimited(`Send limit reached (${max} per ${windowMs / 60_000} min). Try again in ${retryIn}s.`)
    }
  }
  sendLog.push(now)
}

export async function sendText(chatId: string, text: string) {
  const s = getSocket()
  takeSendSlot()
  const sent = await s.sendMessage(chatId, { text })
  if (sent) safely('sent message', () => ingest(sent))
  return sent?.key.id ?? null
}
