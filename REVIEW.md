# Review findings (2026-12-08)

Merged from six independent reviews of `grant-scoped-storage`: ingestion and identity logic, security, data lifecycle and privacy, MCP tools and webhooks, Baileys reliability and ban risk, and ops and tests. Items found by more than one reviewer are marked 📄.

`[x]` means fixed in the working tree and deployed. `[ ]` is still open: either a design decision or bigger work.

**Fixed on 2026-12-08** (all deployed; 99 tests pass, including a randomized-order run). Regression tests are in `test/review-fixes.test.ts`; each one failed before its fix. Also fixed, though not listed below: after a purge, the WAL checkpoint is retried when a reader blocked it, and runs for deleted poll votes too. Also not listed: revoke, remove-chat and sweep each run in a single transaction. The 401 fix and the systemd start limits have no automated test: they were checked by reading the code and by restarting the service.

## P0: security, privacy, data at risk

- [x] **`getMessage` can re-send received messages as yours.** 📄 Baileys advisory GHSA-mchp-4q3r-rw7m. A retry receipt makes Baileys relay whatever `getMessage` returns, and `lookupMessage` looked up by id across all chats. Fix: for `key.fromMe` return only own messages, always scoped to the key's chat.
- [ ] **Deleted or edited messages leak.** 📄
  - [x] A message deleted or edited before its chat was granted is kept in the in-memory `latest` map and stored as live content on grant. Drop the entry on delete or edit.
  - [x] After a delete in a granted chat, `text`, `raw` and the media columns stay, so `get_media` and `reply_to` still work. Make the row a tombstone.
  - [ ] Disappearing and view-once messages are kept past their timer. Store an expiry and purge in the sweep.
- [x] **Edits are not checked against the original sender.** 📄 Any chat member can rewrite another member's stored message. Require the editor to match `sender_id` / `from_me`. Revokes are left as they are in groups, because admins can delete others' messages.
- [x] **Tests can open the production database.** Without the preload, `DATA_DIR` defaults to `./data`, which is the live database. Guard the test helpers.
  - [ ] Deploy from a separate checkout or worktree with an absolute `DATA_DIR` outside the repo, and keep the unit files in `deploy/`.
- [ ] **Webhooks** 📄
  - [x] Queued events are delivered after unsubscribe, revoke or disable. Check permission before every attempt.
  - [ ] The per-subscription queue is unbounded, and retries block the head of the line. Cap the queue. *Partly done: capped at 500 waiting events (`WEBHOOK_MAX_QUEUED`); retries still block the head of the line.*
  - [x] `checkUrl` uses a hostname regex, so `http://100.64.evil.com` passes. Check IPs numerically.
  - [ ] Agents can point webhooks at LAN, loopback or tailnet https addresses and read `ping` / `last_error` as a port scanner. Resolve the host, block private addresses unless explicitly local, and return only `delivered` / `failed`.
  - [ ] An agent can subscribe a chat to any URL without owner approval: a prompt-injection exfiltration channel. Consider owner approval in `/admin`, or a consent checkbox.
  - [ ] Disabling is count-based and permanent: a quiet chat with a dead URL never disables, and a busy one disables after a short outage. Pause with backoff, disable on time spent failing, and allow re-enable.
  - [ ] The same chat and URL subscribed twice delivers twice. Upsert on `(grant, chat, url)`.
- [ ] **Owner check** 📄
  - [x] Fails open when `ADMIN_LOGINS` is unset. Refuse to start with an https `PUBLIC_URL` and no `ADMIN_LOGINS`.
  - [x] No `Host` check, so DNS rebinding from a browser on this machine reaches `/admin`, which trusts the header from any loopback client. Reject unexpected `Host` values.
  - [x] `sameOrigin` accepts an origin built from the request's own `Host`, and a content type that merely contains `application/json`. Compare only against `PUBLIC_URL` and check the exact type.
  - [ ] Any local process can still forge `Tailscale-User-Login`. Consider a unix socket for `tailscale serve`, or an owner cookie minted from a one-time link.
  - [ ] Consent phishing: open `/register`, the client name is self-declared, and the redirect destination is never shown. Show the redirect host and the registrant's Tailscale login, or restrict `/register`.
  - [ ] Pre-consent errors 302 to the registered URI (open redirect). Render an error page instead.
- [ ] **Crash loops become WhatsApp logins.** 📄 *(3 of 4 done)*
  - [x] Unhandled rejections and listener throws exit Bun (`startWhatsApp`, `setTimeout(startWhatsApp)`, `runSweep`, the async `connection.update` handler). Add a process-level handler plus try/catch.
  - [x] SQLite `busy_timeout` is 0, so the `grants` CLI and the server lock each other out: a message is dropped and the sweep throws. Set a busy timeout and wrap revoke, remove-chat and sweep in transactions.
  - [x] The systemd unit has no start limit. Add `StartLimitBurst`, `RestartSteps` and `RestartMaxDelaySec`.
  - [ ] Persist the stop reason and the last-attempt time, so a restart honours backoff and `stopped`.
- [ ] **Ban signals ignored.**
  - [x] 402 (temporary ban), 406 (banned), 405 (client outdated) and 409 (bad user agent) are retried forever. Treat them as stop states.
  - [x] 401 does `rm -rf` on the auth directory, losing the evidence. Move it aside instead.
  - [x] `reachoutTimeLock` and 463 are ignored, so agents can retry and worsen a restriction. Block sends until it expires and show it in `/health`.
  - [ ] There is no cap on repeated 515 restarts, and unpaired sessions retry registration indefinitely after a non-QR close.

## P1: history and votes correctness

- [ ] **Baileys drops history it has already delivered on the same socket** (the `historyCache` in its event buffer). Re-granting a chat, or approving chats right after pairing, fetches nothing and the chat is wrongly marked exhausted. Process on-demand syncs ourselves: `shouldSyncHistoryMessage` false for ON_DEMAND, plus `downloadAndProcessHistorySyncNotification`.
- [ ] Any on-demand reply is credited to the request in flight, even a late reply for another chat. Correlate replies with requests (request id vs `peerDataRequestSessionId`), or accept only replies with messages for that chat.
- [ ] "No more history" is in memory only, with a 30-minute TTL. Persist it. *Seen in practice, Dec 8-28: 79 of 80 history requests re-asked for one chat from the same message and added nothing.*
- [ ] History requests fire on every `open`, before catch-up finishes, and an offline phone blocks the queue for 15 s per chat. Start after catch-up and stop after the first unanswered request.
- [ ] **Votes**
  - [ ] Two votes in one event-buffer flush: the second `pollUpdates` replaces the first.
  - [ ] Poll and vote in the same flush: the vote is attached to the upserted poll and ignored.
  - [ ] Votes on polls from history (`msg.pollUpdates`) are ignored.
  - [x] The @lid→phone merge keeps the older vote. Keep the newer one.
- [ ] **@lid identity**
  - [ ] `lidPnMappings` never reaches `storeHistory`. Learn `(c.id, c.lid)` from contacts and `(c.id, c.lidJid)` from chats, and fall back to `signalRepository.lidMapping`. *Partly done: both pairs are now learned from history; the `signalRepository` fallback is still open.*
  - [ ] `addAlias` does not carry the history anchor, and the in-memory maps stay keyed by the LID.
  - [x] Register our own lid→pn from `sock.user`, and refuse an alias that maps our LID to someone else.
  - [ ] Tagged JIDs (`mentions`) are not canonicalised or rewritten by `addAlias`.
  - [ ] MCP tools reject a LID `chat_id` after it has been merged into the phone chat. Resolve it through `pnForLid`.
- [ ] **Events**
  - [x] Webhooks skip messages delivered after a disconnect of more than 2 minutes (Baileys tags the backlog `append`). Announce every newly stored upsert.
  - [x] One "delete for everyone" produces two `delete` events. Announce only when the row actually flips to deleted.
  - [ ] Offline catch-up stalls after 100 pending stanzas (Baileys #2954) while `/health` stays green. Watch `receivedPendingNotifications`. *The stall was fixed upstream (#2926), after 7.1.1; we now run 7.3.1. `/health` still doesn't watch it.*
- [ ] Edits update only `text`, so a cancelled event or an edited poll keeps the old definition, and encrypted edits (`messages.update` with `editedMessage`) are ignored.
- [ ] Re-consent does not replace an earlier grant of the same client: the old chats and tokens stay live for up to 30 days.
- [x] `/revoke` without `client_id` returns 200 and does nothing. Public clients may omit it.
- [ ] Under Bun, a stalled WebSocket upgrade never times out. Add a connect watchdog of about 45 s.
- [ ] `fetchLatestBaileysVersion` never throws and returns the repo's version, not the live one, so it currently changes nothing. Use the bundled version, and re-resolve only on 405.
- [ ] A new socket on every reconnect throws away `msgRetryCounterCache`, `userDevicesCache` and the unflushed event buffer. Hoist the caches and add `cachedGroupMetadata`.
- [x] A group renamed later keeps its old name, because history `contacts` include groups and `saved_name` wins. Skip non-user JIDs in the contact handlers.
- [x] A business posting in a group creates a phantom DM chat (`markBusiness` inserts). Make it update-only.

## P2: API, ops, tests

- [ ] **`get_messages` output size**
  - [ ] A 500-message page is about 35–45k tokens. Use compact output, put `chat_id` once, drop the repeated hints, and cap at 200.
  - [ ] Optional `format: "transcript"`.
- [ ] `after` is strict and second-granular, so it loses messages that share a second. Add an `after` cursor (`next_after`).
- [ ] `has_more` stays true forever when the phone is unreachable. Split "more stored" from phone status.
- [ ] One phone request per call, sized `limit - rows`. Request 50 and loop within the time budget.
- [ ] Messages in the same second are ordered by random id. Store an arrival sequence.
- [ ] Search folds case for ASCII only and is a single exact phrase, with no paging. Use FTS5 (`unicode61`), add sender/date filters, and return the same envelope as `get_messages`.
- [ ] **`send_message` validation:**
  - [ ] Data-URI prefixes in `data_base64`.
  - [ ] File type not matching `kind`.
  - [ ] Voice note without OGG.
  - [ ] Caption on audio or sticker silently dropped.
  - [ ] Phone of `------`.
  - [ ] Whitespace-only text.
  - [ ] `id: null` reported as success.
- [ ] Media download happens before the send rate limit is checked.
- [ ] The rate limiter is in memory and resets on restart.
- [ ] **Agent-facing additions:**
  - [ ] Reactions folded into their target, plus sending reactions.
  - [ ] `get_message` / `around`.
  - [ ] Group participants (`get_chat`).
  - [ ] `sender_id` and `from_me`, and `deleted: true`.
  - [ ] Location and contact fields on read.
  - [ ] Inline quoted message.
  - [ ] `get_updates` with a persisted event log and `seq` on webhooks.
  - [ ] Server `instructions`.
  - [ ] `outputSchema`.
  - [ ] `idempotency_key` on `send_message`.
  - [ ] `retry_after_seconds` on rate-limit errors.
  - [ ] `subscribe_chat` with an `events` filter and multiple chats.
- [x] `subscribe_chat` defaults to `destructiveHint` and is available to read-only grants. Set `destructiveHint: false`.
- [x] Bun's development error page (stack, source paths) is served on handler errors. Set `development: false` and add an `error` handler.
- [ ] **Logging**
  - [x] An unknown `LOG_LEVEL` means trace.
  - [ ] No timestamps.
  - [ ] Phone JIDs in logs.
  - [ ] No rotation. Move to journald.
  - [ ] No audit trail of grants, sends or webhooks.
  - [ ] `health.ts` copies log lines into `health.jsonl` and notifications.
- [ ] **Health check**
  - [x] Reports a logged-out account (`unlinked`/`qr`) as healthy even with live grants.
  - [ ] Always fails right after its own restart.
  - [ ] The log scan matches too few patterns.
  - [ ] Can be killed by its timeout before reporting.
  - [ ] Alerts only through desktop notifications.
  - [ ] No disk-space check.
- [ ] Migrations run unversioned at import, including full table scans. Use a `user_version` ladder.
- [x] No index on `messages(id)`, which every `getMessage` uses.
- [ ] **Tests**
  - [x] Order-dependent: re-attaching the shared fake socket triples its listeners.
  - [ ] Fixed sleeps.
  - [x] Random port without a check. *Now an OS-assigned free port.*
  - [ ] Temp directories never cleaned up.
  - [ ] Tests not typechecked.
- [ ] 22 of 30 security mutants survived. Add tests for:
  - [ ] OAuth negative paths and refresh.
  - [ ] Token expiry.
  - [ ] CSRF.
  - [ ] Backoff and fatal codes.
  - [ ] `/health` invariants.
  - [ ] A migration from an old schema.
- [x] Data files are world-readable (`whatsapp.db` 644, `creds.json` 664, `data/` 775). Use umask 077.
- [ ] **Refactor**
  - [ ] Split `whatsapp.ts` (900+ lines).
  - [ ] `db.ts` without import side effects.
  - [ ] One validated config module.
  - [ ] One structured logger.
  - [ ] Delete the dead `sendText` and the unused `tailnet?` option.
- [ ] **Docs**
  - [x] README says the sweep runs every 10 minutes (it is every minute).
  - [x] README says "there is no password".
  - [x] `.env.example` lacks `ADMIN_LOGINS`.
  - [ ] `bun.lock` names the workspace `chat-server`.
- [ ] **Privacy expectations to decide**
  - [ ] Agents see your address-book names for other people.
  - [ ] The consent page doesn't say that granting shares past history.
  - [ ] 30-day idle tokens.
  - [ ] No per-chat age or size cap.
  - [ ] Metadata (contacts, anchors, grant history) is kept forever.
