import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

// Files an agent sends arrive either inline (base64) or as an https URL the server downloads. Downloads are
// restricted to public addresses, so a URL can't be used to make this server read from itself, the LAN or the
// tailnet and post the result into a chat.

export const MAX_MEDIA_BYTES = Number(process.env.MAX_MEDIA_BYTES ?? 64 * 1024 * 1024)
const FETCH_TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 3

export class MediaInputError extends Error {}

/** True for loopback, private, link-local, CGNAT/tailnet, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT, includes Tailscale
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  const v6 = ip.toLowerCase()
  if (v6 === '::' || v6 === '::1') return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6)
  if (mapped) return isPrivateAddress(mapped[1]!)
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v6) || v6.startsWith('fd7a:115c:a1e0') // ULA, link-local, multicast, Tailscale
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new MediaInputError('Not a valid URL.')
  }
  if (u.protocol !== 'https:') throw new MediaInputError('Media URLs must be https.')
  if (u.username || u.password) throw new MediaInputError('Media URLs cannot contain credentials.')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(a => a.address)
  if (!addresses.length) throw new MediaInputError(`Could not resolve ${host}.`)
  if (addresses.some(isPrivateAddress)) throw new MediaInputError('Media URLs must point to a public internet address.')
  return u
}

async function readCapped(res: Response): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > MAX_MEDIA_BYTES) throw new MediaInputError(`File is larger than ${MAX_MEDIA_BYTES} bytes.`)
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of res.body ?? []) {
    total += chunk.length
    if (total > MAX_MEDIA_BYTES) throw new MediaInputError(`File is larger than ${MAX_MEDIA_BYTES} bytes.`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export type LoadedMedia = { data: Buffer; mimetype: string | null; fileName: string | null }

/** The file to send, from base64 or an https URL. */
export async function loadMedia(input: { url?: string; data_base64?: string }): Promise<LoadedMedia> {
  if (!!input.url === !!input.data_base64) throw new MediaInputError('Give exactly one of `url` or `data_base64`.')
  if (input.data_base64) {
    const data = Buffer.from(input.data_base64, 'base64')
    if (!data.length) throw new MediaInputError('`data_base64` is empty or not base64.')
    if (data.length > MAX_MEDIA_BYTES) throw new MediaInputError(`File is larger than ${MAX_MEDIA_BYTES} bytes.`)
    return { data, mimetype: null, fileName: null }
  }
  let url = await assertPublicUrl(input.url!)
  for (let hop = 0; ; hop++) {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(err => {
      throw new MediaInputError(`Could not download ${url.host}: ${(err as Error).message}`)
    })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel()
      if (hop >= MAX_REDIRECTS) throw new MediaInputError('Too many redirects.')
      url = await assertPublicUrl(new URL(res.headers.get('location')!, url).toString()) // every hop must be public too
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new MediaInputError(`Download failed: HTTP ${res.status}.`)
    }
    const data = await readCapped(res)
    const name = decodeURIComponent(url.pathname.split('/').pop() ?? '') || null
    return { data, mimetype: res.headers.get('content-type')?.split(';')[0]?.trim() || null, fileName: name }
  }
}

/** Sniffs common types from the first bytes, for inline uploads that don't say what they are. */
export function sniffMime(data: Buffer): string | null {
  const hex = data.subarray(0, 12).toString('hex')
  if (hex.startsWith('ffd8ff')) return 'image/jpeg'
  if (hex.startsWith('89504e47')) return 'image/png'
  if (hex.startsWith('47494638')) return 'image/gif'
  if (hex.startsWith('52494646') && data.subarray(8, 12).toString() === 'WEBP') return 'image/webp'
  if (hex.startsWith('25504446')) return 'application/pdf'
  if (data.subarray(4, 8).toString() === 'ftyp') return 'video/mp4'
  if (hex.startsWith('4f676753')) return 'audio/ogg; codecs=opus'
  if (hex.startsWith('494433') || hex.startsWith('fffb')) return 'audio/mpeg'
  if (hex.startsWith('504b0304')) return 'application/zip'
  return null
}
