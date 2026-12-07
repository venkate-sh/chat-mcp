import { Readable } from 'node:stream'
import { PUBLIC_URL } from './config'
import { db, isStoredChat } from './db'
import { MediaError, mediaMeta, openMedia } from './whatsapp'

// Download links are capabilities: signed with a per-process key, valid for a short time, and re-checked
// against the grant when used. The file streams from WhatsApp through this server and is never saved here.
const KEY = crypto.getRandomValues(new Uint8Array(32))
export const MEDIA_LINK_TTL = 15 * 60

const sign = (data: string) => new Bun.CryptoHasher('sha256', KEY).update(data).digest('base64url')

type Claims = { g: string; c: string; m: string; e: number }

export function mediaLink(grantId: string, chatId: string, messageId: string) {
  const exp = Math.floor(Date.now() / 1000) + MEDIA_LINK_TTL
  const body = Buffer.from(JSON.stringify({ g: grantId, c: chatId, m: messageId, e: exp } satisfies Claims)).toString('base64url')
  return { url: `${PUBLIC_URL}/media/${body}.${sign(body)}`, expiresAt: new Date(exp * 1000).toISOString() }
}

function verify(token: string): Claims | null {
  const [body, mac] = token.split('.')
  if (!body || !mac) return null
  const expected = Buffer.from(sign(body))
  const given = Buffer.from(mac)
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Claims
    return claims.e > Date.now() / 1000 ? claims : null
  } catch {
    return null
  }
}

/** The grant must still be live and still include the chat when the link is used. */
function grantCovers(grantId: string, chatId: string) {
  const ok = db
    .query('SELECT 1 FROM grants g JOIN grant_chats gc ON gc.grant_id = g.id WHERE g.id = ? AND gc.chat_id = ? AND g.revoked_at IS NULL')
    .get(grantId, chatId)
  return !!ok && isStoredChat(chatId)
}

const fail = (status: number, text: string) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })

export async function serveMedia(req: Request & { params: { token: string } }) {
  const claims = verify(req.params.token)
  if (!claims) return fail(403, 'This download link is invalid or has expired. Ask the agent for a new one.')
  if (!grantCovers(claims.g, claims.c)) return fail(403, 'Access to this chat has been revoked.')
  try {
    const { meta, stream } = req.method === 'HEAD' ? { meta: mediaMeta(claims.c, claims.m).meta, stream: null } : await openMedia(claims.c, claims.m)
    const headers: Record<string, string> = {
      'content-type': meta.mime,
      'content-disposition': `attachment; filename="${meta.fileName}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }
    if (!stream) return new Response(null, { headers })
    return new Response(Readable.toWeb(stream) as ReadableStream, { headers })
  } catch (err) {
    if (err instanceof MediaError) return fail(err.status, err.message)
    return fail(500, (err as Error).message)
  }
}
