import { displayName, pollVotes, type MessageRow } from './db'
import { eventDefinition, mediaKind, pollDefinition } from './whatsapp'

export const iso = (ts: number) => new Date(ts * 1000).toISOString()
export const toTs = (s?: string) => (s ? Math.floor(new Date(s).getTime() / 1000) : undefined)

/** A stored message as agents see it (tool results and webhook payloads). */
export function formatMessage(m: MessageRow) {
  return {
    id: m.id,
    chat_id: m.chat_id,
    time: iso(m.ts),
    sender: m.sender,
    type: m.type?.startsWith('pollCreation') ? 'poll' : m.type,
    text: m.deleted ? '[deleted]' : m.text,
    ...(m.quoted_id ? { reply_to: m.quoted_id } : {}),
    // Who was tagged: `id` is what send_message's `mentions` takes to tag the same person.
    ...(m.mentions ? { mentions: (JSON.parse(m.mentions) as string[]).map(id => ({ id, name: displayName(id) })) } : {}),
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
    ...((m.type === 'poll' || m.type?.startsWith('pollCreation')) && !m.deleted ? { poll: pollTally(m.chat_id, m.id) } : {}),
    ...(m.type === 'event' && !m.deleted ? { event: eventTally(m.chat_id, m.id) } : {}),
  }
}

/** The poll's options with each one's current votes (a voter's latest vote counts; an empty vote withdraws). */
export function pollTally(chatId: string, pollId: string) {
  const def = pollDefinition(chatId, pollId)
  if (!def) return null
  const votes = pollVotes(chatId, pollId).map(v => ({ voter: v.voter, voter_id: v.voter_id, options: JSON.parse(v.options) as string[] }))
  return {
    question: def.question,
    selectable_count: def.selectable, // 0 means any number
    options: def.options.map(name => {
      const voters = votes.filter(v => v.options.includes(name)).map(v => v.voter)
      return { name, votes: voters.length, voters }
    }),
    voters: votes.filter(v => v.options.length).length,
  }
}

/** An event invitation with who answered going / maybe / not going (latest answer per person). */
export function eventTally(chatId: string, eventId: string) {
  const def = eventDefinition(chatId, eventId)
  if (!def) return null
  const answers = pollVotes(chatId, eventId).map(v => ({ voter: v.voter, answer: (JSON.parse(v.options) as string[])[0] }))
  const who = (a: string) => answers.filter(x => x.answer === a).map(x => x.voter)
  return {
    name: def.name,
    ...(def.description ? { description: def.description } : {}),
    ...(def.start ? { start: iso(def.start) } : {}),
    ...(def.end ? { end: iso(def.end) } : {}),
    ...(def.location ? { location: def.location } : {}),
    ...(def.cancelled ? { cancelled: true } : {}),
    responses: { going: who('going'), maybe: who('maybe'), not_going: who('not_going') },
  }
}
