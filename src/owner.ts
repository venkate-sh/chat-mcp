// The connect page and the management site act as the account owner, so only the owner may use them.
// `tailscale serve` sets Tailscale-User-Login on every request it forwards from the tailnet (and drops any
// such header the client sent). ADMIN_LOGINS lists the logins allowed; when unset (local development and
// tests) the check is off.
const owners = () =>
  (process.env.ADMIN_LOGINS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)

/** The caller's Tailscale login, if any. */
export const tailscaleLogin = (req: Request) => req.headers.get('tailscale-user-login')?.toLowerCase() ?? null

import { PORT, PUBLIC_URL } from './config'

/**
 * Hosts this server answers as. Anything else is a DNS-rebinding page (a site whose name now points at this
 * machine) trying to reach the owner pages from a local browser.
 */
const allowedHosts = () => new Set([new URL(PUBLIC_URL).host, `localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`])

/** null when the request may proceed; otherwise a 403 response explaining why. */
export function requireOwner(req: Request): Response | null {
  const host = req.headers.get('host')?.toLowerCase()
  if (!host || !allowedHosts().has(host)) return new Response('Unknown host', { status: 403 })
  const allowed = owners()
  if (!allowed.length) return null
  const login = tailscaleLogin(req)
  if (login && allowed.includes(login)) return null
  const who = login ? `You are signed in to Tailscale as ${login}.` : 'This request did not come through Tailscale.'
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Not allowed</title><body style="font:15px/1.5 system-ui,sans-serif;max-width:520px;margin:4rem auto;padding:0 1rem">
<h1 style="font-size:1.3rem">Only the account owner can open this page</h1><p>${Bun.escapeHTML(who)}</p>`,
    { status: 403, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  )
}

/** Wraps a route handler with the owner check. */
export const ownerOnly =
  <R extends Request>(handler: (req: R) => Response | Promise<Response>) =>
  (req: R) =>
    requireOwner(req) ?? handler(req)
