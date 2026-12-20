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

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'fs'
import { homedir, networkInterfaces } from 'os'
import { join, extname, basename } from 'path'
import type { ServerWebSocket, Subprocess } from 'bun'

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = Number(process.env.VISIONCLAUDE_PORT ?? 18790)
const STATE_DIR = process.env.VISIONCLAUDE_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'visionclaude')
const INBOX_DIR = join(STATE_DIR, 'inbox')
const OUTBOX_DIR = join(STATE_DIR, 'outbox')
const WORK_DIR = join(STATE_DIR, 'workspace')
const STORE_FILE = join(STATE_DIR, 'conversations.json')
const MCP_CONFIG_FILE = join(STATE_DIR, 'mcp.json')
const CLAUDE_BIN = process.env.VISIONCLAUDE_CLAUDE ?? 'claude'
const MODEL = process.env.VISIONCLAUDE_MODEL ?? ''
const TTS_URL = process.env.VISIONCLAUDE_TTS_URL ?? 'http://127.0.0.1:18791/tts'
const PERMISSION_MODE = process.env.VISIONCLAUDE_PERMISSION_MODE ?? 'auto'
const SESSION_DIR = process.env.VISIONCLAUDE_CWD ?? join(homedir(), 'visionclaude-session')
const REMOTE_SETTING_SOURCES = process.env.VISIONCLAUDE_REMOTE_SETTING_SOURCES ?? ''
const REPLY_TIMEOUT_MS = 900_000
const PHOTO_TIMEOUT_MS = 12_000
const KEPT_MESSAGES = 60

for (const dir of [STATE_DIR, INBOX_DIR, OUTBOX_DIR, WORK_DIR, SESSION_DIR]) mkdirSync(dir, { recursive: true })

const SYSTEM_PROMPT = [
  'You are the voice assistant in the user\'s Meta Ray-Ban glasses.',
  'Everything you write is spoken aloud. Answer in one to three short plain sentences unless asked for detail. No markdown, lists, headings or emoji.',
  'You cannot see anything unless you call the look tool, which takes one photo from the glasses camera.',
  'Call look only when the user asks you to look at, see, read, identify or check something in front of them. Never call it otherwise; when a question does not need the camera, just answer.',
  'You are running on the user\'s home server and can run commands and read or change files there when asked. Do the work, then say briefly what happened; never read out long output, code or paths unless asked.',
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

writeFileSync(
  MCP_CONFIG_FILE,
  JSON.stringify({
    mcpServers: {
      glasses: {
        command: process.execPath,
        args: ['run', join(import.meta.dir, 'look-mcp.ts')],
        env: { VISIONCLAUDE_PORT: String(PORT), VISIONCLAUDE_TOKEN: CHANNEL_TOKEN },
      },
    },
  }),
  { mode: 0o600 },
)

// ── Conversations ───────────────────────────────────────────────────────────
type StoredMessage = { role: 'user' | 'assistant' | 'photo'; text: string; ts: string; image?: string }
type Conversation = {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  started: boolean
  messages: StoredMessage[]
}
type Store = { current: string; conversations: Conversation[] }

function newConversation(): Conversation {
  const now = new Date().toISOString()
  return { id: crypto.randomUUID(), title: 'New conversation', createdAt: now, updatedAt: now, started: false, messages: [] }
}

function loadStore(): Store {
  try {
    const parsed = JSON.parse(readFileSync(STORE_FILE, 'utf8')) as Store
    if (parsed.conversations?.length && parsed.conversations.some(c => c.id === parsed.current)) return parsed
  } catch {}
  const first = newConversation()
  return { current: first.id, conversations: [first] }
}

const store = loadStore()

function saveStore() {
  const tmp = `${STORE_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(store))
  renameSync(tmp, STORE_FILE)
}

function currentConversation(): Conversation {
  return store.conversations.find(c => c.id === store.current)!
}

function conversationList() {
  return {
    current: store.current,
    conversations: [...store.conversations]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(c => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, count: c.messages.length, remote: isRemote(c.id) })),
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
  | { type: 'reply'; id: string; text: string; audio_url?: string; conversation: string }
  | { type: 'thinking'; conversation: string } // the message reached Claude
  | { type: 'status'; status: string }
  | { type: 'capture'; id: string }
  | { type: 'conversation'; id: string; title: string }

const clients = new Set<ServerWebSocket<unknown>>()
let seq = 0
function nextId() { return `vc${Date.now()}-${++seq}` }

function broadcast(m: WireOut) {
  const data = JSON.stringify(m)
  for (const ws of clients) if (ws.readyState === 1) ws.send(data)
}

// ── Voice ───────────────────────────────────────────────────────────────────
let ttsAvailable = false

async function generateTTS(text: string): Promise<string | undefined> {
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

// ── Photos on request ───────────────────────────────────────────────────────
const pendingPhotos = new Map<string, (path: string | undefined) => void>()

function requestPhoto(): Promise<string | undefined> {
  if (clients.size === 0) return Promise.resolve(undefined)
  const id = nextId()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingPhotos.delete(id)
      resolve(undefined)
    }, PHOTO_TIMEOUT_MS)
    pendingPhotos.set(id, path => {
      clearTimeout(timer)
      pendingPhotos.delete(id)
      resolve(path)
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
  if (!conversation.started) return 'Say something in this conversation first.'
  if (isRemote(conversation.id)) return undefined
  if (session?.conversationId === conversation.id) {
    if (session.turn) return 'Wait for the answer first.'
    const old = session
    stopSession()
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
    '--mcp-config', MCP_CONFIG_FILE, '--strict-mcp-config',
    '--allowedTools', 'mcp__glasses__look',
    ...(REMOTE_SETTING_SOURCES ? ['--setting-sources', REMOTE_SETTING_SOURCES] : []),
    ...(MODEL ? ['--model', MODEL] : []),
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
  answers: string[]
}
type Session = { conversationId: string; proc: Subprocess<'pipe', 'pipe', 'inherit'>; turn?: Turn; lastMode: string }

let session: Session | undefined
let modelName = MODEL

function finishTurn(target: Session, text: string, failed: boolean) {
  const turn = target.turn
  if (!turn) return
  target.turn = undefined
  clearTimeout(turn.timer)
  const conversation = store.conversations.find(c => c.id === turn.conversationId)
  if (conversation && !failed) {
    conversation.started = true
    remember(conversation, 'assistant', text)
  }
  log(`→ ${text.slice(0, 80)}`)
  void generateTTS(text).then(audioUrl => {
    broadcast({ type: 'reply', id: nextId(), text, audio_url: audioUrl, conversation: turn.conversationId })
  })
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
      if (event.type === 'system' && event.subtype === 'init' && event.model) modelName = event.model
      if (event.type === 'user' && event.isReplay) target.turn?.unread.delete(event.uuid)
      if (event.type === 'result' && target.turn) {
        const turn = target.turn
        const failed = !!event.is_error
        if (!failed && typeof event.result === 'string' && event.result.trim()) turn.answers.push(event.result.trim())
        if (turn.unread.size === 0) {
          const answer = turn.answers.join(' ')
          const fallback = failed ? 'Sorry, something went wrong on my side. Try again.' : 'Sorry, I could not answer that.'
          finishTurn(target, answer || fallback, failed && !answer)
        }
        if (failed) log(`claude error: ${String(event.result ?? event.subtype).slice(0, 200)}`)
      }
    }
  }
  await target.proc.exited
  log(`claude session ended (${target.conversationId.slice(0, 8)})`)
  if (session === target) session = undefined
  finishTurn(target, 'Sorry, I lost the connection to Claude. Try again.', true)
}

function startSession(conversation: Conversation): Session {
  const args = [
    CLAUDE_BIN, '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--mcp-config', MCP_CONFIG_FILE,
    '--strict-mcp-config',
    '--permission-mode', PERMISSION_MODE,
    '--add-dir', homedir(), // the user asks for work anywhere in their home folder
    '--allowedTools', 'mcp__glasses__look',
    '--append-system-prompt', SYSTEM_PROMPT,
    ...(MODEL ? ['--model', MODEL] : []),
    ...(conversation.started ? ['--resume', conversation.id] : ['--session-id', conversation.id]),
  ]
  const proc = Bun.spawn(args, { cwd: SESSION_DIR, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  const started: Session = { conversationId: conversation.id, proc, lastMode: '' }
  log(`claude session started (${conversation.id.slice(0, 8)}, ${conversation.started ? 'resumed' : 'new'})`)
  void readSession(started)
  return started
}

function stopSession() {
  const old = session
  session = undefined
  if (!old) return
  try { old.proc.stdin.end() } catch {}
  setTimeout(() => { try { old.proc.kill() } catch {} }, 2000)
}

function ensureSession(): Session | undefined {
  const conversation = currentConversation()
  if (session && session.conversationId !== conversation.id) stopSession()
  if (isRemote(conversation.id)) return undefined
  if (!session) session = startSession(conversation)
  return session
}

function selectConversation(id: string): Conversation | undefined {
  const conversation = store.conversations.find(c => c.id === id)
  if (!conversation) return undefined
  if (store.current !== id) {
    store.current = id
    saveStore()
    ensureSession()
  }
  broadcast({ type: 'conversation', id: conversation.id, title: conversation.title })
  return conversation
}

function deliver(text: string, mode: string | undefined, imagePath?: string, lastReplyUnheard = false) {
  const conversation = currentConversation()
  const target = ensureSession()
  if (!target) {
    const notice = 'This conversation is open in Remote Control. Take it back from the conversation list to talk to it here.'
    void generateTTS(notice).then(audioUrl => {
      broadcast({ type: 'reply', id: nextId(), text: notice, audio_url: audioUrl, conversation: conversation.id })
    })
    return
  }
  const spoken = text.trim() || '(no words)'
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
  content.push({ type: 'text', text: `${modeNote}${unheardNote}${additionNote}${spoken}` })

  const timer = setTimeout(() => {
    if (target.turn?.timer === timer) {
      log('claude did not answer in time; restarting the session')
      if (session === target) session = undefined
      try { target.proc.kill() } catch {}
    }
  }, REPLY_TIMEOUT_MS)
  const id = crypto.randomUUID()
  if (target.turn) {
    clearTimeout(target.turn.timer)
    target.turn.timer = timer
    target.turn.unread.add(id)
  } else {
    target.turn = { conversationId: conversation.id, timer, unread: new Set([id]), answers: [] }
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

function saveImage(bytes: Buffer, label: string): string {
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

function isLoopback(req: Request): boolean {
  const host = req.headers.get('host') ?? ''
  return host.startsWith('localhost') || host.startsWith('127.0.0.1')
}

Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',
  idleTimeout: 60,
  async fetch(req, server) {
    const url = new URL(req.url)
    const path = url.pathname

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
        conversation: conversation.title,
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
      if (!isLoopback(req)) return Response.json({ error: 'token only available from localhost' }, { status: 403 })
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
      if (!isLoopback(req)) return new Response('forbidden', { status: 403 })
      const photo = await requestPhoto()
      if (!photo) return Response.json({ error: 'no photo arrived from the phone' }, { status: 504 })
      return Response.json({ path: photo })
    }

    // The phone answers a capture request.
    if (path === '/photo' && req.method === 'POST') {
      const id = url.searchParams.get('id') ?? ''
      const resolve = pendingPhotos.get(id)
      const bytes = Buffer.from(await req.arrayBuffer())
      if (!resolve) return Response.json({ error: 'not waiting for this photo' }, { status: 410 })
      if (bytes.length === 0) {
        resolve(undefined)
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
      return Response.json(conversationList())
    }

    if (path === '/conversations' && req.method === 'POST') {
      const existingEmpty = store.conversations.find(c => !c.started && c.messages.length === 0)
      const conversation = existingEmpty ?? newConversation()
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
      store.conversations.splice(index, 1)
      if (store.conversations.length === 0) store.conversations.push(newConversation())
      if (!store.conversations.some(c => c.id === store.current)) {
        const latest = [...store.conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
        store.current = latest.id
        stopSession()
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
      const conversation = currentConversation()
      ws.send(JSON.stringify({ type: 'status', status: 'connected' }))
      ws.send(JSON.stringify({ type: 'conversation', id: conversation.id, title: conversation.title }))
      ensureSession()
    },
    close: ws => {
      clients.delete(ws)
      log(`phone disconnected (${clients.size} total)`)
    },
    message: (_, raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { text?: string; mode?: string; image?: string; unheard?: boolean }
        const image = msg.image ? saveImage(Buffer.from(msg.image, 'base64'), 'ws') : undefined
        const { text, mode } = splitLegacyText(msg.text?.trim() ?? '')
        if (text || image) deliver(text, msg.mode || mode, image, msg.unheard)
      } catch (e) {
        log(`bad message from phone: ${e}`)
      }
    },
  },
})

void generateTTS('Ready.').then(url => log(`voice: ${url ? 'local voice ready' : 'not running, the phone will use its own voice'}`))
log(`listening on http://0.0.0.0:${PORT}`)
