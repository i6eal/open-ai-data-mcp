// Pluggable, cached read-only fetcher for i6eal public open-data assets.
//
// In production Lambda and default local stdio mode it fetches static files
// from https://i6eal.de over HTTPS with a short in-memory TTL cache (5 min).
// In tests or offline local mode it can read directly from a local `public/`
// directory or an injected custom fetch callback.

import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

export const DEFAULT_BASE_URL = 'https://i6eal.de'
export const DEFAULT_TTL_MS = 5 * 60 * 1000
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 12_000

const USER_AGENT = 'i6eal-open-ai-data-mcp/1.0 (+https://i6eal.de/tools/daten/)'

/** Validate that a requested asset path stays strictly within known public read-only paths. */
export function normalizeAssetPath(assetPath) {
  const path = String(assetPath || '').trim()
  if (!path.startsWith('/') || path.includes('..') || path.includes('\\') || /[\s?#]/u.test(path)) {
    throw new Error(`Invalid asset path: ${path}`)
  }
  const allowed =
    path.startsWith('/data/') ||
    path === '/openapi.json' ||
    path === '/apis.json' ||
    path === '/llms.txt' ||
    path === '/.well-known/mcp/server-card.json' ||
    path === '/.well-known/api-catalog'
  if (!allowed) {
    throw new Error(`Path outside allowed read-only open-data surface: ${path}`)
  }
  return path
}

/**
 * Create a cached asset fetcher.
 * Options:
 * - `baseUrl`: origin URL (default `https://i6eal.de`)
 * - `localRoot`: optional filesystem root (e.g. `<repo>/public`) for offline mode
 * - `fetchImpl`: optional `fetch` implementation for tests
 * - `ttlMs`: cache TTL in milliseconds (default 5 min)
 * - `maxCacheEntries`: bounded LRU-like entry count (default 48)
 */
export function createAssetFetcher({
  baseUrl = DEFAULT_BASE_URL,
  localRoot = null,
  fetchImpl = globalThis.fetch,
  ttlMs = DEFAULT_TTL_MS,
  maxCacheEntries = 48,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  clock = Date.now,
} = {}) {
  const origin = String(baseUrl).replace(/\/+$/u, '')
  const cache = new Map()
  const inflight = new Map()

  function cacheGet(key) {
    const entry = cache.get(key)
    if (!entry) return null
    if (clock() >= entry.expiresAt) {
      cache.delete(key)
      return null
    }
    return entry.value
  }

  function cacheSet(key, value) {
    if (ttlMs <= 0) return
    if (cache.has(key)) cache.delete(key)
    while (cache.size >= maxCacheEntries) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
    cache.set(key, { value, expiresAt: clock() + ttlMs })
  }

  async function loadTextRaw(path) {
    if (localRoot) {
      const rootResolved = resolve(localRoot)
      const fullPath = resolve(rootResolved, path.slice(1))
      if (!fullPath.startsWith(rootResolved + sep)) {
        throw new Error(`Resolved path escapes local root: ${path}`)
      }
      const content = await readFile(fullPath, 'utf8')
      if (Buffer.byteLength(content, 'utf8') > maxBytes) {
        throw new Error(`Asset exceeds size limit (${maxBytes} bytes): ${path}`)
      }
      return content
    }

    if (typeof fetchImpl !== 'function') {
      throw new Error('No fetch implementation available')
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const url = `${origin}${path}`
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json, application/ld+json, application/atom+xml, text/csv, text/plain, */*;q=0.5',
          'User-Agent': USER_AGENT,
        },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${path}`)
      }
      const contentLength = Number(response.headers?.get?.('content-length') || 0)
      if (contentLength > maxBytes) {
        throw new Error(`Asset exceeds size limit (${contentLength} bytes): ${path}`)
      }
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error(`Asset exceeds size limit (${maxBytes} bytes): ${path}`)
      }
      return text
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchText(assetPath) {
    const path = normalizeAssetPath(assetPath)
    const cacheKey = `text:${path}`
    const cached = cacheGet(cacheKey)
    if (cached !== null) return cached

    if (inflight.has(cacheKey)) return inflight.get(cacheKey)
    const promise = loadTextRaw(path)
      .then((text) => {
        cacheSet(cacheKey, text)
        return text
      })
      .finally(() => {
        inflight.delete(cacheKey)
      })
    inflight.set(cacheKey, promise)
    return promise
  }

  async function fetchJson(assetPath) {
    const path = normalizeAssetPath(assetPath)
    const cacheKey = `json:${path}`
    const cached = cacheGet(cacheKey)
    if (cached !== null) return cached

    if (inflight.has(cacheKey)) return inflight.get(cacheKey)
    const promise = loadTextRaw(path)
      .then((text) => {
        const parsed = JSON.parse(text)
        cacheSet(cacheKey, parsed)
        return parsed
      })
      .finally(() => {
        inflight.delete(cacheKey)
      })
    inflight.set(cacheKey, promise)
    return promise
  }

  return {
    origin,
    fetchText,
    fetchJson,
    clearCache: () => cache.clear(),
  }
}
