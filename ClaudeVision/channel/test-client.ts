#!/usr/bin/env bun
/**
 * Fake phone for checking the server by hand.
 * Usage: bun run test-client.ts <port> <token> <photo.jpg>
 */
import { readFileSync } from 'fs'

const [port, token, photo] = process.argv.slice(2)
const base = `http://127.0.0.1:${port}`
const auth = { authorization: `Bearer ${token}` }
let captures = 0
const waiting: ((m: any) => void)[] = []

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`)
ws.onmessage = async event => {
  const m = JSON.parse(String(event.data))
  if (m.type === 'capture') {
    captures++
    await fetch(`${base}/photo?id=${m.id}`, { method: 'POST', headers: auth, body: readFileSync(photo) })
  }
  if (m.type === 'reply') waiting.shift()?.(m)
}
await new Promise(resolve => (ws.onopen = resolve))

async function ask(text: string) {
  const before = captures
  const started = Date.now()
  const reply: any = await new Promise(resolve => {
    waiting.push(resolve)
    ws.send(JSON.stringify({ text, mode: 'General' }))
  })
  console.log(`\nQ: ${text}\nA: ${reply.text}\n   ${((Date.now() - started) / 1000).toFixed(1)}s, photos taken: ${captures - before}, audio: ${reply.audio_url ?? 'none'}`)
  if (reply.audio_url) {
    const audio = await fetch(`${base}${reply.audio_url}`)
    console.log(`   audio ${audio.status} ${(await audio.arrayBuffer()).byteLength} bytes`)
  }
}

async function api(path: string, body?: unknown) {
  const resp = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return resp.json() as Promise<any>
}

await ask('Remember the word marmalade. What is seven times six?')
await ask('Look at what is in front of me. What do you see?')
const first = (await api('/conversations')).current
const created = await api('/conversations', {})
console.log(`\nnew conversation ${created.current !== first}, total ${created.conversations.length}`)
await ask('What word did I ask you to remember? Say none if you do not know.')
const back = await api('/conversations/select', { id: first })
console.log(`\nswitched back, stored messages: ${back.messages.length}`)
await ask('What word did I ask you to remember?')
console.log('\n' + JSON.stringify(await (await fetch(`${base}/health`)).json()))
process.exit(0)
