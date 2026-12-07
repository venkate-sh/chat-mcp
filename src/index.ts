import { HOST, MCP_URL, PORT, PUBLIC_URL } from './config'
import { sweep } from './db'
import { startServer } from './server'
import { startWhatsApp } from './whatsapp'

// Messages are only kept while an agent is connected to their chat. Drop anything left over from agents that
// disconnected (revoked, or tokens expired) while the server was down, then keep checking.
const SWEEP_EVERY_MS = 10 * 60_000
function runSweep() {
  const { expired, purged } = sweep()
  if (expired.length || purged) console.log(`Disconnected ${expired.length} expired connection(s); deleted ${purged} message(s) no agent can see`)
}
runSweep()
setInterval(runSweep, SWEEP_EVERY_MS)

startServer()
console.log(`MCP server: ${MCP_URL}  (listening on ${HOST}:${PORT}, public URL ${PUBLIC_URL})`)
startWhatsApp()
