import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { getMessages, hasStoredBefore, listGrantChats, oldestMessage, searchMessages, type MessageKey, type MessageRow } from './db'
import { MEDIA_LINK_TTL, mediaLink } from './media'
import type { Grant } from './oauth'
import { fetchOlder, MediaError, mediaKind, mayHaveOlder, openMedia, sendText } from './whatsapp'

/** How long a tool call waits for the phone to answer a history request before returning what is stored. */
const FETCH_WAIT_MS = Number(process.env.TOOL_FETCH_WAIT_MS ?? 10_000)
/** Images up to this size can be returned inline, so the agent can look at them directly. */
const INLINE_IMAGE_MAX = 3_500_000

const iso = (ts: number) => new Date(ts * 1000).toISOString()
const toTs = (s?: string) => (s ? Math.floor(new Date(s).getTime() / 1000) : undefined)

function formatMessage(m: MessageRow) {
  return {
    id: m.id,
    chat_id: m.chat_id,
    time: iso(m.ts),
    sender: m.sender,
    type: m.type,
    text: m.deleted ? '[deleted]' : m.text,
    ...(m.quoted_id ? { reply_to: m.quoted_id } : {}),
    ...(m.edited ? { edited: true } : {}),
    ...(mediaKind(m.type) && !m.deleted
      ? {
          media: {
            kind: mediaKind(m.type),
            mimetype: m.media_mime,
            ...(m.media_size != null ? { size_bytes: m.media_size } : {}),
            ...(m.media_seconds ? { duration_seconds: m.media_seconds } : {}),
            ...(m.media_name ? { file_name: m.media_name } : {}),
            download: 'call get_media with this message id',
          },
        }
      : {}),
  }
}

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

  if (grant.canSend) {
    server.registerTool(
      'send_message',
      {
        title: 'Send message',
        description: 'Send a text message to one of the allowed chats, as the account owner.',
        inputSchema: { chat_id: z.string(), text: z.string().min(1).max(4000) },
        annotations: { destructiveHint: false, openWorldHint: true },
      },
      async ({ chat_id, text }) => {
        if (!allowed().has(chat_id)) return error(`Unknown chat_id: ${chat_id}. Use list_chats.`)
        try {
          return result({ sent: true, id: await sendText(chat_id, text) })
        } catch (err) {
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
