#!/usr/bin/env bun
/**
 * MCP server that gives Claude one tool, `look`: ask the VisionClaude server
 * for a photo from the phone or glasses camera and return it as an image.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { readFileSync } from 'fs'

const PORT = process.env.VISIONCLAUDE_PORT ?? '18790'
const TOKEN = process.env.VISIONCLAUDE_TOKEN ?? ''

const mcp = new Server({ name: 'glasses', version: '1.0.0' }, { capabilities: { tools: {} } })

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'look',
      description:
        'Take one photo with the camera of the user\'s glasses (or phone) and see it. Use only when the user asks you to look at, see, read, identify or check something in front of them.',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  if (req.params.name !== 'look') {
    return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true }
  }
  try {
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
    return { content: [{ type: 'text', text: `look failed: ${err instanceof Error ? err.message : err}` }], isError: true }
  }
})

await mcp.connect(new StdioServerTransport())
