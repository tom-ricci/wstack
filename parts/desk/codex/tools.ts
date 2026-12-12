#!/usr/bin/env bun
/**
 * wstack-codex-tools: the office's tools for a Codex session, as an MCP server on stdio. Codex runs
 * it (mcp_servers.discord in its config), and it passes every call on to the desk over the desk's
 * socket (codex.sock in WSTACK_STATE_DIR), the way Claude Code's session reaches the same tools
 * inside the desk. The server's instructions are the post office's, as Claude Code is given them.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { join } from 'path'

const socket = join(process.env.WSTACK_STATE_DIR ?? join(process.env.HOME ?? '.', '.local', 'state', 'wstack'), 'codex.sock')
const desk = async (path: string, body?: unknown) => {
  const response = await fetch(`http://desk${path}`, { unix: socket, method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) } as RequestInit)
  if (!response.ok) throw new Error(`the desk answered ${response.status} to ${path}`)
  return response
}

const instructions = await (await desk('/instructions')).text()
const server = new Server({ name: 'discord', version: '0.1.0' }, { capabilities: { tools: {} }, instructions })
server.setRequestHandler(ListToolsRequestSchema, async () => (await (await desk('/tools/list', {})).json()) as never)
server.setRequestHandler(CallToolRequestSchema, async request => (await (await desk('/tools/call', { name: request.params.name, arguments: request.params.arguments })).json()) as never)
await server.connect(new StdioServerTransport())
