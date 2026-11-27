// AWS Lambda entrypoint (API Gateway HTTP API v2) for https://i6eal.de/mcp.
//
// Module-level singleton keeps the 5-minute in-memory TTL cache warm across
// Lambda invocations so repeat tool calls over large JSON indexes answer in
// single-digit milliseconds without re-fetching from CloudFront/S3.

import { createAssetFetcher, DEFAULT_BASE_URL, DEFAULT_TTL_MS } from './fetcher.mjs'
import { createProtocolHandler } from './protocol.mjs'
import { createMcpCore } from './tools.mjs'

const baseUrl = process.env.I6EAL_DATA_BASE_URL || DEFAULT_BASE_URL
const ttlMs = Number(process.env.I6EAL_MCP_CACHE_TTL_MS ?? DEFAULT_TTL_MS)

const core = createMcpCore({
  fetcher: createAssetFetcher({
    baseUrl,
    ttlMs: Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DEFAULT_TTL_MS,
  }),
})
const protocol = createProtocolHandler(core)

export async function handler(event) {
  const method = event?.requestContext?.http?.method || event?.httpMethod || 'GET'
  const headers = event?.headers || {}
  let rawBody = ''
  if (typeof event?.body === 'string') {
    rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body
  }

  const response = await protocol.handleHttpRequest({ method, headers, rawBody })
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body: response.body,
  }
}
