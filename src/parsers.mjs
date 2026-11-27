// Pure-ESM parsers and search helpers for i6eal Open AI Data distributions.
// Zero external dependencies so the same code runs in Node 22 arm64 Lambda
// and local stdio clients without a build or install step.

/** Fold diacritics and lowercase for forgiving German/English text queries. */
export function foldText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .trim()
}

/** Resolve a dot-separated path (e.g. "summary.total" or "actions") safely. */
export function getByPath(object, dotPath) {
  if (!dotPath || object == null) return undefined
  let current = object
  for (const segment of String(dotPath).split('.')) {
    if (current == null || typeof current !== 'object') return undefined
    current = current[segment]
  }
  return current
}

/**
 * RFC 4180 CSV parser returning `{ headers, rows }` where each row is a plain
 * object keyed by header name. Handles UTF-8 BOM, CRLF/LF, quoted commas,
 * quoted newlines, and escaped double quotes (`""`).
 */
export function parseCsv(text) {
  const input = String(text ?? '').replace(/^\uFEFF/u, '')
  const records = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      row.push(field)
      records.push(row)
      row = []
      field = ''
      if (input[i + 1] === '\n') i += 1
    } else if (ch === '\n') {
      row.push(field)
      records.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field)
    records.push(row)
  }

  const nonEmpty = records.filter((r) => r.length > 1 || (r.length === 1 && r[0].trim() !== ''))
  if (!nonEmpty.length) return { headers: [], rows: [] }

  const headers = nonEmpty[0].map((h) => h.trim())
  const rows = nonEmpty.slice(1).map((cells) => {
    const obj = {}
    for (let i = 0; i < headers.length; i += 1) {
      obj[headers[i] || `col_${i}`] = cells[i] ?? ''
    }
    return obj
  })

  return { headers, rows }
}

/** Unescape standard XML entities and numeric character references. */
export function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1')
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&')
    .trim()
}

function extractTagText(xml, tagName) {
  const match = xml.match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'iu'))
  return match ? decodeXmlEntities(match[1]) : null
}

function extractLinkHref(xml, rel) {
  const tags = [...xml.matchAll(/<link\b([^>]*)\/?>/giu)]
  for (const [, attrs] of tags) {
    const relMatch = attrs.match(/\brel=["']([^"']+)["']/iu)
    const hrefMatch = attrs.match(/\bhref=["']([^"']+)["']/iu)
    if (!hrefMatch) continue
    if (rel) {
      if (relMatch && relMatch[1].toLowerCase() === rel.toLowerCase()) return decodeXmlEntities(hrefMatch[1])
    } else if (!relMatch || relMatch[1].toLowerCase() === 'alternate') {
      return decodeXmlEntities(hrefMatch[1])
    }
  }
  return null
}

/** Parse an RFC 4287 Atom 1.0 feed into structured metadata + entries. */
export function parseAtomFeed(xml) {
  const source = String(xml ?? '')
  const entryStart = source.search(/<entry\b/iu)
  const head = entryStart >= 0 ? source.slice(0, entryStart) : source
  const entryBlocks = [...source.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/giu)].map((m) => m[1])

  const entries = entryBlocks.map((block) => {
    const authorBlock = block.match(/<author\b[^>]*>([\s\S]*?)<\/author>/iu)?.[1]
    return {
      id: extractTagText(block, 'id'),
      title: extractTagText(block, 'title'),
      updated: extractTagText(block, 'updated'),
      published: extractTagText(block, 'published'),
      link: extractLinkHref(block),
      summary: extractTagText(block, 'summary') || extractTagText(block, 'content'),
      author: authorBlock ? extractTagText(authorBlock, 'name') : null,
    }
  })

  const feedAuthorBlock = head.match(/<author\b[^>]*>([\s\S]*?)<\/author>/iu)?.[1]
  return {
    id: extractTagText(head, 'id'),
    title: extractTagText(head, 'title'),
    updated: extractTagText(head, 'updated'),
    selfLink: extractLinkHref(head, 'self'),
    link: extractLinkHref(head),
    author: feedAuthorBlock ? extractTagText(feedAuthorBlock, 'name') : null,
    totalEntries: entries.length,
    entries,
  }
}

/**
 * Flatten primitive string/number values from a record (bounded depth) for
 * diacritic-insensitive keyword matching without JSON.stringify overhead on
 * huge nested blobs.
 */
export function collectSearchableText(value, depth = 0, out = []) {
  if (value == null || depth > 4 || out.length > 120) return out
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') {
    const str = String(value)
    if (str.length > 0) out.push(str.length > 400 ? str.slice(0, 400) : str)
    return out
  }
  if (Array.isArray(value)) {
    const max = Math.min(value.length, 25)
    for (let i = 0; i < max; i += 1) collectSearchableText(value[i], depth + 1, out)
    return out
  }
  if (type === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'timeline' || key === 'periods' || key === 'raw' || key === 'html') continue
      collectSearchableText(nested, depth + 1, out)
      if (out.length > 120) break
    }
  }
  return out
}

/** Match all space-separated tokens in `query` against a record (AND semantics). */
export function matchesQuery(record, query) {
  const foldedQuery = foldText(query)
  if (!foldedQuery) return true
  const tokens = foldedQuery.split(/\s+/u).filter(Boolean)
  if (!tokens.length) return true
  const haystack = foldText(collectSearchableText(record).join(' '))
  return tokens.every((token) => haystack.includes(token))
}

/**
 * Compact a record for bounded MCP tool responses so a single record never
 * dumps huge embedded arrays (e.g. 37-month timelines) into an agent's context.
 */
export function compactRecord(record, maxArrayItems = 8, depth = 0) {
  if (record == null || typeof record !== 'object') {
    if (typeof record === 'string' && record.length > 800) {
      return `${record.slice(0, 800)}…`
    }
    return record
  }
  if (Array.isArray(record)) {
    if (depth >= 2 && record.length > maxArrayItems) {
      return {
        _truncated: true,
        totalItems: record.length,
        sample: record.slice(0, maxArrayItems).map((item) => compactRecord(item, maxArrayItems, depth + 1)),
      }
    }
    return record.slice(0, maxArrayItems).map((item) => compactRecord(item, maxArrayItems, depth + 1))
  }
  const result = {}
  for (const [key, value] of Object.entries(record)) {
    if (depth === 0 && (key === 'timeline' || key === 'periods') && Array.isArray(value) && value.length > 3) {
      result[key] = { _truncated: true, totalItems: value.length, latest: value.slice(-3) }
      continue
    }
    result[key] = compactRecord(value, maxArrayItems, depth + 1)
  }
  return result
}
