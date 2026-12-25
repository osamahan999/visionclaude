/**
 * Private conversations with a model on this machine.
 *
 * Nothing said here may leave the house: the model server must be on this machine, the only tool
 * is a photo that is only ever held in memory, and what is said is never logged.
 */

import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const URL_BASE = process.env.VISIONCLAUDE_LOCAL_URL ?? 'http://127.0.0.1:8080/v1'
const KEY_FILE = process.env.VISIONCLAUDE_LOCAL_KEY_FILE ?? join(homedir(), 'models', 'llama-api-key')
export const LOCAL_MODEL = process.env.VISIONCLAUDE_LOCAL_MODEL ?? 'qwen3.6-35b-a3b-abliterated'
const MAX_HISTORY_CHARACTERS = 40_000
const TIMEOUT_MS = 180_000 // the model may have to be loaded first

const PROMPT = 'You are talking with the user through their smart glasses. What you write is read aloud, so use plain spoken sentences without markdown, lists or emoji. Keep answers short, one to three sentences, unless the user wants more. Their words come from speech recognition and may be slightly garbled; answer the likely meaning. You have a camera: calling look takes a photo through their glasses and shows it to you. Whenever they ask you to take a photo, look, or see something, or a photo would answer the question, call look at once. Never ask whether you should, and never say that you cannot see or take photos, even if you said so earlier. They can also send you a photo with the photo button. When you have a photo, read every label and detail in it. You cannot search the web or do anything else outside this conversation, so say so if asked.'

const LOOK = {
  type: 'function',
  function: {
    name: 'look',
    description: 'Take one photo with the camera of the glasses and see it. Use it when the user asks you to look at, see, read, identify or check something in front of them, or asks about "this" or "that" and nothing said before explains it, or asks for a photo in any way, such as "can you take a photo".',
    parameters: { type: 'object', properties: {} },
  },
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

async function complete(messages: Turn[], maxTokens: number, signal: AbortSignal, tools?: unknown[]) {
  let key = ''
  try { key = readFileSync(KEY_FILE, 'utf8').trim() } catch {}
  const resp = await fetch(`${onThisMachine()}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: LOCAL_MODEL, messages, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false }, ...(tools ? { tools } : {}) }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  })
  if (!resp.ok) throw new Error(`model server status ${resp.status}`)
  const body = await resp.json() as { choices?: { message?: { content?: string | null; tool_calls?: { function?: { name?: string } }[] } }[] }
  const message = body.choices?.[0]?.message
  return {
    text: (message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(),
    wantsToLook: message?.tool_calls?.some(call => call.function?.name === 'look') ?? false,
  }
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

/** `look` takes a photo, adds it to the conversation and returns it, or undefined without a camera. */
export async function localReply(history: LocalMessage[], look: () => Promise<Buffer | undefined>, signal: AbortSignal): Promise<string> {
  const system: Turn = { role: 'system', content: [{ type: 'text', text: PROMPT }] }
  const first = await complete([system, ...toTurns(history)], 1500, signal, [LOOK])
  if (!first.wantsToLook || signal.aborted) return first.text
  const photo = await look()
  if (!photo) return 'I could not get a photo. The camera is not connected or did not answer.'
  // The same tools again, so the model does not have to read the photo anew for the next question
  const second = await complete([system, ...toTurns([...history, { role: 'user', content: '', photo }])], 1500, signal, [LOOK])
  return second.text
}

/** Have the model in memory before the first question. */
export function loadLocalModel() {
  void complete([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }], 1, new AbortController().signal).catch(() => {})
}
