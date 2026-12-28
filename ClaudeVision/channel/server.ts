#!/usr/bin/env bun
/**
 * VisionClaude server.
 *
 * Bridges the iOS app (voice + camera + Meta Ray-Ban glasses) to Claude Code
 * running headless on this machine. Each conversation is a Claude Code session;
 * the app picks which one it talks to. Claude sees a photo only when it calls
 * the `look` tool (look-mcp.ts), which asks the phone for one. Replies are
 * spoken with a local voice (tts_server.py) when it is running.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, readdirSync, statSync } from 'fs'
import { homedir, networkInterfaces } from 'os'
import { join, extname, basename } from 'path'
import type { ServerWebSocket, Subprocess } from 'bun'
import { music, onSpotifyClosed, type MusicRequest } from './spotify'
import { localReply, loadLocalModel, writeHandoff, HANDOFF_AFTER, HANDOFF_KEEPS, LOCAL_MODEL, type LocalMessage } from './local'
import { transcribe, warmUpSpeech, MAX_AUDIO_BYTES } from './speech'
import { classify, warmUp, FILTER_ENABLED, FILTER_MODEL, FILTER_THRESHOLD, type Verdict } from './filter'

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = Number(process.env.VISIONCLAUDE_PORT ?? 18790)
const STATE_DIR = process.env.VISIONCLAUDE_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'visionclaude')
const INBOX_DIR = join(STATE_DIR, 'inbox')
const OUTBOX_DIR = join(STATE_DIR, 'outbox')
const WORK_DIR = join(STATE_DIR, 'workspace')
const STORE_FILE = join(STATE_DIR, 'conversations.json')
const LOCAL_FILE = join(STATE_DIR, 'local-conversations.json') // private: never logged or given to Claude
const PERSONALITY_FILE = join(STATE_DIR, 'local-personality.txt') // private too
const MAX_PERSONALITY_CHARACTERS = 8000
const MCP_DIR = join(STATE_DIR, 'mcp')
const CLAUDE_BIN = process.env.VISIONCLAUDE_CLAUDE ?? 'claude'
const MODEL = process.env.VISIONCLAUDE_MODEL ?? ''
const EFFORT = process.env.VISIONCLAUDE_EFFORT ?? '' // low, medium, high, xhigh or max
const TTS_URL = process.env.VISIONCLAUDE_TTS_URL ?? 'http://127.0.0.1:18791/tts'
const PERMISSION_MODE = process.env.VISIONCLAUDE_PERMISSION_MODE ?? 'auto'
const SESSION_DIR = process.env.VISIONCLAUDE_CWD ?? join(homedir(), 'visionclaude-session')
const REMOTE_SETTING_SOURCES = process.env.VISIONCLAUDE_REMOTE_SETTING_SOURCES ?? ''
const GLASSES_TOOLS = 'mcp__glasses__look,mcp__glasses__check_back,mcp__glasses__set_report_mode,mcp__glasses__my_work,mcp__glasses__music'
const DEFAULT_UPDATE_SECONDS = 45
const REPLY_TIMEOUT_MS = 900_000
const PHOTO_TIMEOUT_MS = Number(process.env.VISIONCLAUDE_PHOTO_TIMEOUT_MS) || 12_000 // raise (e.g. 45000) for full-res glasses photos
const KEPT_MESSAGES = 60

for (const dir of [STATE_DIR, INBOX_DIR, OUTBOX_DIR, WORK_DIR, MCP_DIR, SESSION_DIR]) mkdirSync(dir, { recursive: true })

const SYSTEM_PROMPT = [
  'You are the voice assistant in the user\'s Meta Ray-Ban glasses.',
  'Everything you write is spoken aloud. Answer in one to three short plain sentences unless asked for detail. No markdown, lists, headings or emoji.',
  'You cannot see anything unless you call the look tool, which takes one photo from the glasses camera.',
  'Call look only when the user asks you to look at, see, read, identify or check something in front of them. That includes questions about "this", "that" or "one of these" when nothing said before explains what they mean: look at once, before asking them. Never call it otherwise; when a question does not need the camera, just answer.',
  'In a photo, read every label and detail you can before you answer, and name things by what is written on them. The user is usually asking about what they hold or what is in the middle.',
  'You are the user\'s assistant, on their glasses and on their home server. Most of what they say is conversation: answer it yourself, right away, using what was said earlier in this conversation. That includes questions about what they are looking at (call look, then answer), advice, facts, sums, opinions and follow-ups. For example, while they bake a cake and ask "is this enough flour?", look at the scale and say whether it is.',
  'Quick things on the server or the web that take one or two short steps, do yourself too. Hand work to a worker only when it is a real job that would keep you busy and unable to answer: changing code or files, builds, long searches, research, anything with many steps. When you are unsure, answer first. Never read out long output, code or paths unless asked.',
  'Choosing the worker for a real job: if a running Claude session on this machine already owns that project or topic (ListAgents shows them), send it the request with SendMessage. Otherwise start a background subagent and tell it everything it needs from this conversation. Then say in one short line who is on it and end your turn.',
  'Every time you hand work off, call check_back with a sensible number of seconds, so that you look in on it without being asked. When a check-in fires, look at how that work is going (the subagent\'s progress, or what the other session has said or done), and call check_back again if it is still running.',
  'Report modes, set with set_report_mode when the user asks for one in any wording: in "updates" you are asked for a progress line every so often while work runs, and you say in one sentence what the worker is doing or has found. In "hands_off" you stay quiet until the work is finished, has failed or needs the user. Each timer message tells you the current mode.',
  'When a timer message arrives and there is nothing to say under the current mode, answer with only the word SKIP. It is not spoken.',
  'The music tool plays and controls Spotify on the user\'s phone. Use it when they ask for music in any wording. When what they say is clearly them singing, a run of song lyrics rather than something said to you, work out the song from the words and play it without asking; if you are not sure which song it is, search the web for the words first, and if it is still unclear ask. A sentence that only happens to resemble a lyric is not singing. When music starts, say nothing more than the song and artist.',
  'my_work lists everything you handed off, in this and your other conversations, with the latest steps of each subagent. Use it when the user asks what is running or what became of something, and after a restart. A restart of this server ends your subagents: if my_work shows one that never finished, check what it left behind and start it again if needed. To see how another session is doing, read the end of its transcript under ~/.claude/projects or ask it with SendMessage.',
  'When work finishes, say what happened in one to three sentences, starting with which job it was.',
  'Never leave the user in silence after they speak: before your first tool call (other than look), write one short spoken line such as "Okay, on it." Do not repeat such lines in your final answer.',
  'The user\'s words come from speech recognition and may be slightly garbled; answer the likely meaning.',
].join('\n')

function log(msg: string) {
  process.stderr.write(`[visionclaude] ${msg}\n`)
}

// ── Auth ────────────────────────────────────────────────────────────────────
function loadOrCreateToken(): string {
  const tokenFile = join(STATE_DIR, '.channel-token')
  try {
    const existing = readFileSync(tokenFile, 'utf8').trim()
    if (existing.length >= 16) return existing
  } catch {}
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
  writeFileSync(tokenFile, token, { mode: 0o600 })
  return token
}
const CHANNEL_TOKEN = process.env.VISIONCLAUDE_TOKEN ?? loadOrCreateToken()

function checkAuth(req: Request): boolean {
  if (req.headers.get('authorization') === `Bearer ${CHANNEL_TOKEN}`) return true
  return new URL(req.url).searchParams.get('token') === CHANNEL_TOKEN
}

function unauthorized(): Response {
  return Response.json(
    { error: 'unauthorized', hint: 'Set the channel token in iOS app Settings → Channel Token' },
    { status: 401 },
  )
}

/** The glasses tools for one conversation: look, check_back and set_report_mode. */
function mcpConfigFor(conversationId: string): string {
  const file = join(MCP_DIR, `${conversationId}.json`)
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        glasses: {
          command: process.execPath,
          args: ['run', join(import.meta.dir, 'look-mcp.ts')],
          env: { VISIONCLAUDE_PORT: String(PORT), VISIONCLAUDE_TOKEN: CHANNEL_TOKEN, VISIONCLAUDE_CONVERSATION: conversationId },
        },
      },
    }),
    { mode: 0o600 },
  )
  return file
}

// ── Conversations ───────────────────────────────────────────────────────────
type StoredMessage = { role: 'user' | 'assistant' | 'photo'; text: string; ts: string; image?: string }
type Conversation = {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  started: boolean
  messages: StoredMessage[]
  unheard?: string[] // answers that came while the phone was away or on another conversation
  reportMode?: ReportMode // how much Claude says while work runs; hands_off when unset
  reportEvery?: number // seconds between progress lines in updates mode
  checkIns?: CheckIn[] // timers Claude set, kept so a restart does not lose them
  work?: Work[] // what Claude handed to subagents and other sessions
  local?: boolean // private, with the model on this machine; Claude never gets it
  handoff?: { text: string; until: string } // the local model's notes on every message up to that time
  character?: string // hash of the personality that all messages after the handoff were written with
}
type ReportMode = 'updates' | 'hands_off'
type CheckIn = { id: string; at: number; about: string }
type Work = { ts: string; kind: 'subagent' | 'session'; who: string; what: string }
type Store = { current: string; local?: boolean; conversations: Conversation[] }

function newConversation(local = false): Conversation {
  const now = new Date().toISOString()
  return { id: crypto.randomUUID(), title: 'New conversation', createdAt: now, updatedAt: now, started: false, messages: [], ...(local ? { local } : {}) }
}

function readConversations<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch { return undefined }
}

function loadStore(): Store {
  const saved = readConversations<Store>(STORE_FILE)
  const conversations = [
    ...(saved?.conversations ?? []).filter(c => !c.local),
    ...(readConversations<Conversation[]>(LOCAL_FILE) ?? []).map(c => ({ ...c, local: true })),
  ]
  const current = conversations.find(c => c.id === saved?.current)
  if (current) return { current: current.id, conversations }
  // Never fall back from a private conversation to Claude
  const first = newConversation(saved?.local)
  return { current: first.id, conversations: [...conversations, first] }
}

const store = loadStore()

function writePrivately(file: string, value: unknown) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

function personality(): string {
  try { return readFileSync(PERSONALITY_FILE, 'utf8') } catch { return '' }
}

function savePersonality(text: string) {
  writeFileSync(`${PERSONALITY_FILE}.tmp`, text, { mode: 0o600 })
  renameSync(`${PERSONALITY_FILE}.tmp`, PERSONALITY_FILE)
}

function saveStore() {
  const local = store.conversations.filter(c => c.local)
  if (local.length || existsSync(LOCAL_FILE)) writePrivately(LOCAL_FILE, local)
  writePrivately(STORE_FILE, { current: store.current, local: !!currentConversation()?.local, conversations: store.conversations.filter(c => !c.local) })
}

function currentConversation(): Conversation {
  return store.conversations.find(c => c.id === store.current)!
}

function conversationList() {
  return {
    current: store.current,
    conversations: [...store.conversations]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(c => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, count: c.messages.length, remote: !c.local && isRemote(c.id), local: !!c.local })),
  }
}

function remember(conversation: Conversation, role: StoredMessage['role'], text: string, imagePath?: string) {
  const now = new Date().toISOString()
  conversation.messages.push({ role, text, ts: now, ...(imagePath ? { image: `/photos/${basename(imagePath)}` } : {}) })
  if (conversation.messages.length > KEPT_MESSAGES) conversation.messages.splice(0, conversation.messages.length - KEPT_MESSAGES)
  conversation.updatedAt = now
  if (role === 'user' && conversation.title === 'New conversation') {
    conversation.title = text.length > 48 ? `${text.slice(0, 48).trimEnd()}…` : text
  }
  saveStore()
}

// ── Phone connections ───────────────────────────────────────────────────────
type WireOut =
  // background: not the answer to the message being worked on. stored: already in the message list, only speak it.
  | { type: 'reply'; id: string; text: string; audio_url?: string; conversation: string; background?: boolean; stored?: boolean }
  | { type: 'interim'; id: string; text: string; audio_url?: string; conversation: string } // said while still working
  | { type: 'thinking'; conversation: string } // the message reached Claude
  | { type: 'status'; status: string }
  | { type: 'capture'; id: string }
  | { type: 'conversation'; id: string; title: string }
  | { type: 'cancel'; id: string } // stop saying this reply, or drop it from the queue
  | { type: 'open_app'; url: string; title: string } // open another app on the phone, or notify if not on screen

const clients = new Set<ServerWebSocket<unknown>>()
let seq = 0
function nextId() { return `vc${Date.now()}-${++seq}` }

function broadcast(m: WireOut) {
  const data = JSON.stringify(m)
  for (const ws of clients) if (ws.readyState === 1) ws.send(data)
}

// Spotify only becomes a playback device once its app is running on the phone
onSpotifyClosed(() => broadcast({ type: 'open_app', url: 'spotify:', title: 'Open Spotify so the glasses can play music' }))

// ── Voice ───────────────────────────────────────────────────────────────────
let ttsAvailable = false

async function generateTTS(text: string): Promise<string | undefined> {
  // Off: the phone speaks replies with its own voice, no local synthesis
  if (process.env.VISIONCLAUDE_TTS === 'off') return undefined
  try {
    const resp = await fetch(TTS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 3000) }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!resp.ok) throw new Error(`status ${resp.status}`)
    const name = `tts-${Date.now()}.mp3`
    writeFileSync(join(OUTBOX_DIR, name), Buffer.from(await resp.arrayBuffer()))
    ttsAvailable = true
    return `/files/${name}`
  } catch (e) {
    if (ttsAvailable) log(`voice unavailable: ${e}`)
    ttsAvailable = false
    return undefined
  }
}

// ── Speaking to the phone ───────────────────────────────────────────────────
// One at a time, so a short answer cannot overtake the line said before it.
let voiceQueue: Promise<void> = Promise.resolve()

function speak(message: Omit<Extract<WireOut, { type: 'reply' | 'interim' }>, 'id' | 'audio_url'>, onUndelivered?: () => void, screen?: Screen) {
  voiceQueue = voiceQueue.then(async () => {
    if (screen?.cancelled) return log(`filter: not speaking "${message.text.slice(0, 60)}"`)
    const audioUrl = clients.size > 0 ? await generateTTS(message.text) : undefined
    if (screen?.cancelled) return log(`filter: not speaking "${message.text.slice(0, 60)}"`)
    const left = message.conversation !== store.current
    if (clients.size === 0 || left) return onUndelivered?.()
    const id = nextId()
    screen?.replyIds.push(id)
    broadcast({ ...message, id, audio_url: audioUrl } as WireOut)
  }).catch(e => log(`could not send a reply: ${e}`))
}

/** Speak an answer, or keep it until the phone is back on its conversation. */
function speakAnswer(conversation: Conversation, text: string, background: boolean, screen?: Screen) {
  speak({ type: 'reply', text, conversation: conversation.id, background }, () => {
    if (!store.conversations.includes(conversation) || screen?.cancelled) return
    conversation.unheard = [...(conversation.unheard ?? []), text]
    saveStore()
    log(`kept for later (${conversation.id.slice(0, 8)})`)
    if (conversation.id === store.current) {
      speakUnheard() // the phone may have come back in the meantime
    } else {
      speak({ type: 'reply', text: conversation.local ? 'There is an answer for you in a private conversation.' : `There is an answer for you in the conversation "${conversation.title}".`, conversation: store.current, background: true, stored: true })
    }
  }, screen)
}

// ── Utterance filter ────────────────────────────────────────────────────────
// Each message is also classified by a small model. Replies never wait for it; if every message
// of a turn turns out to be noise or side talk, what is still queued or being said is stopped.
type Screen = { pending: number; verdicts: Verdict[]; replyIds: string[]; cancelled: boolean }
let filterNote = '' // told to Claude with the next message

function screenMessage(screen: Screen, text: string, conversation: Conversation) {
  const history = conversation.messages
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .slice(-6)
    .map(m => ({ role: m.role as 'user' | 'assistant', text: m.text }))
  screen.pending++
  classify(text, history).then(v => {
    screen.pending--
    screen.verdicts.push(v)
    log(`filter: ${v.drop ? 'DROP' : 'pass'} ${v.label} ${v.confidence.toFixed(2)} ${v.ms}ms "${text.slice(0, 60)}"${v.error ? ` (error: ${v.error})` : v.reason ? ` (${v.reason})` : ''}`)
    if (screen.pending > 0 || screen.cancelled || !screen.verdicts.every(x => x.drop)) return
    screen.cancelled = true
    for (const id of screen.replyIds) broadcast({ type: 'cancel', id })
    const said = screen.replyIds.length ? 'whatever of your reply was not spoken yet was cut off' : 'your reply to it will not be spoken'
    filterNote = `[A filter judged the user's previous message ("${text.slice(0, 120)}") as ${v.label.replace(/_/g, ' ')}, probably not meant for you, so ${said}. Do not assume they heard it.]\n\n`
  })
}

/** After a longer time away old answers are not read out; they are in the message list. */
const UNHEARD_MS = Number(process.env.VISIONCLAUDE_UNHEARD_MS) || 60_000
let phoneLeftAt = 0

function forgetOldUnheard() {
  if (Date.now() - phoneLeftAt < UNHEARD_MS) return
  for (const conversation of store.conversations) conversation.unheard = undefined
  saveStore()
}

function speakUnheard() {
  const conversation = currentConversation()
  if (!conversation.unheard?.length || clients.size === 0) return
  const texts = conversation.unheard
  conversation.unheard = undefined
  saveStore()
  speak({ type: 'reply', text: texts.join(' '), conversation: conversation.id, background: true, stored: true }, () => {
    conversation.unheard = [...texts, ...(conversation.unheard ?? [])]
    saveStore()
  })
}

// ── Photos on request ───────────────────────────────────────────────────────
type PhotoRequest = { isPrivate: boolean; resolve: (path: string | undefined) => void }
const pendingPhotos = new Map<string, PhotoRequest>()

// The latest photo of a private conversation. It exists only here in memory: it goes when the next
// one is taken, when the conversation is left or deleted, after a few minutes, or on a restart.
const PRIVATE_PHOTO_MS = Number(process.env.VISIONCLAUDE_PRIVATE_PHOTO_MS) || 10 * 60_000
let privatePhoto: { conversationId: string; message: StoredMessage; bytes: Buffer; timer: ReturnType<typeof setTimeout> } | undefined

function forgetPrivatePhoto() {
  if (!privatePhoto) return
  clearTimeout(privatePhoto.timer)
  privatePhoto.bytes.fill(0)
  privatePhoto = undefined
}

function holdPrivatePhoto(conversation: Conversation, bytes: Buffer) {
  forgetPrivatePhoto()
  remember(conversation, 'photo', '') // only that there was a photo
  privatePhoto = { conversationId: conversation.id, message: conversation.messages.at(-1)!, bytes, timer: setTimeout(forgetPrivatePhoto, PRIVATE_PHOTO_MS) }
}

async function lookPrivately(conversation: Conversation): Promise<Buffer | undefined> {
  if (conversation.id !== store.current) return undefined
  const arrived = await requestPhoto(true)
  log(`private: ${arrived ? 'photo received' : 'no photo came from the phone'}`)
  return arrived && privatePhoto?.conversationId === conversation.id ? privatePhoto.bytes : undefined
}

function requestPhoto(isPrivate = false): Promise<string | undefined> {
  // A Claude job in the background must not look while the user is in a private conversation
  if (clients.size === 0 || !!currentConversation().local !== isPrivate) return Promise.resolve(undefined)
  const id = nextId()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingPhotos.delete(id)
      resolve(undefined)
    }, PHOTO_TIMEOUT_MS)
    pendingPhotos.set(id, {
      isPrivate,
      resolve: path => {
        clearTimeout(timer)
        pendingPhotos.delete(id)
        resolve(path)
      },
    })
    broadcast({ type: 'capture', id })
  })
}

// ── Hand-off to Remote Control ──────────────────────────────────────────────
// A conversation can be opened as an interactive Claude Code session with Remote
// Control (in tmux) so it can be used from the Claude app. While it is open there,
// the glasses do not talk to it: one Claude process per conversation at a time.
function remoteName(id: string) { return `vc-remote-${id.slice(0, 8)}` }

function isRemote(id: string): boolean {
  return Bun.spawnSync(['tmux', 'has-session', '-t', `=${remoteName(id)}`], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
}

async function handOff(conversation: Conversation): Promise<string | undefined> {
  if (conversation.local) return 'A private conversation cannot be opened in Claude.'
  if (!conversation.started) return 'Say something in this conversation first.'
  if (isRemote(conversation.id)) return undefined
  const old = sessions.get(conversation.id)
  if (old) {
    if (isBusy(old)) return 'Wait for the answer first.'
    stopSession(old)
    await Promise.race([old.proc.exited, new Promise(resolve => setTimeout(resolve, 8000))])
  }
  const args = [
    // Its own scope, so restarting this server never takes the tmux server down with it
    'systemd-run', '--user', '--scope', '--quiet', '--collect',
    'tmux', 'new-session', '-d', '-s', remoteName(conversation.id), '-x', '160', '-y', '45', '-c', SESSION_DIR,
    CLAUDE_BIN, '--resume', conversation.id,
    '--permission-mode', PERMISSION_MODE,
    '--add-dir', homedir(),
    '--remote-control', `Glasses: ${conversation.title.replace(/[^\w .,!?'-]/g, '').slice(0, 40)}`,
    '--mcp-config', mcpConfigFor(conversation.id), '--strict-mcp-config',
    '--allowedTools', GLASSES_TOOLS,
    '--disallowedTools', `Read(/${LOCAL_FILE}*)`, `Read(/${PERSONALITY_FILE}*)`, // private conversations are not Claude's to read
    ...(REMOTE_SETTING_SOURCES ? ['--setting-sources', REMOTE_SETTING_SOURCES] : []),
    ...(MODEL ? ['--model', MODEL] : []),
    ...(EFFORT ? ['--effort', EFFORT] : []),
  ]
  const started = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' })
  if (started.exitCode !== 0) return `Could not start Remote Control: ${started.stderr.toString().trim()}`
  log(`handed off to Remote Control (${conversation.id.slice(0, 8)})`)
  void trustHomeFolder(conversation.id)
  return undefined
}

// Claude Code asks on every launch whether to trust an added folder. The user approved
// answering yes for their home folder; any other prompt is left for them.
async function trustHomeFolder(id: string) {
  const pane = `=${remoteName(id)}:`
  const tmux = (...args: string[]) => Bun.spawnSync(['tmux', ...args], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString()
  let answered = false
  for (let attempt = 0; attempt < 30; attempt++) {
    await Bun.sleep(1000) // the prompt ignores keys that come too quickly
    const lines = tmux('capture-pane', '-p', '-t', pane).split('\n').map(line => line.trim()).filter(Boolean)
    const heading = lines.indexOf('Adding a new directory:')
    if (heading < 0) {
      if (!answered) continue
      log(isRemote(id) ? 'home folder trusted for Remote Control' : 'Remote Control closed at the trust prompt')
      return
    }
    if (lines[heading + 1] !== homedir()) return
    if (lines.includes('❯ Yes, add it')) {
      tmux('send-keys', '-t', pane, 'Enter')
      answered = true
    } else if (lines.includes('Yes, add it')) {
      tmux('send-keys', '-t', pane, 'Down')
    }
  }
  if (answered) log('the trust prompt for the home folder is still open in Remote Control')
}

async function takeBack(conversation: Conversation) {
  if (!isRemote(conversation.id)) return
  Bun.spawnSync(['tmux', 'kill-session', '-t', `=${remoteName(conversation.id)}`], { stdout: 'ignore', stderr: 'ignore' })
  await new Promise(resolve => setTimeout(resolve, 1500))
  log(`taken back from Remote Control (${conversation.id.slice(0, 8)})`)
  if (store.current === conversation.id && clients.size > 0) ensureSession()
}

// ── Claude Code session for the current conversation ────────────────────────
// One reply to the phone. Messages sent before it is ready join the same turn: Claude either
// picks them up while working or answers them right after, and the answers are sent as one.
type Turn = {
  conversationId: string
  timer: ReturnType<typeof setTimeout>
  unread: Set<string> // ids of messages Claude has not picked up yet
  read: boolean // Claude has picked up at least one
  answers: string[]
  screen?: Screen
}
type Session = {
  conversationId: string
  proc: Subprocess<'pipe', 'pipe', 'inherit'>
  turn?: Turn
  lastMode: string
  line: string // text written since the last tool call
  backgroundJobs: number
  settling?: ReturnType<typeof setTimeout> // jobs are done, but Claude has yet to report on them
  timerMessages: number // timer messages Claude has yet to answer
  lastUpdateAt: number
  stopped: boolean
}

// The current conversation's session, plus any other that still has work to finish
const sessions = new Map<string, Session>()
let modelName = MODEL
const SETTLE_MS = 60_000

function isBusy(target: Session) {
  return !!target.turn || target.backgroundJobs > 0 || target.settling !== undefined
    || target.timerMessages > 0 || pendingCheckIns(target.conversationId) > 0
}

// ── Timers: check-ins Claude sets, and progress lines in updates mode ────────
function pendingCheckIns(conversationId: string) {
  return store.conversations.find(c => c.id === conversationId)?.checkIns?.length ?? 0
}

function reportModeNote(conversation: Conversation) {
  return (conversation.reportMode ?? 'hands_off') === 'updates'
    ? 'Report mode is updates: say in one short sentence what is happening.'
    : 'Report mode is hands_off: speak only if the work is finished, has failed or needs the user; otherwise answer SKIP.'
}

/** Send Claude a message that is not from the user. Its answer is spoken as background news, unless it is SKIP. */
function sendTimerMessage(conversationId: string, text: string, attempt = 0) {
  const conversation = store.conversations.find(c => c.id === conversationId)
  if (!conversation || conversation.local || isRemote(conversationId)) return
  const target = sessions.get(conversationId) ?? startSession(conversation)
  if (target.turn && attempt < 30) {
    setTimeout(() => sendTimerMessage(conversationId, text, attempt + 1), 10_000) // the user comes first
    return
  }
  target.timerMessages++
  target.lastUpdateAt = Date.now()
  target.proc.stdin.write(`${JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'text', text }] } })}\n`)
  target.proc.stdin.flush()
  log(`⏱ ${text.slice(0, 80)}`)
}

function scheduleCheckIn(conversation: Conversation, seconds: number, about: string) {
  const checkIn = { id: crypto.randomUUID(), at: Date.now() + seconds * 1000, about }
  conversation.checkIns = [...(conversation.checkIns ?? []), checkIn]
  saveStore()
  armCheckIn(conversation, checkIn)
}

function armCheckIn(conversation: Conversation, checkIn: CheckIn) {
  setTimeout(() => {
    conversation.checkIns = conversation.checkIns?.filter(c => c.id !== checkIn.id)
    saveStore()
    sendTimerMessage(conversation.id, `[Check-in timer you set, not the user speaking: ${checkIn.about}. Look at how it is going, and call check_back again if it is still running. ${reportModeNote(conversation)}\n${progressNote(conversation)}]`)
  }, Math.max(checkIn.at - Date.now(), 5000))
}

// ── Work Claude handed off ──────────────────────────────────────────────────
function noteWork(target: Session, tool: string, input: any) {
  const conversation = store.conversations.find(c => c.id === target.conversationId)
  if (!conversation || (tool !== 'Agent' && tool !== 'SendMessage')) return
  conversation.work = [...(conversation.work ?? []), {
    ts: new Date().toISOString(),
    kind: tool === 'Agent' ? 'subagent' as const : 'session' as const,
    who: String((tool === 'Agent' ? input?.description : input?.to) ?? 'unnamed').slice(0, 100),
    what: String((tool === 'Agent' ? input?.prompt : input?.message) ?? '').slice(0, 300),
  }].slice(-20)
  saveStore()
}

/** What each recent subagent of a conversation last did, read from the end of its transcript. */
function subagentProgress(conversationId: string, maxAgeMs: number): string[] {
  const dir = join(homedir(), '.claude', 'projects', SESSION_DIR.replace(/[^a-zA-Z0-9]/g, '-'), conversationId, 'subagents')
  let files: string[]
  try { files = readdirSync(dir).filter(f => f.endsWith('.jsonl')) } catch { return [] }
  const lines: string[] = []
  for (const file of files) {
    try {
      const age = Date.now() - statSync(join(dir, file)).mtimeMs
      if (age > maxAgeMs) continue
      let name = file
      try { name = JSON.parse(readFileSync(join(dir, file.replace('.jsonl', '.meta.json')), 'utf8')).description ?? file } catch {}
      const steps: string[] = []
      for (const line of readFileSync(join(dir, file), 'utf8').trim().split('\n').slice(-12)) {
        for (const block of JSON.parse(line).message?.content ?? []) {
          if (block.type === 'text' && block.text) steps.push(block.text.slice(0, 200))
          if (block.type === 'tool_use') steps.push(`${block.name}: ${String(block.input?.description ?? block.input?.command ?? block.input?.file_path ?? '').slice(0, 160)}`)
        }
      }
      lines.push(`- subagent "${name}", last step ${Math.round(age / 1000)}s ago: ${steps.slice(-4).join(' / ') || 'just started'}`)
    } catch {}
  }
  return lines
}

function progressNote(conversation: Conversation): string {
  const running = sessions.get(conversation.id)?.backgroundJobs ?? 0
  const lines = subagentProgress(conversation.id, 3_600_000)
  return `Background jobs running now: ${running}. Latest steps, as data:\n${lines.join('\n') || '- no recent subagent steps'}`
}

function workReport(): string {
  return store.conversations.filter(c => c.work?.length).map(c => [
    `Conversation "${c.title}"${c.id === store.current ? ' (current)' : ''}:`,
    ...c.work!.map(w => `- ${w.ts} ${w.kind === 'subagent' ? 'subagent' : 'message to session'} "${w.who}": ${w.what}`),
    ...(c.checkIns ?? []).map(t => `- check-in in ${Math.max(0, Math.round((t.at - Date.now()) / 1000))}s: ${t.about}`),
    `Background jobs running now: ${sessions.get(c.id)?.backgroundJobs ?? 0}`,
    ...subagentProgress(c.id, 86_400_000),
  ].join('\n')).join('\n\n') || 'You have not handed off any work.'
}

// In updates mode, ask for a progress line every so often while work is running.
setInterval(() => {
  if (clients.size === 0) return
  for (const target of sessions.values()) {
    const conversation = store.conversations.find(c => c.id === target.conversationId)
    if (!conversation || conversation.reportMode !== 'updates' || conversation.id !== store.current) continue
    const working = target.backgroundJobs > 0 || pendingCheckIns(conversation.id) > 0
    const every = (conversation.reportEvery ?? DEFAULT_UPDATE_SECONDS) * 1000
    if (!working || target.turn || target.timerMessages > 0 || Date.now() - target.lastUpdateAt < every) continue
    sendTimerMessage(conversation.id, `[Update timer, not the user speaking. The user asked for regular updates: say in one short plain sentence what the worker is doing or has found, from the steps below or a quick look. If it is still on the same thing, say so briefly. Answer SKIP only if no work is running.\n${progressNote(conversation)}]`)
  }
}, 5000)

function settle(target: Session) {
  clearTimeout(target.settling)
  target.settling = setTimeout(() => {
    target.settling = undefined
    stopIdleSessions()
  }, SETTLE_MS)
}

function stopIdleSessions() {
  for (const target of [...sessions.values()]) {
    if (target.conversationId !== store.current && !isBusy(target)) stopSession(target)
  }
}

function finishTurn(target: Session, text: string, failed: boolean) {
  const turn = target.turn
  if (!turn) return
  target.turn = undefined
  clearTimeout(turn.timer)
  const conversation = store.conversations.find(c => c.id === turn.conversationId)
  if (!conversation) return
  if (!failed) {
    conversation.started = true
    remember(conversation, 'assistant', text)
  }
  log(`→ ${text.slice(0, 80)}`)
  speakAnswer(conversation, text, false, turn.screen)
}

/** Claude reported on a background job: there is no message waiting for this answer. */
function finishBackground(target: Session, text: string) {
  const conversation = store.conversations.find(c => c.id === target.conversationId)
  if (!conversation) return
  if (/^\W*skip\W*$/i.test(text)) return
  target.lastUpdateAt = Date.now()
  remember(conversation, 'assistant', text)
  log(`→ (background) ${text.slice(0, 80)}`)
  speakAnswer(conversation, text, true)
}

/** A tool call follows the line Claude just wrote, so it is not the answer: say it now. */
function sayInterimLine(target: Session) {
  const line = target.line.trim()
  target.line = ''
  const conversation = store.conversations.find(c => c.id === target.conversationId)
  if (!line || !target.turn?.read || !conversation) return
  remember(conversation, 'assistant', line)
  log(`… ${line.slice(0, 80)}`)
  speak({ type: 'interim', text: line, conversation: conversation.id }, undefined, target.turn.screen)
}

function handleEvent(target: Session, event: any) {
  if (event.type === 'system' && event.subtype === 'init' && event.model) modelName = event.model
  if (event.type === 'system' && event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
    if (target.backgroundJobs > 0 && event.tasks.length === 0) settle(target)
    target.backgroundJobs = event.tasks.length
  }
  if (event.type === 'user' && event.isReplay && target.turn?.unread.delete(event.uuid)) target.turn.read = true
  if (event.type === 'assistant' && !event.parent_tool_use_id) {
    if (target.settling) settle(target)
    for (const block of event.message?.content ?? []) {
      if (block.type === 'text') target.line += block.text
      if (block.type === 'tool_use') {
        sayInterimLine(target)
        noteWork(target, block.name, block.input)
      }
    }
  }
  if (event.type !== 'result') return

  target.line = ''
  const failed = !!event.is_error
  const answer = !failed && typeof event.result === 'string' ? event.result.trim() : ''
  if (failed) log(`claude error: ${String(event.result ?? event.subtype).slice(0, 200)}`)
  // Claude Code also sends an empty result after it wakes up for a background job
  if (!failed && !answer && !event.num_turns) return
  clearTimeout(target.settling)
  target.settling = undefined
  const turn = target.turn
  if (!turn || (!turn.read && !failed)) {
    if (target.timerMessages > 0) target.timerMessages--
    if (answer) finishBackground(target, answer)
  } else {
    if (answer) turn.answers.push(answer)
    if (turn.unread.size === 0 || failed && !turn.read) {
      const all = turn.answers.join(' ')
      const fallback = failed ? 'Sorry, something went wrong on my side. Try again.' : 'Sorry, I could not answer that.'
      finishTurn(target, all || fallback, failed && !all)
    }
  }
  stopIdleSessions()
}

async function readSession(target: Session) {
  const decoder = new TextDecoder()
  let buffered = ''
  for await (const chunk of target.proc.stdout) {
    buffered += decoder.decode(chunk, { stream: true })
    let newline: number
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (!line) continue
      let event: any
      try { event = JSON.parse(line) } catch { continue }
      handleEvent(target, event)
    }
  }
  await target.proc.exited
  log(`claude session ended (${target.conversationId.slice(0, 8)})`)
  if (sessions.get(target.conversationId) === target) sessions.delete(target.conversationId)
  clearTimeout(target.settling)
  if (target.stopped) {
    clearTimeout(target.turn?.timer)
  } else if (target.turn) {
    finishTurn(target, 'Sorry, I lost the connection to Claude. Try again.', true)
  } else if (target.backgroundJobs > 0) {
    finishBackground(target, 'Sorry, the background job was cut off before it finished.')
  }
}

function startSession(conversation: Conversation): Session {
  if (conversation.local) throw new Error('a private conversation never goes to Claude')
  const args = [
    CLAUDE_BIN, '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--mcp-config', mcpConfigFor(conversation.id),
    '--strict-mcp-config',
    '--permission-mode', PERMISSION_MODE,
    '--add-dir', homedir(), // the user asks for work anywhere in their home folder
    '--allowedTools', GLASSES_TOOLS,
    '--disallowedTools', `Read(/${LOCAL_FILE}*)`, `Read(/${PERSONALITY_FILE}*)`, // private conversations are not Claude's to read
    '--append-system-prompt', SYSTEM_PROMPT,
    ...(MODEL ? ['--model', MODEL] : []),
    ...(EFFORT ? ['--effort', EFFORT] : []),
    ...(conversation.started ? ['--resume', conversation.id] : ['--session-id', conversation.id]),
  ]
  const proc = Bun.spawn(args, { cwd: SESSION_DIR, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  const started: Session = { conversationId: conversation.id, proc, lastMode: '', line: '', backgroundJobs: 0, timerMessages: 0, lastUpdateAt: Date.now(), stopped: false }
  sessions.set(conversation.id, started)
  log(`claude session started (${conversation.id.slice(0, 8)}, ${conversation.started ? 'resumed' : 'new'})`)
  void readSession(started)
  return started
}

function stopSession(old: Session) {
  old.stopped = true
  if (sessions.get(old.conversationId) === old) sessions.delete(old.conversationId)
  try { old.proc.stdin.end() } catch {}
  setTimeout(() => { try { old.proc.kill() } catch {} }, 2000)
}

function ensureSession(): Session | undefined {
  const conversation = currentConversation()
  stopIdleSessions()
  if (conversation.local || isRemote(conversation.id)) return undefined
  return sessions.get(conversation.id) ?? startSession(conversation)
}

function selectConversation(id: string): Conversation | undefined {
  const conversation = store.conversations.find(c => c.id === id)
  if (!conversation) return undefined
  if (store.current !== id) {
    forgetPrivatePhoto()
    store.current = id
    saveStore()
    ensureSession()
    if (conversation.local) loadLocalModel()
    void handOffIfLong(conversation)
  }
  broadcast({ type: 'conversation', id: conversation.id, title: conversation.title })
  speakUnheard()
  return conversation
}

// ── Private conversations ───────────────────────────────────────────────────
const localRequests = new Map<string, AbortController>()
const handoffs = new Set<string>()

/** The messages the model still gets word for word. */
function afterHandoff(conversation: Conversation): StoredMessage[] {
  const until = conversation.handoff?.until ?? ''
  return conversation.messages.filter(m => m.ts > until)
}

function toLocal(messages: StoredMessage[]): LocalMessage[] {
  return messages.map(m => m.role === 'photo'
    ? { role: 'user', content: '', photo: privatePhoto?.message === m ? privatePhoto.bytes : 'gone' }
    : { role: m.role, content: m.text })
}

function characterID(): string {
  return Bun.hash(personality()).toString(36)
}

/** The time, and how long the user was away, so that the character can live in it. */
function timeFor(history: StoredMessage[]): string {
  const now = new Date().toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  const last = history.at(-2)
  const hours = last ? (Date.now() - Date.parse(last.ts)) / 3_600_000 : 0
  const away = hours >= 36 ? `${Math.round(hours / 24)} days` : hours >= 1.5 ? `${Math.round(hours)} hours` : ''
  return `For the user it is ${now}.${away && ` You last spoke ${away} ago; you have lived that time too, unless the story says otherwise.`} Mention this only if it matters.`
}

/** In a long private conversation, have the model write notes and go on from those. */
async function handOffIfLong(conversation: Conversation) {
  const open = afterHandoff(conversation)
  if (!conversation.local || open.length < HANDOFF_AFTER || handoffs.has(conversation.id)) return
  handoffs.add(conversation.id)
  const started = Date.now()
  try {
    const done = open.slice(0, -HANDOFF_KEEPS)
    const text = await writeHandoff(personality(), conversation.handoff?.text ?? '', toLocal(done), new AbortController().signal)
    if (!text || !store.conversations.includes(conversation)) return
    conversation.handoff = { text, until: done.at(-1)!.ts }
    saveStore()
    log(`private: handoff written in ${Date.now() - started}ms`)
  } catch (error) {
    log(`private: no handoff (${error instanceof Error ? error.name : 'error'})`) // tried again after the next reply
  } finally {
    handoffs.delete(conversation.id)
  }
}

async function deliverLocally(conversation: Conversation, text: string, withPhoto: boolean, voice: string) {
  if (!text.trim() && !withPhoto) return
  // Talking again before the answer: start over with both messages
  localRequests.get(conversation.id)?.abort()
  const request = new AbortController()
  localRequests.set(conversation.id, request)
  if (text.trim()) remember(conversation, 'user', text.trim())
  broadcast({ type: 'conversation', id: conversation.id, title: conversation.title })
  broadcast({ type: 'thinking', conversation: conversation.id })
  const started = Date.now()
  let answer: string
  try {
    const history = afterHandoff(conversation)
    const character = characterID()
    if (!history.some(m => m.role === 'assistant')) conversation.character = character
    const isNewCharacter = !!personality() && conversation.character !== character
    answer = await localReply({ personality: personality(), isNewCharacter, voice, handoff: conversation.handoff?.text ?? '', time: timeFor(history) }, toLocal(history), () => lookPrivately(conversation), request.signal)
    if (request.signal.aborted) return
    if (answer) remember(conversation, 'assistant', answer)
    log(`private: ${answer ? 'answered' : 'empty answer'} in ${Date.now() - started}ms`)
  } catch (error) {
    if (request.signal.aborted) return
    log(`private: no answer (${error instanceof Error ? error.name : 'error'})`)
    answer = ''
  } finally {
    if (localRequests.get(conversation.id) === request) localRequests.delete(conversation.id)
  }
  if (store.conversations.includes(conversation)) speakAnswer(conversation, answer || 'Sorry, the local model did not answer. Try again.', false)
  void handOffIfLong(conversation)
}

/** Switch between Claude and the private model: the last conversation of that kind, or a new one. */
function switchLocal(on: boolean): Conversation {
  if (!!currentConversation().local === on) return currentConversation()
  let next = store.conversations.filter(c => !!c.local === on).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  if (!next) store.conversations.push(next = newConversation(on))
  log(`private mode ${on ? `on (${LOCAL_MODEL})` : 'off'}`)
  return selectConversation(next.id)!
}

function deliver(text: string, mode: string | undefined, imagePath?: string, lastReplyUnheard = false, withPrivatePhoto = false, voice = '') {
  const conversation = currentConversation()
  if (conversation.local) return void deliverLocally(conversation, text, withPrivatePhoto, voice)
  const target = ensureSession()
  if (!target) {
    const notice = 'This conversation is open in Remote Control. Take it back from the conversation list to talk to it here.'
    speak({ type: 'reply', text: notice, conversation: conversation.id })
    return
  }
  const spoken = text.trim() || '(no words)'
  const screen = target.turn?.screen ?? (FILTER_ENABLED && text.trim() && !imagePath ? { pending: 0, verdicts: [], replyIds: [], cancelled: false } : undefined)
  if (screen && text.trim() && !imagePath) screenMessage(screen, spoken, conversation)
  else if (screen) screen.verdicts.push({ label: 'addressed_to_assistant', confidence: 1, drop: false, reason: 'photo or empty message', ms: 0 })
  const lastUserMessage = target.turn && conversation.messages.findLast(m => m.role === 'user')
  if (lastUserMessage) {
    lastUserMessage.text += ` ${spoken}`
    saveStore()
  } else {
    remember(conversation, 'user', spoken)
  }
  if (imagePath) remember(conversation, 'photo', '', imagePath)
  broadcast({ type: 'conversation', id: conversation.id, title: conversation.title })

  const content: unknown[] = []
  if (imagePath) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: readFileSync(imagePath).toString('base64') },
    })
  }
  const modeNote = mode && mode !== target.lastMode ? `[The user set this mode: ${mode}]\n\n` : ''
  if (mode) target.lastMode = mode
  const unheardNote = lastReplyUnheard
    ? '[The user was talking when your last reply came, so it was not spoken. Repeat whatever in it still matters.]\n\n'
    : ''
  const additionNote = target.turn
    ? '[The user added this to the message you were already working on. If you have already answered that one, your answer will be spoken right before this one, so do not repeat it.]\n\n'
    : ''
  content.push({ type: 'text', text: `${filterNote}${modeNote}${unheardNote}${additionNote}${spoken}` })
  filterNote = ''

  const timer = setTimeout(() => {
    if (target.turn?.timer === timer) {
      log('claude did not answer in time; restarting the session')
      if (sessions.get(target.conversationId) === target) sessions.delete(target.conversationId)
      try { target.proc.kill() } catch {}
    }
  }, REPLY_TIMEOUT_MS)
  const id = crypto.randomUUID()
  if (target.turn) {
    clearTimeout(target.turn.timer)
    target.turn.timer = timer
    target.turn.unread.add(id)
  } else {
    target.turn = { conversationId: conversation.id, timer, unread: new Set([id]), read: false, answers: [], screen }
  }
  target.proc.stdin.write(`${JSON.stringify({ type: 'user', uuid: id, message: { role: 'user', content } })}\n`)
  target.proc.stdin.flush()
  broadcast({ type: 'thinking', conversation: conversation.id })
  log(`← ${spoken.slice(0, 80)}${imagePath ? ' [+image]' : ''}`)
}

// Messages from app versions that prefix the mode prompt: "[Mode: X] prompt\n\nUser: words"
function splitLegacyText(raw: string): { text: string; mode?: string } {
  const match = raw.match(/^\[Mode: ([^\]]+)\] ([\s\S]*?)\n\nUser: ([\s\S]*)$/)
  if (!match) return { text: raw }
  return { text: match[3], mode: `${match[1]}. ${match[2]}` }
}

function saveImage(bytes: Buffer, label: string): string | undefined {
  if (currentConversation().local) {
    holdPrivatePhoto(currentConversation(), bytes) // never on disk
    return undefined
  }
  const path = join(INBOX_DIR, `${Date.now()}-${label}.jpg`)
  writeFileSync(path, bytes)
  return path
}

// ── HTTP + WebSocket ────────────────────────────────────────────────────────
function mime(ext: string) {
  const m: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.txt': 'text/plain',
  }
  return m[ext] ?? 'application/octet-stream'
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',
  idleTimeout: 60,
  async fetch(req, server) {
    const url = new URL(req.url)
    const path = url.pathname
    // The caller's real address: the Host header can be faked
    const fromThisMachine = LOOPBACK.has(server.requestIP(req)?.address ?? '')

    if (path === '/ws') {
      if (!checkAuth(req)) return unauthorized()
      if (server.upgrade(req)) return
      return new Response('upgrade failed', { status: 400 })
    }

    if (path === '/health') {
      const conversation = currentConversation()
      return Response.json({
        status: 'ok',
        mode: 'channel',
        clients: clients.size,
        tts: ttsAvailable,
        auth: 'required',
        model: modelName || 'default',
        conversation: conversation.local ? 'private' : conversation.title, // anyone on the network can read this page
      })
    }

    if (path === '/local-ip') {
      const ips: string[] = []
      for (const nets of Object.values(networkInterfaces())) {
        for (const net of nets ?? []) if (net.family === 'IPv4' && !net.internal) ips.push(net.address)
      }
      return Response.json({ ips, preferred: ips[0] ?? 'unknown' })
    }

    if (path === '/token') {
      if (!fromThisMachine) return Response.json({ error: 'token only available from localhost' }, { status: 403 })
      return Response.json({ token: CHANNEL_TOKEN })
    }

    if (path.startsWith('/files/')) {
      const f = path.slice(7)
      if (f.includes('..') || f.includes('/')) return new Response('bad', { status: 400 })
      try {
        return new Response(readFileSync(join(OUTBOX_DIR, f)), {
          headers: { 'content-type': mime(extname(f).toLowerCase()) },
        })
      } catch {
        return new Response('404', { status: 404 })
      }
    }

    if (path === '/') {
      const page = join(import.meta.dir, 'status.html')
      if (existsSync(page)) {
        return new Response(readFileSync(page, 'utf8'), { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      return new Response('VisionClaude server', { status: 200 })
    }

    if (!checkAuth(req)) return unauthorized()

    // The look tool asks for one photo from the phone.
    if (path === '/internal/look' && req.method === 'POST') {
      if (!fromThisMachine) return new Response('forbidden', { status: 403 })
      const photo = await requestPhoto()
      if (!photo) return Response.json({ error: 'no photo arrived from the phone' }, { status: 504 })
      return Response.json({ path: photo })
    }

    // Claude asks to be woken later to look in on work it handed off.
    if (path === '/internal/check-back' && req.method === 'POST') {
      if (!fromThisMachine) return new Response('forbidden', { status: 403 })
      const body = await req.json() as { conversation?: string; seconds?: number; about?: string }
      const conversation = store.conversations.find(c => c.id === body.conversation)
      if (!conversation) return Response.json({ error: 'no such conversation' }, { status: 404 })
      const seconds = Math.min(Math.max(Number(body.seconds) || 60, 10), 3600)
      scheduleCheckIn(conversation, seconds, String(body.about ?? 'the work you handed off').slice(0, 300))
      return Response.json({ ok: true, seconds })
    }

    if (path === '/internal/work' && req.method === 'POST') {
      if (!fromThisMachine) return new Response('forbidden', { status: 403 })
      return Response.json({ report: workReport() })
    }

    // Claude plays or controls music.
    if (path === '/internal/music' && req.method === 'POST') {
      if (!fromThisMachine) return new Response('forbidden', { status: 403 })
      const result = await music(await req.json() as MusicRequest)
      log(`music: ${result.text}`)
      return Response.json(result)
    }

    // Claude sets how much it says while work runs.
    if (path === '/internal/report-mode' && req.method === 'POST') {
      if (!fromThisMachine) return new Response('forbidden', { status: 403 })
      const body = await req.json() as { conversation?: string; mode?: string; every_seconds?: number }
      const conversation = store.conversations.find(c => c.id === body.conversation)
      if (!conversation) return Response.json({ error: 'no such conversation' }, { status: 404 })
      if (body.mode !== 'updates' && body.mode !== 'hands_off') return Response.json({ error: 'mode must be updates or hands_off' }, { status: 400 })
      conversation.reportMode = body.mode
      if (body.every_seconds) conversation.reportEvery = Math.min(Math.max(Number(body.every_seconds) || DEFAULT_UPDATE_SECONDS, 15), 600)
      saveStore()
      log(`report mode: ${body.mode} (${conversation.id.slice(0, 8)})`)
      return Response.json({ ok: true, mode: conversation.reportMode, every_seconds: conversation.reportEvery ?? DEFAULT_UPDATE_SECONDS })
    }

    // The phone answers a capture request.
    if (path === '/photo' && req.method === 'POST') {
      const id = url.searchParams.get('id') ?? ''
      const bytes = Buffer.from(await req.arrayBuffer())
      const request = pendingPhotos.get(id)
      if (!request) return Response.json({ error: 'not waiting for this photo' }, { status: 410 })
      const { isPrivate, resolve } = request
      // Taken for one side of the private switch, arrived on the other: throw it away
      if (bytes.length === 0 || isPrivate !== !!currentConversation().local) {
        resolve(undefined)
        return new Response(null, { status: 204 })
      }
      if (isPrivate) {
        holdPrivatePhoto(currentConversation(), bytes)
        resolve('in memory')
        return new Response(null, { status: 204 })
      }
      const saved = saveImage(bytes, 'look')
      log(`photo received (${(bytes.length / 1024).toFixed(0)}KB)`)
      remember(currentConversation(), 'photo', '', saved)
      resolve(saved)
      return new Response(null, { status: 204 })
    }

    if (path.startsWith('/photos/') && req.method === 'GET') {
      const f = path.slice(8)
      if (f.includes('..') || f.includes('/')) return new Response('bad', { status: 400 })
      try {
        return new Response(readFileSync(join(INBOX_DIR, f)), { headers: { 'content-type': 'image/jpeg' } })
      } catch {
        return new Response('404', { status: 404 })
      }
    }

    if (path === '/conversations' && req.method === 'GET') {
      return Response.json(conversationList(), { headers: { 'cache-control': 'no-store' } })
    }

    if (path === '/conversations' && req.method === 'POST') {
      const local = !!currentConversation().local
      const existingEmpty = store.conversations.find(c => !!c.local === local && !c.started && c.messages.length === 0)
      const conversation = existingEmpty ?? newConversation(local)
      if (!existingEmpty) store.conversations.push(conversation)
      conversation.updatedAt = new Date().toISOString()
      saveStore()
      selectConversation(conversation.id)
      return Response.json({ ...conversationList(), messages: [] })
    }

    if (path === '/conversations/select' && req.method === 'POST') {
      const body = await req.json() as { id?: string }
      const conversation = selectConversation(body.id ?? '')
      if (!conversation) return Response.json({ error: 'no such conversation' }, { status: 404 })
      return Response.json({ ...conversationList(), messages: conversation.messages })
    }

    if (path === '/conversations/local' && req.method === 'POST') {
      const body = await req.json() as { on?: string | boolean }
      const conversation = switchLocal(body.on === true || body.on === 'true')
      return Response.json({ ...conversationList(), messages: conversation.messages })
    }

    if (path === '/transcribe' && req.method === 'POST') {
      const audio = Buffer.from(await req.arrayBuffer())
      if (!audio.length || audio.length > MAX_AUDIO_BYTES) return Response.json({ error: 'not a usable recording' }, { status: 400 })
      const started = Date.now()
      const text = await transcribe(audio, currentConversation().local ? personality() : '', req.signal)
      log(text === null ? 'speech: no transcription' : `speech: ${Date.now() - started}ms`)
      return text === null ? Response.json({ error: 'no transcription' }, { status: 503 }) : Response.json({ text }, { headers: { 'cache-control': 'no-store' } })
    }

    if (path === '/local/personality' && req.method === 'GET') {
      return Response.json({ text: personality() }, { headers: { 'cache-control': 'no-store' } })
    }

    if (path === '/local/personality' && req.method === 'POST') {
      const { text } = await req.json() as { text?: unknown }
      if (typeof text !== 'string' || text.length > MAX_PERSONALITY_CHARACTERS) return Response.json({ error: 'not a usable personality' }, { status: 400 })
      savePersonality(text.trim())
      return Response.json({ ok: true })
    }

    if (path === '/conversations/remote' && req.method === 'POST') {
      const body = await req.json() as { id?: string; on?: string | boolean }
      const conversation = store.conversations.find(c => c.id === body.id)
      if (!conversation) return Response.json({ error: 'no such conversation' }, { status: 404 })
      if (body.on === true || body.on === 'true') {
        const problem = await handOff(conversation)
        if (problem) return Response.json({ error: problem }, { status: 409 })
      } else {
        await takeBack(conversation)
      }
      return Response.json(conversationList())
    }

    if (path === '/conversations/delete' && req.method === 'POST') {
      const body = await req.json() as { id?: string }
      const index = store.conversations.findIndex(c => c.id === body.id)
      if (index < 0) return Response.json({ error: 'no such conversation' }, { status: 404 })
      const [deleted] = store.conversations.splice(index, 1)
      localRequests.get(deleted.id)?.abort()
      if (privatePhoto?.conversationId === deleted.id) forgetPrivatePhoto()
      const open = sessions.get(deleted.id)
      if (open) stopSession(open)
      if (!store.conversations.some(c => c.id === store.current)) {
        // Stay with the same model, so nothing private goes to Claude by accident
        let latest = store.conversations.filter(c => !!c.local === !!deleted.local).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
        if (!latest) store.conversations.push(latest = newConversation(deleted.local))
        store.current = latest.id
      }
      saveStore()
      const conversation = currentConversation()
      broadcast({ type: 'conversation', id: conversation.id, title: conversation.title })
      return Response.json({ ...conversationList(), messages: conversation.messages })
    }

    // Message with an attached image (older app versions send one with every question).
    if (path === '/upload' && req.method === 'POST') {
      const form = await req.formData()
      const { text, mode } = splitLegacyText(String(form.get('text') ?? ''))
      const f = form.get('image') ?? form.get('file')
      const image = f instanceof File && f.size > 0 ? saveImage(Buffer.from(await f.arrayBuffer()), 'upload') : undefined
      deliver(text, String(form.get('mode') ?? '') || mode, image)
      return new Response(null, { status: 204 })
    }

    if (path === '/message' && req.method === 'POST') {
      const body = await req.json() as { text?: string; mode?: string }
      const { text, mode } = splitLegacyText(body.text ?? '')
      deliver(text, body.mode || mode)
      return Response.json({ ok: true, clients: clients.size })
    }

    return new Response('404', { status: 404 })
  },

  websocket: {
    open: ws => {
      clients.add(ws)
      log(`phone connected (${clients.size} total)`)
      warmUpSpeech()
      const conversation = currentConversation()
      ws.send(JSON.stringify({ type: 'status', status: 'connected' }))
      ws.send(JSON.stringify({ type: 'conversation', id: conversation.id, title: conversation.title }))
      ensureSession()
      void handOffIfLong(conversation)
      forgetOldUnheard()
      speakUnheard()
    },
    close: ws => {
      clients.delete(ws)
      phoneLeftAt = Date.now()
      log(`phone disconnected (${clients.size} total)`)
    },
    message: (_, raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { text?: string; mode?: string; image?: string; unheard?: boolean; private?: boolean; voice?: string }
        // Said in private mode, but the switch is off here: drop it, Claude must not get it
        if (msg.private && !currentConversation().local) return log('private message dropped: private mode is off')
        const image = msg.image ? saveImage(Buffer.from(msg.image, 'base64'), 'ws') : undefined
        const { text, mode } = splitLegacyText(msg.text?.trim() ?? '')
        if (text || msg.image) deliver(text, msg.mode || mode, image, msg.unheard, !!msg.image, msg.voice)
      } catch (e) {
        log(`bad message from phone: ${e instanceof Error ? e.name : 'error'}`)
      }
    },
  },
})

void generateTTS('Ready.').then(url => log(`voice: ${url ? 'local voice ready' : 'not running, the phone will use its own voice'}`))
for (const conversation of store.conversations) for (const checkIn of conversation.checkIns ?? []) armCheckIn(conversation, checkIn)
log(`listening on http://0.0.0.0:${PORT}`)
log(`filter: ${FILTER_ENABLED ? `on (${FILTER_MODEL}, drop at >= ${FILTER_THRESHOLD}})` : 'off'}`)
warmUp()
