// MCP Server for Kimaki - exposes OpenCode capabilities via Model Context Protocol
// Can be used by MCP-compatible clients like Manus AI, Claude Desktop, Cursor, etc.
// Shares the same OpenCode server instances as the Discord bot.
//
// This server is PROJECT-AGNOSTIC - it can access ANY registered project.
// Projects are registered via Discord channels or the `add-project` CLI command.
//
// Authentication:
// - HTTP mode: Requires bearer token via Authorization header
// - Token is read from KIMAKI_MCP_TOKEN env var or generated and stored in data dir

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { initializeOpencodeForDirectory } from './opencode.js'
import { ShareMarkdown } from './markdown.js'
import { getAllProjectDirectories } from './database.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import { formatDistanceToNow } from './utils.js'
import type { AssistantMessage, OpencodeClient, Provider } from '@opencode-ai/sdk'
import * as errore from 'errore'
import { getDataDir } from './config.js'

function logToFile(message: string) {
  const logPath = path.join(process.cwd(), 'tmp', 'mcp-server.log')
  const logDir = path.dirname(logPath)
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true })
  }
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`)
}

function getMcpTokenPath(): string {
  return path.join(getDataDir(), 'mcp-token')
}

export function getOrCreateMcpToken(): string {
  const envToken = process.env.KIMAKI_MCP_TOKEN
  if (envToken) {
    return envToken
  }

  const tokenPath = getMcpTokenPath()
  if (fs.existsSync(tokenPath)) {
    return fs.readFileSync(tokenPath, 'utf-8').trim()
  }

  const token = crypto.randomBytes(32).toString('hex')
  const dataDir = getDataDir()
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true })
  }
  fs.writeFileSync(tokenPath, token, { mode: 0o600 })
  return token
}

export function validateMcpToken(providedToken: string): boolean {
  const expectedToken = getOrCreateMcpToken()
  if (providedToken.length !== expectedToken.length) {
    return false
  }
  return crypto.timingSafeEqual(Buffer.from(providedToken), Buffer.from(expectedToken))
}

export type McpServerOptions = {
  name?: string
  version?: string
}

type ClientResult =
  | { ok: true; client: OpencodeClient }
  | { ok: false; error: string }

async function getClientForDirectory(directory: string): Promise<ClientResult> {
  if (!fs.existsSync(directory)) {
    return { ok: false, error: `Directory does not exist: ${directory}` }
  }

  const getClient = await initializeOpencodeForDirectory(directory)
  if (getClient instanceof Error) {
    return { ok: false, error: `Failed to initialize OpenCode for ${directory}: ${getClient.message}` }
  }

  return { ok: true, client: getClient() }
}

async function getSessionModel(
  client: OpencodeClient,
  sessionId: string,
): Promise<{ providerID: string; modelID: string } | undefined> {
  const res = await client.session.messages({ path: { id: sessionId } })
  const data = res.data
  if (!data || data.length === 0) {
    return undefined
  }
  for (let i = data.length - 1; i >= 0; i--) {
    const info = data?.[i]?.info
    if (info?.role === 'assistant') {
      const ai = info as AssistantMessage
      if (!ai.summary && ai.providerID && ai.modelID) {
        return { providerID: ai.providerID, modelID: ai.modelID }
      }
    }
  }
  return undefined
}

export async function createKimakiMcpServer({
  name = 'kimaki-opencode',
  version = '1.0.0',
}: McpServerOptions = {}) {
  const server = new McpServer(
    {
      name,
      version,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  )

  server.registerTool(
    'list_projects',
    {
      title: 'List Projects',
      description:
        'List all registered project directories. Use the directory path in other tools to interact with a specific project.',
      inputSchema: {},
    },
    async (): Promise<CallToolResult> => {
      try {
        const projects = getAllProjectDirectories()

        if (projects.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: 'No projects registered. Use `kimaki add-project <directory>` or the Discord `/add-project` command to register projects.',
              },
            ],
          }
        }

        const formatted = projects.map((p) => `- ${p}`).join('\n')

        return {
          content: [
            {
              type: 'text',
              text: `Found ${projects.length} registered project(s):\n\n${formatted}\n\nUse the directory path in other tools like create_session, list_sessions, etc.`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to list projects'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'create_session',
    {
      title: 'Create OpenCode Session',
      description:
        'Start a new OpenCode coding session with an initial message. The AI agent will read/edit files, run commands, and complete the task.',
      inputSchema: {
        directory: z.string().describe('The project directory path (from list_projects)'),
        message: z.string().describe('The initial message/task to start the session with'),
        title: z.string().optional().describe('Optional title for the session'),
      },
    },
    async ({ directory, message, title }): Promise<CallToolResult> => {
      if (!message.trim()) {
        return {
          content: [{ type: 'text', text: 'Error: message must be a non-empty string' }],
          isError: true,
        }
      }

      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const session = await client.session.create({
          body: {
            title: title || message.slice(0, 50),
          },
        })

        if (!session.data) {
          return {
            content: [{ type: 'text', text: 'Failed to create session' }],
            isError: true,
          }
        }

        await client.session.prompt({
          path: { id: session.data.id },
          body: {
            parts: [{ type: 'text', text: message }],
          },
        })

        const markdownRenderer = new ShareMarkdown(client)
        const markdownResult = await markdownRenderer.generate({
          sessionID: session.data.id,
          lastAssistantOnly: true,
        })

        return {
          content: [
            {
              type: 'text',
              text: `Session created: ${session.data.id}\nProject: ${directory}\nTitle: ${session.data.title}\n\n${errore.unwrapOr(markdownResult, 'Response pending...')}`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to create session'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'send_message',
    {
      title: 'Send Message to Session',
      description: 'Send a message to an existing OpenCode session',
      inputSchema: {
        directory: z.string().describe('The project directory path'),
        sessionId: z.string().describe('The session ID to send message to'),
        message: z.string().describe('The message text to send'),
      },
    },
    async ({ directory, sessionId, message }): Promise<CallToolResult> => {
      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const sessionModel = await getSessionModel(client, sessionId)

        await client.session.prompt({
          path: { id: sessionId },
          body: {
            parts: [{ type: 'text', text: message }],
            model: sessionModel,
          },
        })

        const markdownRenderer = new ShareMarkdown(client)
        const markdownResult = await markdownRenderer.generate({
          sessionID: sessionId,
          lastAssistantOnly: true,
        })

        return {
          content: [
            {
              type: 'text',
              text: errore.unwrapOr(markdownResult, 'Message sent, response pending...'),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to send message'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'list_sessions',
    {
      title: 'List Sessions',
      description: 'Get a list of available OpenCode sessions for a project, sorted by most recent',
      inputSchema: {
        directory: z.string().describe('The project directory path'),
      },
    },
    async ({ directory }): Promise<CallToolResult> => {
      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const sessions = await client.session.list()

        if (!sessions.data) {
          return {
            content: [{ type: 'text', text: 'No sessions found' }],
          }
        }

        const sortedSessions = [...sessions.data]
          .sort((a, b) => {
            return b.time.updated - a.time.updated
          })
          .slice(0, 20)

        const sessionList = await Promise.all(
          sortedSessions.map(async (session) => {
            const finishedAt = session.time.updated
            const status = await (async () => {
              if (session.revert) {
                return 'error'
              }
              const messagesResponse = await client.session.messages({
                path: { id: session.id },
              })
              const messages = messagesResponse.data || []
              const lastMessage = messages[messages.length - 1]
              if (lastMessage?.info.role === 'assistant' && !lastMessage.info.time.completed) {
                return 'in_progress'
              }
              return 'finished'
            })()

            return {
              id: session.id,
              folder: session.directory,
              status,
              finishedAt: formatDistanceToNow(new Date(finishedAt)),
              title: session.title,
            }
          }),
        )

        const formatted = sessionList
          .map((s) => `- [${s.status}] ${s.id}: "${s.title}" (${s.finishedAt})`)
          .join('\n')

        return {
          content: [
            {
              type: 'text',
              text: `Found ${sessionList.length} sessions in ${directory}:\n\n${formatted}`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to list sessions'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'read_session',
    {
      title: 'Read Session Messages',
      description: 'Read messages from an OpenCode session',
      inputSchema: {
        directory: z.string().describe('The project directory path'),
        sessionId: z.string().describe('The session ID to read messages from'),
        lastAssistantOnly: z
          .boolean()
          .optional()
          .describe('Only read the last assistant message (default: false)'),
      },
    },
    async ({ directory, sessionId, lastAssistantOnly = false }): Promise<CallToolResult> => {
      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const markdownRenderer = new ShareMarkdown(client)
        const markdownResult = await markdownRenderer.generate({
          sessionID: sessionId,
          lastAssistantOnly,
        })

        if (markdownResult instanceof Error) {
          return {
            content: [{ type: 'text', text: `Error: ${markdownResult.message}` }],
            isError: true,
          }
        }

        const messages = await client.session.messages({ path: { id: sessionId } })
        const lastMessage = messages.data?.[messages.data.length - 1]
        const status =
          lastMessage?.info.role === 'assistant' &&
          lastMessage?.info.time &&
          'completed' in lastMessage.info.time &&
          !lastMessage.info.time.completed
            ? 'in_progress'
            : 'completed'

        return {
          content: [
            {
              type: 'text',
              text: `Status: ${status}\n\n${markdownResult}`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to read session'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'abort_session',
    {
      title: 'Abort Session',
      description: 'Abort/stop an in-progress OpenCode session',
      inputSchema: {
        directory: z.string().describe('The project directory path'),
        sessionId: z.string().describe('The session ID to abort'),
      },
    },
    async ({ directory, sessionId }): Promise<CallToolResult> => {
      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const abortResult = await client.session.abort({
          path: { id: sessionId },
        })

        if (!abortResult.data) {
          return {
            content: [{ type: 'text', text: 'Failed to abort session' }],
            isError: true,
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: `Session ${sessionId} aborted successfully`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to abort session'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'search_files',
    {
      title: 'Search Files',
      description: 'Search for files in a project directory',
      inputSchema: {
        directory: z.string().describe('The project directory path'),
        query: z.string().describe('The search query for files'),
        folder: z.string().optional().describe('Subfolder to search in (optional)'),
      },
    },
    async ({ directory, query, folder }): Promise<CallToolResult> => {
      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const results = await client.find.files({
          query: {
            query,
            directory: folder,
          },
        })

        const files = results.data || []
        if (files.length === 0) {
          return {
            content: [{ type: 'text', text: 'No files found' }],
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: `Found ${files.length} files:\n\n${files.map((f: string) => `- ${f}`).join('\n')}`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to search files'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'get_models',
    {
      title: 'Get Available Models',
      description: 'Get all available AI models from all providers for a project',
      inputSchema: {
        directory: z.string().describe('The project directory path'),
      },
    },
    async ({ directory }): Promise<CallToolResult> => {
      const result = await getClientForDirectory(directory)
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `Error: ${result.error}` }],
          isError: true,
        }
      }
      const client = result.client

      try {
        const providersResponse = await client.config.providers({})
        const providers: Provider[] = providersResponse.data?.providers || []

        const models: Array<{ providerId: string; modelId: string }> = []

        providers.forEach((provider) => {
          if (provider.models && typeof provider.models === 'object') {
            Object.entries(provider.models).forEach(([modelId]) => {
              models.push({
                providerId: provider.id,
                modelId: modelId,
              })
            })
          }
        })

        const formatted = models.map((m) => `- ${m.providerId}/${m.modelId}`).join('\n')

        return {
          content: [
            {
              type: 'text',
              text: `Found ${models.length} models:\n\n${formatted}`,
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Failed to fetch models'}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.registerResource(
    'projects',
    'kimaki://projects',
    {
      title: 'Registered Projects',
      description: 'List of all registered project directories',
      mimeType: 'application/json',
    },
    async () => {
      const projects = getAllProjectDirectories()
      return {
        contents: [
          {
            uri: 'kimaki://projects',
            text: JSON.stringify({ projects }, null, 2),
          },
        ],
      }
    },
  )

  return server
}

export async function startMcpServer(options: McpServerOptions & { port?: number } = {}) {
  const { port } = options

  if (port) {
    return startMcpHttpServer({ ...options, port })
  }

  logToFile(`Starting MCP server (stdio transport)`)

  const server = await createKimakiMcpServer(options)
  const transport = new StdioServerTransport()

  await server.connect(transport)

  logToFile('MCP server connected via stdio')

  return server
}

export async function startMcpHttpServer(
  options: McpServerOptions & { port: number; host?: string },
) {
  const { port, host = '127.0.0.1' } = options
  const token = getOrCreateMcpToken()

  logToFile(`Starting MCP HTTP server on ${host}:${port}`)
  logToFile(`MCP Token: ${token}`)

  const server = await createKimakiMcpServer(options)

  const transports = new Map<string, StreamableHTTPServerTransport>()

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`)

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok' }))
      return
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404)
      res.end('Not Found')
      return
    }

    const authHeader = req.headers.authorization
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Missing or invalid Authorization header' }))
      return
    }

    const providedToken = authHeader.slice(7)
    if (!validateMcpToken(providedToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid token' }))
      return
    }

    const sessionId = req.headers['mcp-session-id'] as string | undefined

    if (req.method === 'POST') {
      let transport = sessionId ? transports.get(sessionId) : undefined

      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
        })

        await server.connect(transport)

        transport.onclose = () => {
          if (transport?.sessionId) {
            transports.delete(transport.sessionId)
          }
        }
      }

      await transport.handleRequest(req, res)

      if (transport.sessionId && !transports.has(transport.sessionId)) {
        transports.set(transport.sessionId, transport)
      }
    } else if (req.method === 'GET') {
      if (!sessionId || !transports.has(sessionId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid or missing session ID' }))
        return
      }

      const transport = transports.get(sessionId)!
      await transport.handleRequest(req, res)
    } else {
      res.writeHead(405)
      res.end('Method Not Allowed')
    }
  })

  httpServer.listen(port, host, () => {
    logToFile(`MCP HTTP server listening on http://${host}:${port}/mcp`)
    logToFile(`Use Authorization: Bearer ${token}`)
  })

  return { server, httpServer, token }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const portArg = process.argv.find((arg) => arg.startsWith('--port='))
  const port = portArg ? parseInt(portArg.split('=')[1]!, 10) : undefined

  startMcpServer({ port }).catch((error) => {
    logToFile(`Failed to start MCP server: ${error}`)
    process.exit(1)
  })
}
