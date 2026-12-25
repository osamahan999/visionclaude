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
        'Take one photo with the camera of the user\'s glasses (or phone) and see it. Use only when the user asks you to look at, see, read, identify or check something in front of them.',
      inputSchema: { type: 'object', properties: {} },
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
    const { path } = (await resp.json()) as { path: string }
    return { content: [{ type: 'image', data: readFileSync(path).toString('base64'), mimeType: 'image/jpeg' }] }
  } catch (err) {
    return { content: [{ type: 'text', text: `${req.params.name} failed: ${err instanceof Error ? err.message : err}` }], isError: true }
  }
})

await mcp.connect(new StdioServerTransport())
