import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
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
  type WAVersion,
} from 'baileys'
import { $ } from 'bun'
import { EventEmitter } from 'node:events'
import type { Readable } from 'node:stream'
import QRCode from 'qrcode'
import { DATA_DIR } from './config'
import * as store from './db'
import { createLogger } from './logger'

const logger = createLogger(process.env.LOG_LEVEL ?? 'warn')
const AUTH_DIR = `${DATA_DIR}/auth`
// Present when this session was paired as WhatsApp Desktop. WhatsApp only accepts logins with the client type
// used when pairing, so such sessions keep logging in as Desktop. New pairings use Chrome (see startWhatsApp).
const DESKTOP_MARKER = `${DATA_DIR}/paired-as-desktop`

let sock: WASocket | undefined

// ---------- connection state (drives the QR step of the consent flow) ----------

export type WaStatus = 'starting' | 'qr' | 'open' | 'reconnecting' | 'stopped' | 'unlinked'

const state = {
  status: 'starting' as WaStatus,
  qr: null as string | null,
  me: null as { id: string; name: string | null } | null,
  lastHistoryAt: 0,
  historyProgress: null as number | null,
  /** WhatsApp's reach-out restriction: no sends before this time (ms), 0 when none. */
  reachoutLockedUntil: 0,
  /** Why the server gave up reconnecting (status 'stopped'); needs a human before it tries again. */
  stopReason: null as string | null,
}

export function getWaState() {
  return {
    status: state.status,
    qr: state.status === 'qr' ? state.qr : null,
    me: state.me,
    stopReason: state.stopReason,
    reachoutLockedUntil: state.reachoutLockedUntil > Date.now() ? state.reachoutLockedUntil : null,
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

/** Our own ids, from the login credentials: the only trusted source for who we are. */
const self = { pn: null as string | null, lid: null as string | null }

function rememberSelf(user: WASocket['user']) {
  if (!user?.id) return
  self.pn = jidNormalizedUser(user.id)
  self.lid = user.lid ? jidNormalizedUser(user.lid) : null
  if (self.lid) store.addAlias(self.lid, self.pn)
}

const refusedLinks = new Set<string>() // logged once each

/** Links a @lid to a phone number, unless it contradicts a known link or claims to be us. */
function link(lid: string, pn: string) {
  const claimsUs = (lid === self.lid) !== (pn === self.pn)
  if (!claimsUs && store.addAlias(lid, pn)) return
  const key = `${lid} ${pn}`
  if (refusedLinks.has(key) || refusedLinks.size > 1000) return
  refusedLinks.add(key)
  console.error(`Refused a conflicting identity link${claimsUs ? ' involving our own account' : ''}`)
}

/** One ID per person: prefer the phone-number JID over the anonymous @lid when we know the mapping. */
function canonical(jid: string, alt?: string | null): string {
  const id = jidNormalizedUser(jid)
  if (!isLidUser(id)) return id
  if (alt && isPnUser(alt)) link(id, jidNormalizedUser(alt))
  return store.pnForLid(id) ?? id
}

/** A person (phone-number or @lid JID), as opposed to a group, channel or broadcast. */
const isPersonJid = (jid?: string | null) => !!jid && (isPnUser(jidNormalizedUser(jid)) || isLidUser(jidNormalizedUser(jid)))

function learnAlias(a?: string | null, b?: string | null) {
  if (!a || !b) return
  const [x, y] = [jidNormalizedUser(a), jidNormalizedUser(b)]
  if (isLidUser(x) && isPnUser(y)) link(x, y)
  else if (isLidUser(y) && isPnUser(x)) link(y, x)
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
    content.eventMessage?.name ??
    content.pollCreationMessageV2?.name ??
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

/**
 * A stored message, rebuilt as the protobuf object Baileys expects. Baileys messages are protobuf instances whose
 * toJSON writes byte fields (media keys, a poll's messageSecret) as base64 strings, so stored JSON has strings
 * where Baileys needs bytes; fromObject turns them back (and accepts Buffers too, so any stored form works).
 */
export function parseStored(raw: string): WAMessage {
  const plain = JSON.parse(raw, BufferJSON.reviver)
  const key = plain.key // keep Baileys' extra key fields (remoteJidAlt, ...) that the proto schema doesn't know
  const msg = proto.WebMessageInfo.fromObject(plain) as WAMessage
  if (key) msg.key = { ...msg.key, ...key }
  return msg
}

const ADDON_TYPES = new Set(['pollUpdateMessage', 'encEventResponseMessage', 'encReactionMessage', 'encCommentMessage', 'secretEncryptedMessage'])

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

/** A change to a stored chat that happened just now (not history). Webhooks listen to these. */
export type PollVote = { voter_id: string; voter: string; selected: string[] }
export type LiveChange = {
  chatId: string
  messageId: string
  event: 'message' | 'edit' | 'delete' | 'poll_vote' | 'event_response'
  fromMe: boolean
  vote?: PollVote
}
export const liveChanges = new EventEmitter<{ change: [LiveChange] }>()

function emitChange(change: LiveChange) {
  try {
    liveChanges.emit('change', change)
  } catch (err) {
    console.error('Change listener failed:', err)
  }
}

/**
 * Messages arriving through messages.upsert are new to us, whatever their type: 'notify' for live ones, 'append'
 * for our other devices' messages and for the backlog delivered after a disconnect. (History comes through
 * messaging-history.set instead.) Each is announced once, when first stored.
 */
const isLiveUpsert = (_type: string, _msg: WAMessage) => true

/**
 * Processes one message. Returns the chat id when its content was stored (the chat is granted), else null.
 * `live` marks messages happening now (as opposed to history), which are announced to webhooks.
 */
function ingest(msg: WAMessage, live = false): string | null {
  const { key } = msg
  if (!key.remoteJid || !key.id) return null
  const content = normalizeMessageContent(msg.message)
  if (!content) return null // stubs: joins, missed calls, etc.

  learnAlias(key.remoteJid, key.remoteJidAlt)
  learnAlias(key.participant, key.participantAlt)
  const chatId = canonical(key.remoteJid, key.remoteJidAlt)
  const type = getContentType(content)
  if (!type || type === 'senderKeyDistributionMessage') return null
  // Encrypted add-ons (poll votes, event RSVPs, ...) aren't messages of their own: Baileys decrypts them into
  // messages.update events, which we record against the poll or event.
  if (ADDON_TYPES.has(type)) return null

  if (type === 'protocolMessage') {
    // Edits and deletions only touch rows we already store; for other chats there is nothing to update.
    const p = content.protocolMessage!
    const target = p.key?.id
    if (!target) return null
    const edit = p.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && p.editedMessage
    const revoke = p.type === proto.Message.ProtocolMessage.Type.REVOKE
    if (!edit && !revoke) return null
    // The newest-message cache must not keep content its sender deleted or changed: it would be stored as-is
    // if the chat is granted later.
    if (latest.get(chatId)?.msg.key.id === target) latest.delete(chatId)
    // Only the author may edit; in DMs only the author may delete (in groups admins can delete others' messages).
    const author = store.messageAuthor(chatId, target)
    const editor = key.fromMe ? null : key.participant ? canonical(key.participant, key.participantAlt) : chatKind(chatId) === 'dm' ? chatId : null
    const isAuthor = !!author && (key.fromMe ? !!author.from_me : !author.from_me && author.sender_id === editor)
    if (author && !isAuthor && (edit || chatKind(chatId) === 'dm')) {
      console.error(`Ignored ${edit ? 'edit' : 'delete'} of ${target} in ${chatId}: not sent by the message's author`)
      return null
    }
    const changed = revoke
      ? store.deleteMessage(chatId, target)
      : store.editMessage(chatId, target, textOf(normalizeMessageContent(p.editedMessage) ?? {}))
    if (live && changed && store.isStoredChat(chatId)) {
      emitChange({ chatId, messageId: target, event: edit ? 'edit' : 'delete', fromMe: !!key.fromMe })
    }
    return null
  }

  const kind = chatKind(chatId)
  const shortType = type.startsWith('pollCreationMessage') ? 'poll' : type.replace(/Message$/, '')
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
  const isNew = store.saveMessage({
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
    mentions: (content as Record<string, any>)[type]?.contextInfo?.mentionedJid ?? undefined,
  })
  // WhatsApp echoes messages we send back to us: announce each message once, when first stored.
  if (live && isNew) emitChange({ chatId, messageId: key.id, event: 'message', fromMe: !!key.fromMe })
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
      learnAlias(c.id, c.lid)
      if (!isPersonJid(c.id)) return // history lists groups as contacts too; their names live on the chat
      store.upsertContact(canonical(c.id, c.phoneNumber), c.name, c.notify, c.verifiedName)
    })
  }
  for (const c of chats) {
    safely('chat', () => {
      if (!c.id) return
      learnAlias(c.id, (c as { lidJid?: string }).lidJid)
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
  // Login failure reasons WhatsApp sends (Baileys passes them through as the close code; meanings per whatsmeow).
  402: 'WhatsApp temporarily banned this account (402). Wait for the ban to end before restarting.',
  405: 'WhatsApp says this client is outdated (405). Update Baileys, then restart.',
  406: 'WhatsApp banned this account (406).',
  409: 'WhatsApp rejected this client (409, bad user agent).',
}

const RECONNECT_BASE_MS = 3_000
const RECONNECT_MAX_MS = 10 * 60_000
let reconnectAttempts = 0

/** Exponential backoff with jitter: 3s, 6s, 12s, ... capped at 10 minutes. Reset once a connection opens. */
function nextReconnectDelay() {
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempts++)
  return delay / 2 + Math.random() * (delay / 2)
}

/**
 * The WhatsApp Web version to announce. The one bundled with Baileys goes stale and WhatsApp refuses it (405),
 * so ask for the current one, refreshing every few hours; fall back to the bundled one if that fails.
 */
let waVersion: { version: WAVersion; at: number } | null = null
async function currentVersion(): Promise<WAVersion | undefined> {
  if (!waVersion || Date.now() - waVersion.at > 6 * 60 * 60_000) {
    try {
      const { version } = await fetchLatestBaileysVersion()
      waVersion = { version, at: Date.now() }
    } catch (err) {
      console.error('Could not look up the current WhatsApp Web version; using the bundled one:', (err as Error).message)
    }
  }
  return waVersion?.version
}

/** startWhatsApp for timers: a failure schedules the next backoff attempt instead of crashing the process. */
export async function restartWhatsApp() {
  try {
    await startWhatsApp()
  } catch (err) {
    const delay = nextReconnectDelay()
    state.status = 'reconnecting'
    console.error(`Could not start WhatsApp (${(err as Error).message}); retrying in ${Math.round(delay / 1000)}s`)
    setTimeout(restartWhatsApp, delay)
  }
}

/** Not linked and nobody is looking at a QR code: start pairing again (called when the connect page opens). */
export function wakeForPairing() {
  if (state.status !== 'unlinked') return
  state.status = 'starting'
  restartWhatsApp()
}

/** The stored message content for an id, as Baileys needs it (with messageContextInfo intact). */
/**
 * The stored content for a message key, as Baileys needs it (with messageContextInfo intact). Scoped to the key's
 * chat, and for `fromMe` keys to messages we sent: Baileys re-sends whatever this returns when a recipient asks
 * for a retry, so returning a message we *received* would re-send it as ours (advisory GHSA-mchp-4q3r-rw7m).
 * Votes on other people's polls ask with fromMe=false, which still finds their poll.
 */
export function lookupMessage(key: Pick<WAMessage['key'], 'id' | 'remoteJid' | 'remoteJidAlt' | 'fromMe'>): proto.IMessage | undefined {
  if (!key.id || !key.remoteJid) return undefined
  const raw = store.rawMessageInChat(canonical(key.remoteJid, key.remoteJidAlt), key.id, !!key.fromMe)
  return raw ? (parseStored(raw).message ?? undefined) : undefined
}

export async function startWhatsApp() {
  const pairedAsDesktop = (await Bun.file(`${AUTH_DIR}/creds.json`).exists()) && (await Bun.file(DESKTOP_MARKER).exists())
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const version = await currentVersion()

  const s = makeWASocket({
    auth,
    logger,
    ...(version ? { version } : {}),
    // WhatsApp now refuses new "Desktop" companions (428 at registration), so new links pair as Chrome, like
    // WhatsApp Web. That means no bulk full-history sync, which we don't want anyway: history is fetched per
    // chat from the phone when the chat is granted.
    browser: pairedAsDesktop ? Browsers.macOS('Desktop') : Browsers.macOS('Chrome'),
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => true,
    // Baileys asks for a stored message when it needs it again: to decrypt poll votes (the poll's
    // messageSecret) and to re-send a message a recipient couldn't decrypt. Only granted chats are stored.
    getMessage: async key => lookupMessage(key),
    markOnlineOnConnect: false,
  })
  s.ev.on('creds.update', saveCreds)
  attachSocket(s)
}

/** Wires a socket's events into the store. Split from startWhatsApp so tests can attach a fake socket. */
const attached = new WeakSet<object>()

export function attachSocket(s: WASocket) {
  sock = s
  if (attached.has(s)) return // already listening to this socket; adding listeners again would double every event
  attached.add(s)
  safely('own identity', () => rememberSelf(s.user)) // known from credentials before any message arrives

  s.ev.on('connection.update', async ({ connection, lastDisconnect, qr, reachoutTimeLock }) => {
    if (reachoutTimeLock) {
      // WhatsApp restricted messaging new people. Retrying counts as another attempt and worsens it, so block
      // all sends until it ends.
      state.reachoutLockedUntil = reachoutTimeLock.isActive ? (reachoutTimeLock.timeEnforcementEnds?.getTime() ?? Date.now() + 24 * 3600_000) : 0
      if (state.reachoutLockedUntil) console.error(`WhatsApp reach-out restriction active until ${new Date(state.reachoutLockedUntil).toISOString()}; sends blocked`)
    }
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
      safely('own identity', () => rememberSelf(s.user))
      state.me = s.user ? { id: jidNormalizedUser(s.user.id), name: s.user.name ?? s.user.notify ?? null } : null
      console.log(`WhatsApp connected as ${s.user?.id}`)
      syncGroupNames(s)
      ensureHistoryAll(store.grantedChatIds())
    }
    if (connection === 'close') {
      const code = (lastDisconnect?.error as any)?.output?.statusCode
      const wasShowingQr = state.status === 'qr'
      state.me = null
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone (or removed by WhatsApp): set the old session aside rather than deleting it, so
        // the reason can still be looked into, and offer a fresh QR.
        const aside = `${AUTH_DIR}.logged-out-${new Date().toISOString().replace(/[:.]/g, '-')}`
        console.log(`WhatsApp session was unlinked (401). Old session kept at ${aside}. Starting a new pairing.`)
        await $`mv ${AUTH_DIR} ${aside}`.nothrow()
        await $`rm -f ${DESKTOP_MARKER}`.nothrow()
        state.status = 'starting'
        setTimeout(restartWhatsApp, 1000)
        return
      }
      if (wasShowingQr && !(s as any).authState?.creds?.me) {
        // The QR codes expired unscanned. Don't keep asking WhatsApp for new ones; wait for the connect page.
        state.status = 'unlinked'
        state.qr = null
        console.log('QR code expired without being scanned. Pairing resumes when the connect page is opened.')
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
      setTimeout(restartWhatsApp, delay)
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
        if (!isPersonJid(c.id)) return
        store.upsertContact(canonical(c.id, c.phoneNumber), c.name, c.notify, c.verifiedName)
      })
    }
  })
  s.ev.on('contacts.update', contacts => {
    for (const c of contacts) {
      safely('contact', () => {
        if (c.id && isPersonJid(c.id)) store.upsertContact(canonical(c.id, c.phoneNumber), c.name, c.notify, c.verifiedName)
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

  s.ev.on('messages.upsert', ({ messages, type }) => {
    for (const m of messages) safely('message', () => ingest(m, isLiveUpsert(type, m)))
  })

  s.ev.on('messages.update', updates => {
    for (const { key, update } of updates) {
      safely('message update', () => {
        if (!key.remoteJid || !key.id) return
        if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
          const chatId = canonical(key.remoteJid, key.remoteJidAlt)
          if (latest.get(chatId)?.msg.key.id === key.id) latest.delete(chatId)
          // Baileys reports a delete twice (protocol message + this stub): announce only the one that changed the row.
          if (store.deleteMessage(chatId, key.id) && store.isStoredChat(chatId)) {
            emitChange({ chatId, messageId: key.id, event: 'delete', fromMe: !!key.fromMe })
          }
        }
        // Votes arrive here already decrypted by Baileys (using the poll's secret from getMessage).
        for (const pu of update.pollUpdates ?? []) recordPollVote(key, pu)
        for (const er of update.eventResponses ?? []) recordEventResponse(key, er)
      })
    }
  })
}

// ---------- polls ----------

const POLL_TYPES = ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3'] as const

/** Question, options and how many may be picked, from a stored poll message; null if it isn't a poll. */
export function pollDefinition(chatId: string, pollId: string): { question: string; options: string[]; selectable: number } | null {
  const raw = store.rawMessage(chatId, pollId)
  if (!raw) return null
  const content = normalizeMessageContent(parseStored(raw).message)
  const poll = POLL_TYPES.map(t => content?.[t]).find(Boolean)
  if (!poll) return null
  return {
    question: poll.name ?? '',
    options: (poll.options ?? []).map(o => o.optionName ?? ''),
    selectable: poll.selectableOptionsCount ?? 0,
  }
}

/** An event invitation's details, from the stored message; null if it isn't an event. */
export function eventDefinition(chatId: string, eventId: string) {
  const raw = store.rawMessage(chatId, eventId)
  if (!raw) return null
  const e = normalizeMessageContent(parseStored(raw).message)?.eventMessage
  if (!e) return null
  return {
    name: e.name ?? '',
    description: e.description || null,
    start: e.startTime ? toNumber(e.startTime) : null,
    end: e.endTime ? toNumber(e.endTime) : null,
    location: e.location?.name || e.location?.address || null,
    cancelled: !!e.isCanceled,
  }
}

export const EVENT_RESPONSES: Record<number, string> = { 1: 'going', 2: 'not_going', 3: 'maybe' }

/** Who cast a vote or RSVP. WhatsApp sends unset key fields as empty strings, so fall through on '' too. */
function voterOf(vk: WAMessage['key'], chatId: string) {
  if (vk.fromMe) return state.me?.id ?? 'me'
  const who = vk.participant || vk.remoteJid
  return who ? canonical(who, vk.participantAlt || vk.remoteJidAlt) : chatId // in a DM, the other person
}

function recordEventResponse(eventKey: WAMessage['key'], er: { eventResponseMessageKey?: proto.IMessageKey | null; senderTimestampMs?: unknown; response?: { response?: number | null } | null }) {
  if (!eventKey.remoteJid || !eventKey.id) return
  const chatId = canonical(eventKey.remoteJid, eventKey.remoteJidAlt)
  if (!store.isStoredChat(chatId) || !eventDefinition(chatId, eventKey.id)) return
  const vk = (er.eventResponseMessageKey ?? {}) as WAMessage['key']
  const answer = EVENT_RESPONSES[er.response?.response ?? 0]
  const voterId = voterOf(vk, chatId)
  store.savePollVote(chatId, eventKey.id, voterId, answer ? [answer] : [], toNumber(er.senderTimestampMs as number) || Date.now())
  const voter = store.pollVotes(chatId, eventKey.id).find(v => v.voter_id === voterId)?.voter ?? voterId
  emitChange({ chatId, messageId: eventKey.id, event: 'event_response', fromMe: !!vk.fromMe, vote: { voter_id: voterId, voter, selected: answer ? [answer] : [] } })
}

const optionHash = (name: string) => new Bun.CryptoHasher('sha256').update(name).digest('hex')

function recordPollVote(pollKey: WAMessage['key'], pu: proto.IPollUpdate) {
  if (!pollKey.remoteJid || !pollKey.id || !pu.vote) return
  const chatId = canonical(pollKey.remoteJid, pollKey.remoteJidAlt)
  if (!store.isStoredChat(chatId)) return
  const def = pollDefinition(chatId, pollKey.id)
  if (!def) return
  // A vote carries hashes of the chosen option names, and always the voter's full current selection.
  const byHash = new Map(def.options.map(o => [optionHash(o), o]))
  const selected = (pu.vote.selectedOptions ?? []).map(h => byHash.get(Buffer.from(h).toString('hex')) ?? 'Unknown option')
  const vk = (pu.pollUpdateMessageKey ?? {}) as WAMessage['key']
  const fromMe = !!vk.fromMe
  const voterId = voterOf(vk, chatId)
  const ts = toNumber(pu.senderTimestampMs) || Date.now()
  store.savePollVote(chatId, pollKey.id, voterId, selected, ts)
  const voter = store.pollVotes(chatId, pollKey.id).find(v => v.voter_id === voterId)?.voter ?? voterId
  emitChange({ chatId, messageId: pollKey.id, event: 'poll_vote', fromMe, vote: { voter_id: voterId, voter, selected } })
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
  const answered = await reply.done
  if (answered) await Bun.sleep(SETTLE_MS)
  answerInFlight = null
  const added = store.messageCount(chatId) - before
  console.log(
    `History request ${chatId}: anchor ${anchor.remoteJid}/${anchor.id} (fromMe=${anchor.fromMe}, ${new Date(anchor.ts * 1000).toISOString()}), ` +
      `asked ${count}, ${answered ? `got ${added}` : 'no reply'}`,
  )
  // Only an answer with nothing in it means the phone has no older messages. No answer at all usually means the
  // phone is offline or WhatsApp is in the background (iOS doesn't answer then), so try again next time.
  if (answered && added === 0) exhaustedUntil.set(chatId, Date.now() + EXHAUSTED_FOR_MS)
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

/**
 * "Sync now": forget that the phone ran out of history for this chat and fetch up to INITIAL_HISTORY more
 * messages, in the background. The phone must be online with WhatsApp open (iOS ignores requests otherwise).
 */
export function syncChat(chatId: string) {
  exhaustedUntil.delete(chatId)
  const target = store.messageCount(chatId) + INITIAL_HISTORY
  ensureHistory(chatId, target).catch(err => console.error(`Sync failed for ${chatId}:`, err))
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
  const msg = parseStored(raw)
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

/** Clears the send history (tests only: the limit is shared by everything in one process). */
export const resetSendLimit = () => void sendLog.splice(0)

function takeSendSlot() {
  const now = Date.now()
  if (state.reachoutLockedUntil > now) {
    throw new SendRateLimited(`WhatsApp has restricted sending from this account until ${new Date(state.reachoutLockedUntil).toISOString()}. Do not retry before then.`)
  }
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

export type OutgoingMedia = {
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker'
  data: Buffer
  mimetype: string
  fileName?: string
  caption?: string
  voiceNote?: boolean
  mentions?: string[]
}

export type OutgoingContent =
  | { text: string; mentions?: string[] }
  | { poll: { question: string; options: string[]; selectableCount: number } }
  | { media: OutgoingMedia }
  | { location: { latitude: number; longitude: number; name?: string; address?: string } }
  | { contact: { name: string; phone: string; org?: string } }
  | { event: { name: string; description?: string; start: Date; end?: Date; location?: string; extraGuestsAllowed?: boolean } }

/** A minimal vCard for a WhatsApp contact card; `waid` makes WhatsApp offer "Message" for the number. */
export function vcard({ name, phone, org }: { name: string; phone: string; org?: string }) {
  const digits = phone.replace(/[^\d]/g, '')
  const clean = (v: string) => v.replace(/[\r\n;]/g, ' ')
  return ['BEGIN:VCARD', 'VERSION:3.0', `FN:${clean(name)}`, ...(org ? [`ORG:${clean(org)};`] : []), `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`, 'END:VCARD'].join('\n')
}

function toBaileys(content: OutgoingContent): any {
  if ('text' in content) return { text: content.text, ...(content.mentions?.length ? { mentions: content.mentions } : {}) }
  if ('poll' in content) return { poll: { name: content.poll.question, values: content.poll.options, selectableCount: content.poll.selectableCount } }
  if ('location' in content) {
    const l = content.location
    return { location: { degreesLatitude: l.latitude, degreesLongitude: l.longitude, name: l.name, address: l.address } }
  }
  // With one contact Baileys sends contacts[0] as-is, so the name must be on the entry, not only the list.
  if ('contact' in content) return { contacts: { displayName: content.contact.name, contacts: [{ displayName: content.contact.name, vcard: vcard(content.contact) }] } }
  if ('event' in content) {
    const e = content.event
    return {
      event: {
        name: e.name,
        description: e.description,
        startDate: e.start,
        endDate: e.end,
        location: e.location ? { degreesLatitude: 0, degreesLongitude: 0, name: e.location } : undefined,
        extraGuestsAllowed: e.extraGuestsAllowed ?? false,
      },
    }
  }
  const m = content.media
  switch (m.kind) {
    case 'image':
      return { image: m.data, caption: m.caption, mimetype: m.mimetype, ...(m.mentions?.length ? { mentions: m.mentions } : {}) }
    case 'video':
      return { video: m.data, caption: m.caption, mimetype: m.mimetype, ...(m.mentions?.length ? { mentions: m.mentions } : {}) }
    case 'audio':
      return { audio: m.data, mimetype: m.voiceNote ? 'audio/ogg; codecs=opus' : m.mimetype, ptt: !!m.voiceNote }
    case 'sticker':
      return { sticker: m.data, mimetype: 'image/webp' }
    case 'document':
      return { document: m.data, mimetype: m.mimetype, fileName: m.fileName ?? 'file', caption: m.caption }
  }
}

/**
 * Sends one message in any supported format, optionally as a reply. Every format goes through the same
 * rate limit, and the sent message is stored (and announced to webhooks) like any other.
 */
export async function sendMessage(chatId: string, content: OutgoingContent, replyTo?: string) {
  const s = getSocket()
  let quoted: WAMessage | undefined
  if (replyTo) {
    const raw = store.rawMessage(chatId, replyTo)
    if (!raw) throw new Error(`reply_to: no message ${replyTo} in this chat`)
    quoted = parseStored(raw)
  }
  takeSendSlot()
  const sent = await s.sendMessage(chatId, toBaileys(content), quoted ? { quoted } : {})
  if (sent) safely('sent message', () => ingest(sent, true))
  return sent?.key.id ?? null
}

/** Plain text; kept for callers that only send text. */
export const sendText = (chatId: string, text: string) => sendMessage(chatId, { text })
