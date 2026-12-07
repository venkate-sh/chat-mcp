import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { getMessages, hasStoredBefore, listGrantChats, oldestMessage, searchMessages, type MessageKey, type MessageRow } from './db'
import { MEDIA_LINK_TTL, mediaLink } from './media'
import type { Grant } from './oauth'
import { formatMessage, iso, toTs } from './format'
import { listSubscriptions, ping, subscribe, unsubscribe, WebhookError } from './webhooks'
import { loadMedia, MAX_MEDIA_BYTES, MediaInputError, sniffMime } from './outgoing-media'
import { fetchOlder, MediaError, mayHaveOlder, openMedia, sendMessage, type OutgoingContent } from './whatsapp'

/** How long a tool call waits for the phone to answer a history request before returning what is stored. */
const FETCH_WAIT_MS = Number(process.env.TOOL_FETCH_WAIT_MS ?? 10_000)
/** Images up to this size can be returned inline, so the agent can look at them directly. */
const INLINE_IMAGE_MAX = 3_500_000

/** Opaque paging cursor: the position of the oldest message on a page. */
const CURSOR_PREFIX = 'c1.'
const toCursor = (m: MessageKey) => CURSOR_PREFIX + Buffer.from(JSON.stringify([m.ts, m.id])).toString('base64url')

/** `before` is a cursor from `next_before`, or an ISO timestamp. Returns null when it is neither. */
function parseBefore(before: string): number | MessageKey | null {
  if (before.startsWith(CURSOR_PREFIX)) {
    try {
      const [ts, id] = JSON.parse(Buffer.from(before.slice(CURSOR_PREFIX.length), 'base64url').toString())
      return typeof ts === 'number' && typeof id === 'string' ? { ts, id } : null
    } catch {
      return null
    }
  }
  const ts = toTs(before)
  return ts === undefined || Number.isNaN(ts) ? null : ts
}

/** A person to tag: a JID ("…@s.whatsapp.net" or "…@lid") or a bare phone number. Returns the JID, or null. */
export function mentionJid(raw: string): string | null {
  const v = raw.trim()
  if (/^\d{5,20}@(s\.whatsapp\.net|lid)$/.test(v)) return v
  const digits = v.replace(/^\+/, '').replace(/[\s().-]/g, '')
  return /^\d{5,20}$/.test(digits) ? `${digits}@s.whatsapp.net` : null
}

/** WhatsApp shows a tag where the text has "@<number>" for a tagged JID; add any that are missing at the end. */
export function withMentionTokens(text: string | undefined, jids: string[]): string {
  const missing = jids.map(j => `@${j.split('@')[0]}`).filter(t => !(text ?? '').includes(t))
  return [text, missing.join(' ')].filter(Boolean).join(text && missing.length ? ' ' : '')
}

const timeout = (ms: number) => new Promise<'timeout'>(r => setTimeout(() => r('timeout'), ms))

const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] })
const error = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true })

/** Builds an MCP server whose tools can only see the chats in this grant. */
function buildServer(grant: Grant) {
  const server = new McpServer({ name: 'whatsapp', version: '1.0.0' })
  // Re-read on every call so the scope reflects lid→phone merges and revocations.
  const allowed = () => new Set(listGrantChats(grant.id).map(c => c.id))

  server.registerTool(
    'list_chats',
    {
      title: 'List chats',
      description: 'List the WhatsApp chats (DMs, groups, channels) this connection is allowed to read.',
      annotations: { readOnlyHint: true },
    },
    async () =>
      result(
        listGrantChats(grant.id).map(c => ({
          chat_id: c.id,
          name: c.name ?? c.id.split('@')[0],
          kind: c.is_business ? 'business' : c.kind,
          messages_stored: c.message_count,
          last_message: c.last_message_at ? iso(c.last_message_at) : null,
        })),
      ),
  )

  server.registerTool(
    'get_messages',
    {
      title: 'Get messages',
      description:
        'Returns the latest `limit` messages from a chat (or the latest before `before`), shown in chronological order. ' +
        'To read further back, pass the `next_before` value from the response as `before`; `has_more` is false once ' +
        'there is nothing older. Older messages are fetched from the phone when needed.',
      inputSchema: {
        chat_id: z.string().describe('chat_id from list_chats'),
        limit: z.number().int().min(1).max(500).default(50),
        before: z.string().optional().describe('`next_before` from a previous response, or an ISO timestamp'),
        after: z.string().optional().describe('ISO timestamp; only messages after this'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ chat_id, limit, before, after }) => {
      if (!allowed().has(chat_id)) return error(`Unknown chat_id: ${chat_id}. Use list_chats.`)
      const beforeKey = before ? parseBefore(before) : undefined
      if (beforeKey === null) return error('`before` must be a `next_before` value or an ISO timestamp.')
      const afterTs = toTs(after)
      if (afterTs !== undefined && Number.isNaN(afterTs)) return error('`after` must be an ISO timestamp.')
      const window = { limit, before: beforeKey, after: afterTs }

      // The phone can only add messages older than what we store, which matters if the window reaches past it.
      const phoneCanHelp = () => {
        const oldest = oldestMessage(chat_id)
        return mayHaveOlder(chat_id) && (afterTs === undefined || !oldest || afterTs < oldest.ts)
      }
      let rows = getMessages(chat_id, window)
      let note: string | undefined
      if (rows.length < limit && phoneCanHelp()) {
        const fetched = await Promise.race([fetchOlder(chat_id, limit - rows.length), timeout(FETCH_WAIT_MS)])
        rows = getMessages(chat_id, window)
        if (fetched === 'timeout') note = 'Still fetching older messages from the phone; call again shortly for more.'
      }

      const first = rows[0]
      const hasMore = (first ? hasStoredBefore(chat_id, first, afterTs) : false) || phoneCanHelp()
      const nextBefore = first ? toCursor(first) : before
      return result({
        messages: rows.map(formatMessage),
        has_more: hasMore,
        ...(hasMore && nextBefore ? { next_before: nextBefore } : {}),
        ...(note ? { note } : {}),
      })
    },
  )

  server.registerTool(
    'search_messages',
    {
      title: 'Search messages',
      description:
        'Case-insensitive text search across the allowed chats (or one chat), newest first. Searches messages already ' +
        'fetched; page back with get_messages to pull older history into reach.',
      inputSchema: {
        query: z.string().min(1),
        chat_id: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(30),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, chat_id, limit }) => {
      const scope = allowed()
      if (chat_id && !scope.has(chat_id)) return error(`Unknown chat_id: ${chat_id}. Use list_chats.`)
      return result(searchMessages(chat_id ? [chat_id] : [...scope], query, limit).map(formatMessage))
    },
  )

  server.registerTool(
    'get_media',
    {
      title: 'Get media',
      description:
        'Get the photo, video, voice note, document or sticker attached to a message. Returns a download link ' +
        `(valid ${MEDIA_LINK_TTL / 60} minutes) that streams the file from WhatsApp; nothing is kept on the server. ` +
        'Set inline=true for an image to receive it directly in the response.',
      inputSchema: {
        chat_id: z.string(),
        message_id: z.string().describe('id of a message whose `media` field is set'),
        inline: z.boolean().default(false).describe('Images only: include the image itself in the result'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ chat_id, message_id, inline }) => {
      if (!allowed().has(chat_id)) return error(`Unknown chat_id: ${chat_id}. Use list_chats.`)
      try {
        const link = mediaLink(grant.id, chat_id, message_id)
        const { meta, stream } = await openMedia(chat_id, message_id)
        const info = {
          message_id,
          kind: meta.kind,
          mimetype: meta.mime,
          file_name: meta.fileName,
          ...(meta.size != null ? { size_bytes: meta.size } : {}),
          ...(meta.seconds ? { duration_seconds: meta.seconds } : {}),
          download_url: link.url,
          expires_at: link.expiresAt,
        }
        const wantsImage = inline && (meta.kind === 'image' || meta.kind === 'sticker') && (meta.size ?? 0) <= INLINE_IMAGE_MAX
        if (!wantsImage) {
          stream.destroy() // we only opened it to confirm the file is still downloadable
          return result(info)
        }
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of stream) {
          total += chunk.length
          if (total > INLINE_IMAGE_MAX) {
            stream.destroy()
            return result({ ...info, note: 'Image too large to inline; use download_url.' })
          }
          chunks.push(chunk)
        }
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(info, null, 2) },
            { type: 'image' as const, data: Buffer.concat(chunks).toString('base64'), mimeType: meta.mime.split(';')[0]! },
          ],
        }
      } catch (err) {
        if (err instanceof MediaError) return error(err.message)
        return error(`Failed to get media: ${(err as Error).message}`)
      }
    },
  )

  server.registerTool(
    'subscribe_chat',
    {
      title: 'Subscribe to a chat',
      description:
        'Get a webhook call for every new message in a chat (and for edits and deletions). The server POSTs JSON ' +
        '`{event, subscription_id, chat_id, message}` to `url`, where `message` has the same shape as in get_messages. ' +
        'Poll votes arrive as `poll_vote` events with `vote: {voter, voter_id, selected}` and the poll\'s current tally in `message.poll`; ' +
        'event RSVPs as `event_response` events (`vote.selected` is ["going"], ["maybe"] or ["not_going"]) with `message.event`. ' +
        'Each request carries x-chat-mcp-timestamp and x-chat-mcp-signature = "sha256=" + hex HMAC-SHA256 of ' +
        '`${timestamp}.${body}` keyed with the returned secret; verify it before trusting the payload. A `ping` event ' +
        'is sent right away. Failed deliveries are retried; after repeated failures the subscription is disabled.',
      inputSchema: {
        chat_id: z.string(),
        url: z.string().describe('https URL (plain http only to localhost or tailnet addresses)'),
        include_own: z.boolean().default(false).describe('Also send messages written by the account owner'),
      },
      annotations: { openWorldHint: true, destructiveHint: false },
    },
    async ({ chat_id, url, include_own }) => {
      if (!allowed().has(chat_id)) return error(`Unknown chat_id: ${chat_id}. Use list_chats.`)
      try {
        const sub = subscribe(grant.id, chat_id, url, include_own)
        return result({ subscription_id: sub.id, chat_id, url, secret: sub.secret, ping: await ping(sub) })
      } catch (err) {
        if (err instanceof WebhookError) return error(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'list_subscriptions',
    {
      title: 'List subscriptions',
      description: 'List the webhook subscriptions this connection created, with their delivery status.',
      annotations: { readOnlyHint: true },
    },
    async () =>
      result(
        listSubscriptions(grant.id).map(w => ({
          subscription_id: w.id,
          chat_id: w.chat_id,
          url: w.url,
          include_own: !!w.include_own,
          status: w.disabled_at ? 'disabled after repeated failures' : w.failures ? 'failing' : 'active',
          ...(w.last_delivered_at ? { last_delivered: iso(w.last_delivered_at) } : {}),
          ...(w.last_error ? { last_error: w.last_error } : {}),
        })),
      ),
  )

  server.registerTool(
    'unsubscribe',
    {
      title: 'Unsubscribe',
      description: 'Remove a webhook subscription.',
      inputSchema: { subscription_id: z.string() },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ subscription_id }) =>
      unsubscribe(grant.id, subscription_id) ? result({ removed: subscription_id }) : error(`Unknown subscription_id: ${subscription_id}`),
  )

  if (grant.canSend) {
    const media = z
      .object({
        kind: z.enum(['image', 'video', 'audio', 'document', 'sticker']),
        url: z.string().optional().describe('https URL the server downloads (public addresses only)'),
        data_base64: z.string().optional().describe('the file itself, base64-encoded'),
        mimetype: z.string().optional().describe('guessed from the file when omitted'),
        file_name: z.string().max(255).optional().describe('shown for documents'),
        voice_note: z.boolean().optional().describe('audio only: send as a voice note (needs OGG/Opus)'),
      })
      .describe(`A file: give url or data_base64 (max ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)} MB). \`text\` becomes its caption.`)

    server.registerTool(
      'send_message',
      {
        title: 'Send message',
        description:
          'Send a message to one of the allowed chats, as the account owner. Formats (give one; `text` may also caption media):\n' +
          '- text\n' +
          '- poll: {question, options (2-12), selectable_count (1 by default, 0 = any)}. Votes appear as a `poll` tally in get_messages and as `poll_vote` webhook events.\n' +
          '- media: image / video / audio / document (any file) / sticker, from a URL or base64.\n' +
          '- location: {latitude, longitude, name?, address?}\n' +
          '- contact: {name, phone (international format), org?}\n' +
          '- event: {name, start (ISO time), end?, description?, location?, extra_guests_allowed?}. RSVPs appear as an `event` tally and as `event_response` webhook events.\n' +
          'Set `reply_to` to a message id from this chat to send it as a reply. Sending is rate limited.',
        inputSchema: {
          chat_id: z.string(),
          text: z.string().min(1).max(4000).optional(),
          poll: z
            .object({
              question: z.string().min(1).max(255),
              options: z.array(z.string().min(1).max(100)).min(2).max(12),
              selectable_count: z.number().int().min(0).max(12).default(1),
            })
            .optional(),
          media: media.optional(),
          location: z
            .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), name: z.string().max(255).optional(), address: z.string().max(255).optional() })
            .optional(),
          contact: z
            .object({ name: z.string().min(1).max(255), phone: z.string().regex(/^\+?[\d\s().-]{6,20}$/, 'international phone number'), org: z.string().max(255).optional() })
            .optional(),
          event: z
            .object({
              name: z.string().min(1).max(255),
              start: z.string().describe('ISO time'),
              end: z.string().optional().describe('ISO time'),
              description: z.string().max(2000).optional(),
              location: z.string().max(255).optional(),
              extra_guests_allowed: z.boolean().optional(),
            })
            .optional(),
          reply_to: z.string().optional().describe('id of a message in this chat to reply to'),
          mentions: z
            .array(z.string())
            .max(50)
            .optional()
            .describe(
              'People to tag (text, or image/video captions): JIDs like "174225432260797@lid" / "919876543210@s.whatsapp.net" ' +
                '(as in a message\'s `mentions` or `sender` ids) or phone numbers. Put "@<number>" in the text where the tag ' +
                'should appear; missing ones are added at the end.',
            ),
        },
        annotations: { destructiveHint: false, openWorldHint: true },
      },
      async ({ chat_id, text, poll, media, location, contact, event, reply_to, mentions }) => {
        if (!allowed().has(chat_id)) return error(`Unknown chat_id: ${chat_id}. Use list_chats.`)
        const formats = { poll, media, location, contact, event }
        const given = Object.entries(formats).filter(([, v]) => v !== undefined).map(([k]) => k)
        if (given.length > 1) return error(`Give one format per message; got ${given.join(', ')}.`)
        if (!given.length && text === undefined) return error('Nothing to send: give `text` or one of poll, media, location, contact, event.')
        if (text !== undefined && given.length && given[0] !== 'media') return error(`\`text\` can only accompany media (as its caption), not ${given[0]}.`)
        let tagged: string[] = []
        if (mentions?.length) {
          if (given.length && !(media && (media.kind === 'image' || media.kind === 'video'))) {
            return error('`mentions` works with text messages and image/video captions only.')
          }
          const bad = mentions.filter(m => !mentionJid(m))
          if (bad.length) return error(`Not a WhatsApp id or phone number: ${bad.join(', ')}`)
          tagged = [...new Set(mentions.map(m => mentionJid(m)!))]
          text = withMentionTokens(text, tagged)
        }
        try {
          let content: OutgoingContent
          if (poll) {
            if (new Set(poll.options).size !== poll.options.length) return error('Poll options must be distinct.')
            if (poll.selectable_count > poll.options.length) return error('selectable_count cannot exceed the number of options.')
            content = { poll: { question: poll.question, options: poll.options, selectableCount: poll.selectable_count } }
          } else if (media) {
            if (media.voice_note && media.kind !== 'audio') return error('voice_note only applies to audio.')
            const file = await loadMedia(media)
            const mimetype = media.mimetype ?? file.mimetype ?? sniffMime(file.data)
            if (!mimetype) return error('Could not tell the file type; pass `mimetype`.')
            content = { media: { kind: media.kind, data: file.data, mimetype, fileName: media.file_name ?? file.fileName ?? undefined, caption: text, voiceNote: media.voice_note, mentions: tagged } }
          } else if (location) {
            content = { location }
          } else if (contact) {
            content = { contact }
          } else if (event) {
            const start = new Date(event.start)
            const end = event.end ? new Date(event.end) : undefined
            if (Number.isNaN(start.getTime()) || (end && Number.isNaN(end.getTime()))) return error('`start` and `end` must be ISO times.')
            if (end && end <= start) return error('`end` must be after `start`.')
            content = { event: { name: event.name, description: event.description, start, end, location: event.location, extraGuestsAllowed: event.extra_guests_allowed } }
          } else {
            content = { text: text!, mentions: tagged }
          }
          return result({ sent: true, id: await sendMessage(chat_id, content, reply_to) })
        } catch (err) {
          if (err instanceof MediaInputError) return error(err.message)
          return error(`Failed to send: ${(err as Error).message}`)
        }
      },
    )
  }

  return server
}

export async function handleMcp(req: Request, grant: Grant) {
  // Stateless: a fresh server per request, scoped to the caller's grant.
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  const server = buildServer(grant)
  await server.connect(transport)
  return transport.handleRequest(req)
}
