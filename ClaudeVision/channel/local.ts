/**
 * Private conversations with a model on this machine.
 *
 * Nothing said here may leave the house: the model server must be on this machine, photos
 * are only ever held in memory, and what is said is never logged.
 */

import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const URL_BASE = process.env.VISIONCLAUDE_LOCAL_URL ?? 'http://127.0.0.1:8080/v1'
const KEY_FILE = process.env.VISIONCLAUDE_LOCAL_KEY_FILE ?? join(homedir(), 'models', 'llama-api-key')
export const LOCAL_MODEL = process.env.VISIONCLAUDE_LOCAL_MODEL ?? 'qwen3.6-35b-a3b-abliterated'
const MAX_HISTORY_CHARACTERS = 40_000
const TIMEOUT_MS = 180_000 // the model may have to be loaded first

const PROMPT = 'You are talking with the user through their smart glasses. What you write is read aloud, so use plain spoken sentences without markdown, lists or emoji. Keep answers short, one to three sentences, unless the user wants more. Their words come from speech recognition and may be slightly garbled; answer the likely meaning. When they ask you to look at something, a photo is taken through their glasses and you see it here; they can also send one with the photo button. Describe only what is in a photo you can see here, never an imagined one. When you have a photo, read every label and detail in it. You cannot search the web or do anything else outside this conversation, so say so if asked.'

/** Who the model is comes first; how to answer comes last, so that it still holds in character. */
function systemPrompt(personality: string, voice: string, handoff: string): string {
  const earlier = handoff && `Notes on the conversation so far. The messages below continue from here; never mention the notes:\n${handoff}`
  const howToAnswer = [PROMPT, voice, earlier].filter(Boolean).join('\n\n')
  if (!personality) return howToAnswer
  return `This is who you are. It was written by the user, so "you" in it is you:\n${personality}\n\nBe this character in every reply, whatever the subject, without announcing or explaining it. Do not fall back to the voice of a general assistant.\n\n${howToAnswer}`
}

/** A long chat makes the model copy itself, so older messages are replaced by notes about them. */
export const HANDOFF_AFTER = 36
export const HANDOFF_KEEPS = 6

const HANDOFF = `You keep the notes for a long conversation between a user and a character. The character will continue from your notes alone, without the old messages. Write them in plain text under these headings, in at most 350 words:
Facts: what is known about the user and the character, names, places and things agreed on.
What happened: the course of the conversation in order, briefly.
Now: where they are, what is going on, the mood between them, and anything unfinished or promised.
The user wants: how the user likes it to go, and anything they asked for or complained about.
Worn out: words, jokes, gestures, openings and topics the character has used again and again, as a short list to avoid from now on.
If there are earlier notes, merge them in and keep everything that still matters. Record only what was said. Write nothing but the notes.`

/** Notes that replace `history` (and the notes before it). They stay on this machine like the messages. */
export async function writeHandoff(personality: string, previous: string, history: LocalMessage[], signal: AbortSignal): Promise<string> {
  const lines = history.map(m => m.photo ? '(The user showed a photo.)' : `${m.role === 'user' ? 'User' : 'Character'}: ${m.content}`)
  const question = [
    personality && `The character:\n${personality}`,
    previous && `Earlier notes:\n${previous}`,
    `The messages:\n${lines.join('\n').slice(-MAX_HISTORY_CHARACTERS)}`,
  ].filter(Boolean).join('\n\n')
  return complete([
    { role: 'system', content: [{ type: 'text', text: HANDOFF }] },
    { role: 'user', content: [{ type: 'text', text: question }] },
  ], 900, signal, { temperature: 0.3 })
}

// Penalize saying again what is anywhere in the recent conversation, not only in this reply
const VARIED = { temperature: 0.9, min_p: 0.05, top_p: 1, dry_multiplier: 0.6, dry_base: 1.75, dry_allowed_length: 3, dry_penalty_last_n: 4096 }

/** Said just before the user's latest message, so that message is still the last thing the model reads. */
function direction(history: LocalMessage[]): string {
  const openings = history.filter(m => m.role === 'assistant').slice(-5).map(m => `"${m.content.replace(/\[[^\]]*\]\s*/g, '').split(/\s+/).slice(0, 5).join(' ')}"`)
  return [
    'React to exactly what the user says next, with an opinion, a feeling, an answer or something that happens because of it. If they give, tell, ask or do something, deal with that thing.',
    'Your character shows in how you talk, not in naming your traits, surroundings or habits again. Mention those only when they matter to what was said. Do not report what you are or were doing, unless asked.',
    'Vary the length between one and four sentences, and do not get shorter as the conversation goes on. Often give the user something to react to: a question, a tease, a surprise, a plan. Remember what they told and gave you.',
    openings.length && `Your last replies began ${openings.join(', ')}. Begin and build this one differently.`,
  ].filter(Boolean).join('\n')
}

const PHOTO_CHECK = `The user wears smart glasses with a camera and talks to an assistant. Decide whether the assistant must take a new photo through the glasses before it can answer the latest message.
true: they want the assistant to take or send a photo or picture, however they put it, even in the middle of a story ("can you take a photo", "send a photo", "take another one"), or ask it to look at, see, read, identify, judge or check something physical in front of them ("look at this", "what is this", "can you see this", "read this label", "does this look done").
false: everything else, such as general questions, chat, "this" or "that" meaning something said in the conversation, asking whether they themselves can send a photo ("can I send you a photo"), and questions that the photo already in view answers. Also false: role play. The assistant may be playing a character. When they ask to see, look at or be shown something of the character's (its body, clothes, home or surroundings), ask what the character itself sees, or look at something in the story ("can I see your room", "look at that ship", "what is behind the door"), it is not in front of the camera.`

const YES_NO = {
  type: 'json_schema',
  json_schema: { name: 'photo', strict: true, schema: { type: 'object', properties: { photo: { type: 'boolean' } }, required: ['photo'], additionalProperties: false } },
}

/** A `photo` was taken at this point: the picture itself, or 'gone' once it has left memory. */
export type LocalMessage = { role: 'user' | 'assistant'; content: string; photo?: Buffer | 'gone' }
type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
type Turn = { role: string; content: Part[] }

/** Refuse to send private words to any other machine, whatever the settings say. */
function onThisMachine(): string {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(URL_BASE).hostname)) throw new Error('the local model must run on this machine')
  return URL_BASE
}

async function complete(messages: Turn[], maxTokens: number, signal: AbortSignal, extra: object = {}): Promise<string> {
  let key = ''
  try { key = readFileSync(KEY_FILE, 'utf8').trim() } catch {}
  const resp = await fetch(`${onThisMachine()}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: LOCAL_MODEL, messages, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false }, ...extra }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  })
  if (!resp.ok) throw new Error(`model server status ${resp.status}`)
  const body = await resp.json() as { choices?: { message?: { content?: string | null } }[] }
  return (body.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()
}

/** The photo as the model gets it, made smaller when it is very large. Never touches the disk. */
function photoPart(photo: Buffer): Part {
  const small = Bun.spawnSync(['magick', '-define', 'jpeg:size=3136x3136', 'jpeg:-', '-auto-orient', '-resize', '1568x1568>', '-quality', '90', 'jpeg:-'], {
    stdin: photo,
    stderr: 'ignore',
    // Without these it may spill a large picture to a file; now it fails instead and the original is used
    env: { ...process.env, MAGICK_DISK_LIMIT: '0', MAGICK_MAP_LIMIT: '0', MAGICK_TMPDIR: '/dev/shm' },
  })
  const bytes = small.exitCode === 0 && small.stdout.length ? small.stdout : photo
  return { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}` } }
}

function toTurns(history: LocalMessage[]): Turn[] {
  let size = 0
  let start = history.length
  while (start > 0 && size + history[start - 1]!.content.length <= MAX_HISTORY_CHARACTERS) size += history[--start]!.content.length
  const recent = history.slice(Math.min(start, history.length - 1))
  const lastPhoto = recent.findLastIndex(m => m.photo && m.photo !== 'gone')
  // The model's template wants turns to alternate, starting with the user
  const turns: Turn[] = []
  recent.forEach((message, index) => {
    let parts: Part[] = [{ type: 'text', text: message.content }]
    if (message.photo) {
      parts = [{ type: 'text', text: index === lastPhoto ? 'The photo:' : '(There was a photo here. It is deleted, so you can no longer see it.)' }]
      if (index === lastPhoto && message.photo !== 'gone') parts.push(photoPart(message.photo))
    }
    const previous = turns.at(-1)
    if (previous?.role === message.role) previous.content.push(...parts)
    else if (previous || message.role === 'user') turns.push({ role: message.role, content: parts })
  })
  return turns
}

/** Asked apart from the conversation: in a long chat the model starts to pretend it took a photo. */
export async function needsPhoto(history: LocalMessage[], signal: AbortSignal): Promise<boolean> {
  const inView = history.some(m => m.photo && m.photo !== 'gone')
  const said = history.filter(m => m.role === 'user' && !m.photo).slice(-3).map(m => m.content.slice(-600))
  const latest = said.pop()
  if (!latest) return false
  const replied = history.findLast(m => m.role === 'assistant')?.content.slice(-600)
  const question = [
    said.length ? `Earlier messages from the user:\n${said.map(text => `- ${text}`).join('\n')}` : '',
    replied ? `The assistant's last reply: ${replied}` : '',
    inView ? 'A photo taken a moment ago is already in view.' : 'No photo is in view.',
    `Latest message: ${latest}`,
  ].filter(Boolean).join('\n\n')
  const answer = await complete([
    { role: 'system', content: [{ type: 'text', text: PHOTO_CHECK }] },
    { role: 'user', content: [{ type: 'text', text: question }] },
  ], 20, signal, { response_format: YES_NO, temperature: 0 })
  return (JSON.parse(answer) as { photo: boolean }).photo
}

/** `isNewCharacter`: some of the history was written before this personality was set. */
export type Character = { personality: string; isNewCharacter: boolean; voice: string; handoff: string }

/** `look` takes a photo, adds it to the conversation and returns it, or undefined without a camera. */
export async function localReply({ personality, isNewCharacter, voice, handoff }: Character, history: LocalMessage[], look: () => Promise<Buffer | undefined>, signal: AbortSignal): Promise<string> {
  const system: Turn = { role: 'system', content: [{ type: 'text', text: systemPrompt(personality, voice, handoff) }] }
  const answer = (messages: LocalMessage[], stop: AbortSignal) => {
    const turns = toTurns(messages)
    if (personality && isNewCharacter) turns.at(-1)?.content.push({ type: 'text', text: `(Not said by the user, a reminder of who you are now: ${personality}\nAnswer the message above as this character. If your earlier replies said you were anyone else, that was wrong.)` })
    const guide: Turn = { role: 'system', content: [{ type: 'text', text: direction(messages) }] }
    return complete([system, ...turns.slice(0, -1), guide, ...turns.slice(-1)], 1500, stop, VARIED)
  }
  if (history.at(-1)?.photo) return answer(history, signal) // sent with the photo button

  // Both at once, so the check costs no time when no photo is needed
  const withoutPhoto = new AbortController()
  const reply = answer(history, AbortSignal.any([signal, withoutPhoto.signal]))
  reply.catch(() => {})
  if (!await needsPhoto(history, signal).catch(() => false)) return reply
  withoutPhoto.abort()
  const photo = await look()
  if (!photo) return 'I could not get a photo. The camera is not connected or did not answer.'
  return answer([...history, { role: 'user', content: '', photo }], signal)
}

/** Have the model in memory before the first question. */
export function loadLocalModel() {
  void complete([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }], 1, new AbortController().signal).catch(() => {})
}
