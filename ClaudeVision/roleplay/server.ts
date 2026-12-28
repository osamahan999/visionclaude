/**
 * Private role play in a browser. Runs next to the model and answers on this machine only;
 * the PC reaches it through an SSH tunnel (start-roleplay.cmd), which also lets the browser use its mic.
 *
 * Nothing said here may leave the house or be logged.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { streamReply, loadLocalModel, writeHandoff, LOCAL_MODEL, type LocalMessage } from '../channel/local'
import { transcribe, warmUpSpeech, MAX_AUDIO_BYTES } from '../channel/speech'

const PORT = Number(process.env.ROLEPLAY_PORT ?? 8790)
const FOLDER = process.env.ROLEPLAY_DIR ?? join(homedir(), '.local', 'share', 'roleplay')
const FILE = join(FOLDER, 'chats.json')
const GLASSES_PERSONALITY = join(homedir(), '.claude', 'channels', 'visionclaude', 'local-personality.txt')
const VOICE_URL = process.env.ROLEPLAY_VOICE_URL ?? 'http://127.0.0.1:18791/tts'
const SOUNDS = 'Your words are spoken by a voice that can also make sounds. Where one comes naturally, write it in square brackets: [laughs], [chuckles], [sighs], [gasps], [groans], [coughs], [sniffles] or [yawns]. Spell out other sounds the way a person makes them, like "Mmm", "Ugh" or "Aah!". Most replies need one or none.'
const MAX_PERSONALITY_CHARACTERS = 8000
const HANDOFF_AFTER = 60
const HANDOFF_KEEPS = 16
const QUIET_BEFORE_HANDOFF_MS = 20_000 // the model does one thing at a time, and notes take it a minute

type Message = { role: 'user' | 'assistant'; content: string }
/** `handoff` holds the model's notes on the first `count` messages. */
type Chat = { id: string; title: string; personality: string; character: string; updatedAt: string; messages: Message[]; handoff?: { text: string; count: number } }

mkdirSync(FOLDER, { recursive: true, mode: 0o700 })
const store: { personality: string; chats: Chat[] } = existsSync(FILE)
  ? JSON.parse(readFileSync(FILE, 'utf8'))
  : { personality: existsSync(GLASSES_PERSONALITY) ? readFileSync(GLASSES_PERSONALITY, 'utf8') : '', chats: [] }
const replying = new Map<string, AbortController>()
let handingOff: { timer?: Timer; stop: AbortController } | undefined

function save() {
  writeFileSync(`${FILE}.new`, JSON.stringify(store), { mode: 0o600 })
  renameSync(`${FILE}.new`, FILE)
}

const list = () => store.chats
  .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))

function timeFor(chat: Chat): string {
  const now = new Date().toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  const hours = chat.messages.length > 1 ? (Date.now() - Date.parse(chat.updatedAt)) / 3_600_000 : 0
  const away = hours >= 36 ? `${Math.round(hours / 24)} days` : hours >= 1.5 ? `${Math.round(hours)} hours` : ''
  return `For the user it is ${now}.${away && ` You last spoke ${away} ago; you have lived that time too, unless the story says otherwise.`} Mention this only if it matters.`
}

async function* reply(chat: Chat, aloud: boolean): AsyncGenerator<string> {
  stopHandoff()
  replying.get(chat.id)?.abort()
  const request = new AbortController()
  replying.set(chat.id, request)
  const started = Date.now()
  try {
    const history: LocalMessage[] = chat.messages.slice(chat.handoff?.count ?? 0)
    let text = ''
    for await (const piece of streamReply({
      personality: chat.personality,
      isNewCharacter: chat.character !== chat.personality,
      voice: aloud ? SOUNDS : '',
      handoff: chat.handoff?.text ?? '',
      time: timeFor(chat),
    }, history, request.signal)) {
      text += piece
      yield piece
    }
    request.signal.throwIfAborted()
    if (!text.trim()) throw new Error('empty answer')
    chat.messages.push({ role: 'assistant', content: text.trim() })
    chat.updatedAt = new Date().toISOString()
    save()
    console.log(`answered in ${Date.now() - started}ms`)
    planHandoff(chat)
  } finally {
    request.abort()
    if (replying.get(chat.id) === request) replying.delete(chat.id)
  }
}

/** Replace all but the last messages by the model's notes, so that it does not start to copy itself. */
function planHandoff(chat: Chat) {
  if (chat.messages.length - (chat.handoff?.count ?? 0) < HANDOFF_AFTER) return
  const stop = new AbortController()
  handingOff = { stop, timer: setTimeout(() => void handOff(chat, stop.signal), QUIET_BEFORE_HANDOFF_MS) }
}

function stopHandoff() {
  clearTimeout(handingOff?.timer)
  handingOff?.stop.abort()
  handingOff = undefined
}

async function handOff(chat: Chat, signal: AbortSignal) {
  const from = chat.handoff?.count ?? 0
  try {
    const count = chat.messages.length - HANDOFF_KEEPS
    const covered = chat.messages.slice(from, count)
    const text = await writeHandoff(chat.personality, chat.handoff?.text ?? '', covered, signal)
    // Messages taken back meanwhile would still be in the notes
    if (!text || covered.some((message, i) => chat.messages[from + i] !== message)) return
    chat.handoff = { text, count }
    chat.character = chat.personality
    save()
    console.log('handoff written')
  } catch (error) {
    console.log(`no handoff (${error instanceof Error ? error.name : 'error'})`) // planned again after the next reply
  }
}

/** Forget the messages from `count` on, and notes that cover any of them. */
function takeBack(chat: Chat, count: number) {
  replying.get(chat.id)?.abort()
  chat.messages.length = count
  if (chat.handoff && chat.handoff.count > count) delete chat.handoff
}

const page = Bun.file(join(import.meta.dir, 'index.html'))
const found = (id: string) => store.chats.find(chat => chat.id === id)
const missing = () => Response.json({ error: 'This chat no longer exists.' }, { status: 404 })

/** The reply as it is written. A failure before the first word is an error, a later one cuts the stream. */
async function answer(chat: Chat, aloud: boolean): Promise<Response> {
  const pieces = reply(chat, aloud)
  const first = await pieces.next().catch(() => undefined)
  if (!first || first.done) return Response.json({ error: 'The model did not answer. Try again.' }, { status: 502 })
  return new Response(async function* () {
    yield first.value
    yield* pieces
  }(), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
}

Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  idleTimeout: 255,
  maxRequestBodySize: MAX_AUDIO_BYTES,
  async fetch(req) {
    const url = new URL(req.url)
    // Another website open in the same browser must not reach this
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return new Response('no', { status: 403 })
    const origin = req.headers.get('origin')
    if (origin && origin !== url.origin) return new Response('no', { status: 403 })
    if (req.method === 'POST' && !origin) return new Response('no', { status: 403 })

    const [, area, id = '', action = ''] = url.pathname.split('/')
    if (req.method === 'GET') {
      if (!area) {
        loadLocalModel()
        warmUpSpeech()
        void fetch(new URL('/health', VOICE_URL)).catch(() => {})
        return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
      }
      if (area === 'chats' && !id) return Response.json({ chats: list(), personality: store.personality, model: LOCAL_MODEL })
      const chat = area === 'chats' && found(id)
      return chat ? Response.json(chat) : missing()
    }
    if (req.method !== 'POST') return new Response('no', { status: 405 })

    if (area === 'transcribe') {
      const text = await transcribe(Buffer.from(await req.arrayBuffer()), found(id)?.personality ?? '', req.signal)
      return text === null ? Response.json({ error: 'Your voice could not be written down. Try again.' }, { status: 502 }) : Response.json({ text })
    }
    const body = await req.json().catch(() => ({})) as { text?: string; aloud?: boolean }
    const text = typeof body.text === 'string' ? body.text.trim() : ''

    if (area === 'voice') {
      const spoken = text.replace(/\[[^\]]*\]\s*/g, '')
      return fetch(VOICE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: spoken }), signal: req.signal })
        .catch(() => Response.json({ error: 'The voice is not running.' }, { status: 502 }))
    }
    if (area !== 'chats') return missing()

    if (!id) {
      const personality = (text || store.personality).slice(0, MAX_PERSONALITY_CHARACTERS)
      const chat: Chat = { id: crypto.randomUUID(), title: 'New chat', personality, character: personality, updatedAt: new Date().toISOString(), messages: [] }
      store.chats.push(chat)
      save()
      return Response.json(chat)
    }
    const chat = found(id)
    if (!chat) return missing()

    if (action === 'say' && text) {
      if (!chat.messages.length) chat.title = text.slice(0, 48)
      chat.messages.push({ role: 'user', content: text })
      save()
      return answer(chat, body.aloud === true)
    }
    if (action === 'again') {
      const last = chat.messages.findLastIndex(message => message.role === 'user')
      if (last < 0) return missing()
      takeBack(chat, last + 1)
      return answer(chat, body.aloud === true)
    }
    if (action === 'undo') {
      const last = chat.messages.findLastIndex(message => message.role === 'user')
      const said = chat.messages[last]?.content ?? ''
      if (last >= 0) takeBack(chat, last)
      save()
      return Response.json({ chat, said })
    }
    if (action === 'personality') {
      chat.personality = store.personality = text.slice(0, MAX_PERSONALITY_CHARACTERS)
      if (!chat.messages.length) chat.character = chat.personality
      save()
      return Response.json({ ok: true })
    }
    if (action === 'delete') {
      replying.get(id)?.abort()
      store.chats = store.chats.filter(other => other !== chat)
      save()
      return Response.json({ ok: true })
    }
    return missing()
  },
})

console.log(`role play on http://127.0.0.1:${PORT} with ${LOCAL_MODEL}`)
