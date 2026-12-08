// Runs before any test imports src/: point the server at a throwaway data dir and a free port, and make
// history requests fast so tests don't wait on production pacing.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Ask the OS for a free port (bind to 0, read it, release it) instead of guessing one: a guessed port can collide
// with another `bun test` running on this machine. The server needs it before src/config.ts is imported.
const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
const port = probe.port
probe.stop(true)
process.env.DATA_DIR = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'chat-mcp-test-'))
process.env.PORT = String(port)
process.env.PUBLIC_URL = `http://localhost:${port}`
process.env.HISTORY_REQUEST_GAP_MS = '5'
process.env.HISTORY_REPLY_WAIT_MS = '400'
process.env.HISTORY_SETTLE_MS = '30'
process.env.TOOL_FETCH_WAIT_MS = '1500'
process.env.LOG_LEVEL = 'error'
process.env.WEBHOOK_RETRY_DELAYS_MS = '20,40'
process.env.WEBHOOK_MAX_FAILURES = '3'
process.env.WEBHOOK_TIMEOUT_MS = '1000'
delete process.env.ADMIN_LOGINS // .env sets it for the deployed server; tests turn it on explicitly
