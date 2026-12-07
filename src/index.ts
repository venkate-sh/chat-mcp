import { HOST, MCP_URL, PORT, PUBLIC_URL } from './config'

// The connect page and /admin act as the account owner. Behind an https (tailnet) URL they must be limited to
// the owner's Tailscale login; refuse to start rather than silently leave them open to everyone.
if (PUBLIC_URL.startsWith('https://') && !process.env.ADMIN_LOGINS?.trim() && process.env.ALLOW_NO_OWNER !== '1') {
  console.error('ADMIN_LOGINS is not set. Set it to your Tailscale login (see .env.example), or ALLOW_NO_OWNER=1 to run without the owner check.')
  process.exit(78) // EX_CONFIG
}

// A stray rejection or listener error must not exit the process: every restart is a new WhatsApp login.
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err))
process.on('uncaughtException', err => console.error('Uncaught exception:', err))
import { sweep } from './db'
import { startServer } from './server'
import { restartWhatsApp } from './whatsapp'

// Messages are only kept while an agent is connected to their chat. Drop anything left over from agents that
// disconnected (revoked, or tokens expired) while the server was down, then keep checking.
const SWEEP_EVERY_MS = 60_000
function runSweep() {
  try {
    const { expired, purged } = sweep()
    if (expired.length || purged) console.log(`Disconnected ${expired.length} expired connection(s); deleted ${purged} message(s) no agent can see`)
  } catch (err) {
    console.error('Sweep failed (will retry next minute):', err)
  }
}
runSweep()
setInterval(runSweep, SWEEP_EVERY_MS)

startServer()
console.log(`MCP server: ${MCP_URL}  (listening on ${HOST}:${PORT}, public URL ${PUBLIC_URL})`)
restartWhatsApp()
