#!/usr/bin/env node
// Local stdio entrypoint for the i6eal Open AI Data MCP Server.
//
// Usage:
//   node aws/open-ai-data-mcp/src/stdio.mjs
//   node aws/open-ai-data-mcp/src/stdio.mjs --base-url https://i6eal.de
//   node aws/open-ai-data-mcp/src/stdio.mjs --local-root ./public
//
// Reads newline-delimited JSON-RPC 2.0 messages on stdin and writes JSON-RPC
// responses to stdout (never writes logs to stdout).

import { createInterface } from 'node:readline'
import { createAssetFetcher, DEFAULT_BASE_URL } from './fetcher.mjs'
import { createProtocolHandler, JSON_RPC_ERRORS, jsonRpcError } from './protocol.mjs'
import { createMcpCore } from './tools.mjs'

function parseArgs(argv) {
  let baseUrl = process.env.I6EAL_DATA_BASE_URL || DEFAULT_BASE_URL
  let localRoot = process.env.I6EAL_MCP_LOCAL_ROOT || null
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base-url' && argv[i + 1]) {
      baseUrl = argv[i + 1]
      i += 1
    } else if (argv[i] === '--local-root' && argv[i + 1]) {
      localRoot = argv[i + 1]
      i += 1
    }
  }
  return { baseUrl, localRoot }
}

const { baseUrl, localRoot } = parseArgs(process.argv.slice(2))
const fetcher = createAssetFetcher({ baseUrl, localRoot })
const core = createMcpCore({ fetcher })
const protocol = createProtocolHandler(core)

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let payload
  try {
    payload = JSON.parse(trimmed)
  } catch {
    process.stdout.write(`${JSON.stringify(jsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error'))}\n`)
    return
  }

  try {
    const response = await protocol.handlePayload(payload)
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Internal server error'
    process.stdout.write(`${JSON.stringify(jsonRpcError(null, JSON_RPC_ERRORS.INTERNAL_ERROR, message))}\n`)
  }
})
