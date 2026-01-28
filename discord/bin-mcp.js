#!/usr/bin/env node

// MCP Server entrypoint for Kimaki
// Usage: kimaki-mcp [--port <port>] [--show-token]
// Or: npx kimaki mcp [--port <port>]
//
// This server exposes ALL registered projects via MCP protocol.
// Use list_projects tool to see available projects.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const NODE_PATH = process.execPath
const CLI_PATH = join(__dirname, 'dist', 'cli.js')

const child = spawn(NODE_PATH, [CLI_PATH, 'mcp', ...process.argv.slice(2)], {
  stdio: 'inherit'
})

child.on('exit', (code) => {
  process.exit(code || 0)
})

child.on('error', (err) => {
  console.error('Failed to start MCP server:', err)
  process.exit(1)
})
