// Stateless MCP JSON-RPC 2.0 protocol dispatcher + Streamable HTTP adapter.
//
// Implements Model Context Protocol versions 2025-06-18, 2025-03-26 and
// 2024-11-05 over Streamable HTTP (POST JSON-RPC 2.0, stateless) and stdio.

export const LATEST_PROTOCOL_VERSION = '2025-06-18'
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
])

export const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
})

export class McpProtocolError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'McpProtocolError'
    this.code = code
    this.data = data
  }
}

export function jsonRpcError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id: id ?? null, error }
}

export function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

/**
 * Create a protocol dispatcher bound to an MCP server core (`serverInfo`,
 * `instructions`, `tools`, `resources`, `resourceTemplates`, `prompts`, and
 * async handlers `callTool`, `readResource`, `getPrompt`).
 */
export function createProtocolHandler(core) {
  function negotiateVersion(requested) {
    if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
      return requested
    }
    return LATEST_PROTOCOL_VERSION
  }

  async function handleSingleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'JSON-RPC message must be an object')
    }

    const { jsonrpc, id, method, params } = message
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && id !== undefined

    if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return hasId
        ? jsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request')
        : jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request')
    }

    // Notifications (no id) never return a JSON-RPC response body.
    if (!hasId) {
      return null
    }

    try {
      switch (method) {
        case 'initialize': {
          const protocolVersion = negotiateVersion(params?.protocolVersion)
          return jsonRpcResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: core.serverInfo,
            instructions: core.instructions,
          })
        }

        case 'ping':
          return jsonRpcResult(id, {})

        case 'tools/list':
          return jsonRpcResult(id, { tools: core.tools })

        case 'tools/call': {
          const name = params?.name
          const args = params?.arguments ?? {}
          if (typeof name !== 'string' || !name) {
            throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, 'tools/call requires a string "name"')
          }
          if (args !== null && (typeof args !== 'object' || Array.isArray(args))) {
            throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, 'tools/call "arguments" must be an object')
          }
          const outcome = await core.callTool(name, args || {})
          return jsonRpcResult(id, outcome)
        }

        case 'resources/list':
          return jsonRpcResult(id, { resources: core.resources })

        case 'resources/templates/list':
          return jsonRpcResult(id, { resourceTemplates: core.resourceTemplates })

        case 'resources/read': {
          const uri = params?.uri
          if (typeof uri !== 'string' || !uri) {
            throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, 'resources/read requires a string "uri"')
          }
          const contents = await core.readResource(uri)
          return jsonRpcResult(id, { contents })
        }

        case 'prompts/list':
          return jsonRpcResult(id, { prompts: core.prompts })

        case 'prompts/get': {
          const name = params?.name
          const args = params?.arguments ?? {}
          if (typeof name !== 'string' || !name) {
            throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, 'prompts/get requires a string "name"')
          }
          const prompt = await core.getPrompt(name, args || {})
          return jsonRpcResult(id, prompt)
        }

        default:
          return jsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`)
      }
    } catch (error) {
      if (error instanceof McpProtocolError) {
        return jsonRpcError(id, error.code, error.message, error.data)
      }
      return jsonRpcError(
        id,
        JSON_RPC_ERRORS.INTERNAL_ERROR,
        error instanceof Error ? error.message : 'Internal server error',
      )
    }
  }

  /**
   * Handle either a single JSON-RPC message or a batch array.
   * Returns `null` when every item in the payload was a notification.
   */
  async function handlePayload(payload) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Empty JSON-RPC batch')
      }
      if (payload.length > 25) {
        return jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Batch exceeds maximum size of 25 requests')
      }
      const responses = (await Promise.all(payload.map((item) => handleSingleMessage(item)))).filter(
        (res) => res !== null,
      )
      return responses.length ? responses : null
    }
    return handleSingleMessage(payload)
  }

  function corsHeaders(protocolVersion = LATEST_PROTOCOL_VERSION) {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
      'Access-Control-Expose-Headers': 'MCP-Protocol-Version, Mcp-Session-Id',
      'Cache-Control': 'no-store',
      'MCP-Protocol-Version': protocolVersion,
    }
  }

  /**
   * Handle an HTTP request (method, headers, rawBody) according to MCP
   * Streamable HTTP transport (stateless JSON response mode).
   */
  async function handleHttpRequest({ method, headers = {}, rawBody = '' }) {
    const upperMethod = String(method || 'GET').toUpperCase()
    const normalizedHeaders = Object.fromEntries(
      Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    )
    const headerVersion = normalizedHeaders['mcp-protocol-version']
    const responseVersion =
      headerVersion && SUPPORTED_PROTOCOL_VERSIONS.includes(headerVersion)
        ? headerVersion
        : LATEST_PROTOCOL_VERSION

    if (upperMethod === 'OPTIONS') {
      return {
        statusCode: 204,
        headers: corsHeaders(responseVersion),
        body: '',
      }
    }

    if (upperMethod === 'DELETE') {
      // Stateless server: acknowledge session termination cleanly.
      return {
        statusCode: 204,
        headers: corsHeaders(responseVersion),
        body: '',
      }
    }

    if (upperMethod === 'GET') {
      // Per MCP Streamable HTTP 2025-06-18, a stateless server that does not
      // expose a server-initiated SSE stream responds with 405 Method Not Allowed
      // while advertising the server card and POST endpoint in the JSON body.
      return {
        statusCode: 405,
        headers: {
          ...corsHeaders(responseVersion),
          Allow: 'POST, OPTIONS, DELETE',
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(
          {
            error: 'Method Not Allowed',
            message:
              'This stateless MCP Streamable HTTP endpoint accepts JSON-RPC 2.0 requests via HTTP POST. Server-initiated SSE streams over GET are not offered.',
            serverInfo: core.serverInfo,
            endpoint: 'https://i6eal.de/mcp',
            serverCard: 'https://i6eal.de/.well-known/mcp/server-card.json',
            apiCatalog: 'https://i6eal.de/.well-known/api-catalog',
            protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
          },
          null,
          2,
        ),
      }
    }

    if (upperMethod !== 'POST') {
      return {
        statusCode: 405,
        headers: {
          ...corsHeaders(responseVersion),
          Allow: 'POST, OPTIONS, DELETE',
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, `Unsupported HTTP method: ${upperMethod}`)),
      }
    }

    if (Buffer.byteLength(rawBody, 'utf8') > 65_536) {
      return {
        statusCode: 413,
        headers: {
          ...corsHeaders(responseVersion),
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Request body exceeds 64 KiB limit')),
      }
    }

    let payload
    try {
      payload = JSON.parse(rawBody)
    } catch {
      return {
        statusCode: 400,
        headers: {
          ...corsHeaders(responseVersion),
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(jsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Invalid JSON body')),
      }
    }

    const result = await handlePayload(payload)
    if (result === null) {
      return {
        statusCode: 202,
        headers: corsHeaders(responseVersion),
        body: '',
      }
    }

    const negotiated =
      !Array.isArray(result) && result?.result?.protocolVersion
        ? result.result.protocolVersion
        : responseVersion

    return {
      statusCode: 200,
      headers: {
        ...corsHeaders(negotiated),
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(result),
    }
  }

  return {
    handleSingleMessage,
    handlePayload,
    handleHttpRequest,
  }
}
