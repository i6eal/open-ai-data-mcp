import assert from 'node:assert/strict'
import test from 'node:test'
import { createAssetFetcher, normalizeAssetPath } from '../src/fetcher.mjs'
import { parseAtomFeed, parseCsv } from '../src/parsers.mjs'
import { createProtocolHandler, JSON_RPC_ERRORS, LATEST_PROTOCOL_VERSION } from '../src/protocol.mjs'
import { createMcpCore, loadBundledDatasets } from '../src/tools.mjs'

const FIXTURES = {
  '/data/catalog/dcat.jsonld': JSON.stringify({
    '@id': 'https://i6eal.de/data/catalog/dcat.jsonld',
    'dct:title': [{ '@value': 'i6eal Open AI Data' }],
    'dct:modified': { '@value': '2026-11-27' },
    'dcat:dataset': [{ 'dct:identifier': 'germany-eu-ai-enforcement-monitor' }],
  }),
  '/llms.txt': '# i6eal — open evidence on artificial intelligence in Germany and the EU\n',
  '/data/ki-durchsetzungsmonitor/index.json': JSON.stringify({
    dateModified: '2026-10-24',
    counts: { actions: 1, aiActActions: 0 },
    actions: [
      {
        id: 'action:de:demo',
        slug: 'demo-action',
        jurisdiction: 'DE',
        regionGroup: 'DE',
        actionType: 'administrative_fine',
        proceduralStatus: 'final',
        legalBasis: ['GDPR'],
        title: { de: 'Demo', en: 'Demo fine' },
        summary: { de: 'Demo', en: 'Demo summary' },
        authority: { id: 'auth:de', shortName: 'HmbBfDI', name: { en: 'Hamburg DPA' }, jurisdiction: 'DE' },
        evidence: [{ id: 'ev:1', officialIdentifier: 'REF-1', title: { en: 'Press release' }, url: 'https://example.org/ref' }],
      },
    ],
  }),
  '/data/ki-durchsetzungsmonitor/methodology.json': JSON.stringify({
    datasetId: 'germany-eu-ai-enforcement-monitor',
    dateModified: '2026-10-24',
    methodology: { exactIdentifiersOnly: true },
  }),
  '/data/ki-durchsetzungsmonitor/feed.atom': `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://i6eal.de/data/ki-durchsetzungsmonitor/feed.atom</id>
  <title>AI Enforcement Monitor</title>
  <author><name>i6eal</name></author>
  <updated>2026-10-24T00:00:00Z</updated>
  <entry>
    <id>urn:demo:1</id>
    <title>Revision 1</title>
    <updated>2026-10-24T00:00:00Z</updated>
    <summary>Recorded official update</summary>
  </entry>
</feed>`,
  '/data/ki-haushaltsmonitor/series.csv': 'year,amount\n2025,100\n2026,200\n',
}

function createMockProtocol() {
  const fetcher = createAssetFetcher({
    fetchImpl: async (url) => {
      const path = new URL(url).pathname
      if (!Object.prototype.hasOwnProperty.call(FIXTURES, path)) {
        return { ok: false, status: 404, headers: { get: () => null }, text: async () => 'Not Found' }
      }
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => FIXTURES[path] }
    },
  })
  const core = createMcpCore({ fetcher })
  return createProtocolHandler(core)
}

test('parsers and path guards work cleanly', () => {
  const csv = parseCsv('\uFEFFa,b\r\n1,"two, ""quoted"""\r\n')
  assert.equal(csv.rows[0].b, 'two, "quoted"')
  const atom = parseAtomFeed(FIXTURES['/data/ki-durchsetzungsmonitor/feed.atom'])
  assert.equal(atom.entries.length, 1)
  assert.throws(() => normalizeAssetPath('/data/../secret.json'))
  assert.throws(() => normalizeAssetPath('/impressum/'))
})

test('MCP Streamable HTTP protocol and tools respond cleanly', async () => {
  const protocol = createMockProtocol()
  const datasets = loadBundledDatasets()
  assert.equal(datasets.length, 16)

  const initRes = await protocol.handleHttpRequest({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
  })
  assert.equal(initRes.statusCode, 200)
  assert.equal(JSON.parse(initRes.body).result.protocolVersion, LATEST_PROTOCOL_VERSION)

  const listRes = await protocol.handlePayload({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(listRes.result.tools.length, 10)
  assert.ok(listRes.result.tools.every((t) => t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false))

  const enfRes = await protocol.handlePayload({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_enforcement_actions', arguments: { jurisdiction: 'DE' } },
  })
  const payload = JSON.parse(enfRes.result.content[0].text)
  assert.equal(payload.matchedActions, 1)
  assert.equal(payload.counts.aiActActions, 0)

  const csvRes = await protocol.handlePayload({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'query_dataset_records', arguments: { dataset_id: 'federal-ai-budget-monitor', distribution_path: '/data/ki-haushaltsmonitor/series.csv' } },
  })
  assert.equal(JSON.parse(csvRes.result.content[0].text).totalRecords, 2)

  const badRes = await protocol.handlePayload({ jsonrpc: '2.0', id: 5, method: 'unknown/method' })
  assert.equal(badRes.error.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND)
})
