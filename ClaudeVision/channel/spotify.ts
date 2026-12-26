/**
 * Spotify for the glasses: find music and control playback on the user's own devices.
 *
 * Link an account once with:  bun spotify.ts login <client id>
 * That keeps a refresh token in spotify.json in the state directory. Needs Spotify Premium.
 */

import { readFileSync, writeFileSync, renameSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const STATE_DIR = process.env.VISIONCLAUDE_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'visionclaude')
const ACCOUNT_FILE = join(STATE_DIR, 'spotify.json')
const API = process.env.VISIONCLAUDE_SPOTIFY_API ?? 'https://api.spotify.com/v1'
const ACCOUNTS = process.env.VISIONCLAUDE_SPOTIFY_ACCOUNTS ?? 'https://accounts.spotify.com'
const LOGIN_PORT = 18792
const REDIRECT = `http://127.0.0.1:${LOGIN_PORT}/callback`
const SCOPES = 'user-read-playback-state user-modify-playback-state user-read-currently-playing playlist-read-private playlist-read-collaborative'

type Account = { clientId: string; refreshToken: string }
type Device = { id: string | null; name: string; type: string; is_active: boolean; is_restricted: boolean }
type Item = { name: string; uri: string; artists?: { name: string }[]; album?: { uri: string }; owner?: { display_name?: string } }

export type MusicRequest = {
  action?: string
  query?: string
  kind?: string
  device?: string
}

/** A problem to tell the user about, in words that can be spoken. */
class MusicError extends Error {}

function readAccount(): Account {
  try {
    return JSON.parse(readFileSync(ACCOUNT_FILE, 'utf8'))
  } catch {
    throw new MusicError('Spotify is not linked yet. It is linked once from a computer.')
  }
}

function saveAccount(account: Account) {
  writeFileSync(`${ACCOUNT_FILE}.tmp`, JSON.stringify(account), { mode: 0o600 })
  renameSync(`${ACCOUNT_FILE}.tmp`, ACCOUNT_FILE)
}

async function requestToken(body: Record<string, string>) {
  const resp = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(8000),
  })
  const result = (await resp.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string }
  if (!resp.ok || !result.access_token) {
    throw new MusicError(result.error === 'invalid_grant' ? 'The Spotify link has expired and must be made again from a computer.' : `Spotify did not accept the login (${result.error ?? resp.status}).`)
  }
  return result
}

let access: { token: string; until: number; account: string } | undefined

let renewing: Promise<string> | undefined

/** Requests made together share one renewal: a refresh token can only be used once. */
function accessToken(): Promise<string> {
  renewing ??= currentToken().finally(() => { renewing = undefined })
  return renewing
}

async function currentToken(): Promise<string> {
  const account = readAccount()
  if (access && access.account === account.clientId && access.until > Date.now()) return access.token
  const result = await requestToken({ grant_type: 'refresh_token', refresh_token: account.refreshToken, client_id: account.clientId })
  // Spotify can replace the refresh token on every use
  if (result.refresh_token && result.refresh_token !== account.refreshToken) saveAccount({ ...account, refreshToken: result.refresh_token })
  access = { token: result.access_token!, until: Date.now() + ((result.expires_in ?? 3600) - 60) * 1000, account: account.clientId }
  return access.token
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T | undefined> {
  const resp = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${await accessToken()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  })
  const text = await resp.text()
  let result: any
  try { result = text ? JSON.parse(text) : undefined } catch {}
  if (resp.ok) return result
  if (resp.status === 401) access = undefined
  const reason = result?.error?.reason
  if (reason === 'NO_ACTIVE_DEVICE') throw new MusicError(NO_DEVICE)
  if (reason === 'PREMIUM_REQUIRED') throw new MusicError('Spotify says this needs a Premium account.')
  if (resp.status === 429) throw new MusicError('Spotify is asking for a pause between requests. Try again in a minute.')
  throw new MusicError(`Spotify refused that: ${result?.error?.message ?? resp.status}`)
}

const NO_DEVICE = 'Spotify is not open on the phone. Ask the user to open the Spotify app once, then try again.'
const NO_DEVICE_ASKED = 'Spotify is not open on the phone. The glasses app tried to open it and sent a notification; ask the user to tap it (or open Spotify), then try again.'

/** Set by the server: asks the phone app to open Spotify (directly if on screen, else by a notification). */
let askPhoneToOpen: (() => void) | undefined
export function onSpotifyClosed(ask: () => void) { askPhoneToOpen = ask }

async function listDevices(): Promise<Device[]> {
  return ((await api<{ devices: Device[] }>('GET', '/me/player/devices'))?.devices ?? []).filter(d => d.id && !d.is_restricted)
}

/** Opens Spotify on the phone and waits for it to show up as a device. */
async function wakePhone(): Promise<Device | undefined> {
  if (!askPhoneToOpen) return undefined
  askPhoneToOpen()
  for (let i = 0; i < 10; i++) {
    await Bun.sleep(1500)
    const devices = await listDevices()
    const device = devices.find(d => d.type === 'Smartphone') ?? devices.find(d => d.is_active)
    if (device) return device
  }
  throw new MusicError(NO_DEVICE_ASKED)
}

/** The device to play on: the one named, else the one in use, else the phone. */
async function chooseDevice(name?: string): Promise<string> {
  const devices = await listDevices()
  if (name) {
    const wanted = devices.find(d => d.name.toLowerCase().includes(name.toLowerCase()))
    if (!wanted) throw new MusicError(`Spotify does not see a device called ${name}. It sees: ${devices.map(d => d.name).join(', ') || 'none'}.`)
    return wanted.id!
  }
  const device = devices.find(d => d.is_active) ?? devices.find(d => d.type === 'Smartphone') ?? await wakePhone()
  if (!device) throw new MusicError(NO_DEVICE)
  return device.id!
}

const KINDS = ['track', 'artist', 'album', 'playlist']

function describe(item: Item): string {
  const by = item.artists?.map(a => a.name).join(', ')
  return by ? `${item.name} by ${by}` : item.name
}

async function find(query: string, kind: string): Promise<Item> {
  if (kind === 'playlist') {
    const own = await api<{ items: (Item | null)[] }>('GET', '/me/playlists?limit=50')
    const match = own?.items.find(p => p?.name.toLowerCase().includes(query.toLowerCase()))
    if (match) return match
  }
  const found = await api<Record<string, { items: (Item | null)[] }>>('GET', `/search?${new URLSearchParams({ q: query, type: kind, limit: '5' })}`)
  const item = found?.[`${kind}s`]?.items.find(i => i)
  if (!item) throw new MusicError(`Spotify found nothing for ${query}.`)
  return item
}

async function run(request: MusicRequest): Promise<string> {
  const kind = KINDS.includes(request.kind ?? '') ? request.kind! : 'track'
  const query = request.query?.trim() ?? ''
  switch (request.action) {
    case 'play': {
      if (!query) return run({ ...request, action: 'resume' })
      const [item, device] = await Promise.all([find(query, kind), chooseDevice(request.device)])
      // A song is played from its album, so music goes on after it
      const what = kind !== 'track' ? { context_uri: item.uri }
        : item.album ? { context_uri: item.album.uri, offset: { uri: item.uri } } : { uris: [item.uri] }
      await api('PUT', `/me/player/play?device_id=${encodeURIComponent(device)}`, what)
      return `Now playing ${describe(item)}.`
    }
    case 'queue': {
      if (!query) throw new MusicError('Which song should be queued?')
      const [item, device] = await Promise.all([find(query, 'track'), chooseDevice(request.device)])
      await api('POST', `/me/player/queue?${new URLSearchParams({ uri: item.uri, device_id: device })}`)
      return `Queued ${describe(item)}.`
    }
    case 'resume':
      await api('PUT', `/me/player/play?device_id=${encodeURIComponent(await chooseDevice(request.device))}`)
      return 'Playing.'
    case 'pause':
      await api('PUT', '/me/player/pause')
      return 'Paused.'
    case 'next':
      await api('POST', '/me/player/next')
      return 'Skipped.'
    case 'previous':
      await api('POST', '/me/player/previous')
      return 'Went back.'
    case 'now_playing': {
      const now = await api<{ is_playing: boolean; item: Item | null; device?: Device }>('GET', '/me/player')
      if (!now?.item) return 'Nothing is playing.'
      return `${now.is_playing ? 'Playing' : 'Paused'}: ${describe(now.item)}${now.device ? ` on ${now.device.name}` : ''}.`
    }
    default:
      throw new MusicError('action must be play, queue, resume, pause, next, previous or now_playing')
  }
}

// In the order they were asked for
let last: Promise<unknown> = Promise.resolve()

export function music(request: MusicRequest): Promise<{ ok: boolean; text: string }> {
  const result = last.then(() => run(request)).then(
    text => ({ ok: true, text }),
    error => ({ ok: false, text: error instanceof MusicError ? error.message : `Spotify could not be reached: ${error instanceof Error ? error.message : error}` }),
  )
  last = result
  return result
}

// ── Linking an account ──────────────────────────────────────────────────────
async function login(clientId: string) {
  const random = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url')
  const verifier = random(48)
  const state = random(16)
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url')
  const done = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: LOGIN_PORT,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) return new Response('Not found', { status: 404 })
      const code = url.searchParams.get('code')
      if (!code) return new Response(`Spotify was not linked: ${url.searchParams.get('error') ?? 'no code'}`)
      try {
        const result = await requestToken({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
        if (!result.refresh_token) throw new MusicError('Spotify sent no lasting login.')
        saveAccount({ clientId, refreshToken: result.refresh_token })
        setTimeout(done.resolve, 300)
        return new Response('Spotify is linked to your glasses. You can close this page.')
      } catch (error) {
        return new Response(`Spotify was not linked: ${error instanceof Error ? error.message : error}`)
      }
    },
  })
  console.log(`Open this page in your browser:\n${ACCOUNTS}/authorize?${new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES,
    state, code_challenge_method: 'S256', code_challenge: challenge,
  })}`)
  await done.promise
  server.stop()
  console.log('Spotify is linked.')
}

if (import.meta.main) {
  const [command, clientId] = process.argv.slice(2)
  if (command !== 'login' || !/^[0-9a-f]{32}$/i.test(clientId ?? '')) {
    console.error('usage: bun spotify.ts login <client id>')
    process.exit(1)
  }
  await login(clientId!)
  process.exit(0)
}
