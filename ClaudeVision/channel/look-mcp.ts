#!/usr/bin/env bun
/**
 * MCP server with Claude's tools for the glasses: photos, music, check-in timers,
 * report modes and the list of handed-off work. The VisionClaude server does the work.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { readFileSync } from 'fs'

const PORT = process.env.VISIONCLAUDE_PORT ?? '18790'
const TOKEN = process.env.VISIONCLAUDE_TOKEN ?? ''

const mcp = new Server({ name: 'glasses', version: '1.0.0' }, { capabilities: { tools: {} } })

const CONVERSATION = process.env.VISIONCLAUDE_CONVERSATION ?? ''

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'look',
      description:
        'Take one photo with the camera of the user\'s glasses (or phone) and see it. Use only when the user asks you to look at, see, read, identify or check something in front of them. Photos wider than 1568px are shrunk before you see them; to read small text, pass crop to see one region at full detail, and use_last_photo to zoom into the photo you just took instead of taking a new one.',
      inputSchema: {
        type: 'object',
        properties: {
          crop: {
            type: 'object',
            description: 'Region to see at full detail, as fractions of the photo from 0 to 1, measured from the top-left corner. Example: the top-right quarter is {"x":0.5,"y":0,"width":0.5,"height":0.5}.',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
            },
            required: ['x', 'y', 'width', 'height'],
          },
          use_last_photo: { type: 'boolean', description: 'Reuse the last photo this tool took instead of taking a new one. Use with crop.' },
        },
      },
    },
    {
      name: 'check_back',
      description:
        'Set a timer that wakes you in this conversation after some seconds, so you can look in on work you handed to a subagent or another session. Call it every time you hand work off, and again from a check-in while the work is still running.',
      inputSchema: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'How long to wait, 10 to 3600. Pick it from how long the work should take.' },
          about: { type: 'string', description: 'Which work to look in on and where it is running, in a few words.' },
        },
        required: ['seconds', 'about'],
      },
    },
    {
      name: 'set_report_mode',
      description:
        'Set how much you say while work runs. "updates": you are asked for a one-sentence progress line every every_seconds while work is running. "hands_off": you stay quiet until work is finished, has failed or needs the user. Use when the user asks for either behavior in any wording.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['updates', 'hands_off'] },
          every_seconds: { type: 'number', description: 'Updates mode only: seconds between progress lines, 15 to 600. Default 45.' },
        },
        required: ['mode'],
      },
    },
    {
      name: 'music',
      description:
        'Play and control Spotify on the user\'s phone. "play" finds query and plays it now; "queue" plays a song after the current one; "resume", "pause", "next", "previous" and "now_playing" need no query.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['play', 'queue', 'resume', 'pause', 'next', 'previous', 'now_playing'] },
          query: { type: 'string', description: 'What to find: song title and artist work best. Not raw lyrics.' },
          kind: { type: 'string', enum: ['track', 'artist', 'album', 'playlist'], description: 'What query names. Default track. The user\'s own playlists are searched first.' },
          device: { type: 'string', description: 'Only when the user names another device to play on.' },
        },
        required: ['action'],
      },
    },
    {
      name: 'my_work',
      description:
        'List the work you handed to subagents and other sessions, in this and your other conversations, with the latest steps of each subagent and your pending check-ins.',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}))

// ── Seeing big photos ───────────────────────────────────────────────────────
// Claude's API shrinks images whose long edge is over about 1568px, and refuses images
// over 5MB, so a full 12MP glasses photo is shrunk (or cropped) before it is sent.
// The full-resolution file stays on disk untouched. Needs ImageMagick (`magick`);
// without it the photo is sent as it is.
const MAX_SIDE = 1568
let lastPhotoPath: string | undefined

type Crop = { x: number; y: number; width: number; height: number }

function parseCrop(raw: unknown): Crop | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const c = raw as Record<string, unknown>
  const n = (v: unknown) => Math.min(Math.max(Number(v) || 0, 0), 1)
  const x = n(c.x), y = n(c.y)
  const width = Math.min(n(c.width), 1 - x), height = Math.min(n(c.height), 1 - y)
  if (width <= 0 || height <= 0) return undefined
  if (x === 0 && y === 0 && width === 1 && height === 1) return undefined
  return { x, y, width, height }
}

async function magick(args: string[]): Promise<Buffer | undefined> {
  try {
    const proc = Bun.spawn(['magick', ...args], { stdout: 'pipe', stderr: 'ignore' })
    const out = Buffer.from(await new Response(proc.stdout).arrayBuffer())
    return (await proc.exited) === 0 && out.length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

async function lookResult(path: string, crop: Crop | undefined) {
  const original = readFileSync(path)
  // Width and height after EXIF rotation, so crop fractions match what Claude saw.
  const size = (await magick([path, '-auto-orient', '-format', '%w %h', 'info:']))?.toString().trim().split(' ').map(Number)
  const [w, h] = size && size.length === 2 && size.every(v => v > 0) ? size : [0, 0]
  const note = (text: string) => ({ type: 'text' as const, text })
  const image = (data: Buffer) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' })

  if (!w) return { content: [image(original)] }
  if (!crop) {
    // Small photos (the 1440x1080 production default) go out byte-for-byte as before.
    if (Math.max(w, h) <= MAX_SIDE && original.length < 3_500_000) return { content: [image(original)] }
    const shrunk = await magick([path, '-auto-orient', '-resize', `${MAX_SIDE}x${MAX_SIDE}>`, '-quality', '90', 'jpeg:-'])
    return {
      content: [
        image(shrunk ?? original),
        note(`Photo is ${w}x${h}, shown shrunk. Full file: ${path}. To read small text, call look again with use_last_photo and a crop.`),
      ],
    }
  }
  const cw = Math.max(1, Math.round(crop.width * w)), ch = Math.max(1, Math.round(crop.height * h))
  const cx = Math.round(crop.x * w), cy = Math.round(crop.y * h)
  const cropped = await magick([
    path, '-auto-orient', '-crop', `${cw}x${ch}+${cx}+${cy}`, '+repage',
    '-resize', `${MAX_SIDE}x${MAX_SIDE}>`, '-quality', '92', 'jpeg:-',
  ])
  if (!cropped) return { content: [image(original), note('Could not crop the photo; this is the whole photo.')] }
  const scaled = Math.max(cw, ch) > MAX_SIDE ? ', shrunk to fit; crop a smaller region for more detail' : ' at full detail'
  return { content: [image(cropped), note(`Region ${cw}x${ch} at (${cx},${cy}) of the ${w}x${h} photo${scaled}. Full file: ${path}.`)] }
}

async function callServer(path: string, body: unknown) {
  const resp = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { ok: resp.ok, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> }
}

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    if (req.params.name === 'check_back') {
      const result = await callServer('/internal/check-back', { conversation: CONVERSATION, seconds: args.seconds, about: args.about })
      const text = result.ok ? `Timer set: you will be woken in ${result.body.seconds} seconds.` : `Could not set the timer: ${result.body.error ?? 'unknown error'}`
      return { content: [{ type: 'text', text }], isError: !result.ok }
    }
    if (req.params.name === 'set_report_mode') {
      const result = await callServer('/internal/report-mode', { conversation: CONVERSATION, mode: args.mode, every_seconds: args.every_seconds })
      const text = result.ok
        ? `Report mode is now ${result.body.mode}${result.body.mode === 'updates' ? `, a progress line every ${result.body.every_seconds} seconds while work runs` : ''}.`
        : `Could not set the mode: ${result.body.error ?? 'unknown error'}`
      return { content: [{ type: 'text', text }], isError: !result.ok }
    }
    if (req.params.name === 'music') {
      const result = await callServer('/internal/music', args)
      return { content: [{ type: 'text', text: String(result.body.text ?? 'Spotify did not answer.') }], isError: result.body.ok !== true }
    }
    if (req.params.name === 'my_work') {
      const result = await callServer('/internal/work', {})
      return { content: [{ type: 'text', text: String(result.body.report ?? 'Could not read the list.') }], isError: !result.ok }
    }
    if (req.params.name !== 'look') {
      return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true }
    }
    let path: string
    if (args.use_last_photo === true && lastPhotoPath) {
      path = lastPhotoPath
    } else {
      const resp = await fetch(`http://127.0.0.1:${PORT}/internal/look`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      if (!resp.ok) {
        return {
          content: [{ type: 'text', text: 'No photo arrived. The camera is not connected or did not respond; tell the user briefly.' }],
          isError: true,
        }
      }
      path = ((await resp.json()) as { path: string }).path
      lastPhotoPath = path
    }
    return await lookResult(path, parseCrop(args.crop))
  } catch (err) {
    return { content: [{ type: 'text', text: `${req.params.name} failed: ${err instanceof Error ? err.message : err}` }], isError: true }
  }
})

await mcp.connect(new StdioServerTransport())
