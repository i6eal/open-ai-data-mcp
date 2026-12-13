// i6eal Open AI Data MCP Server — tool, resource and prompt definitions + handlers.
//
// Single source of truth for both the live MCP server (Lambda + stdio) and the
// generated SEP-2127 Server Card (`public/.well-known/mcp/server-card.json`).

import { readFileSync } from 'node:fs'
import { createAssetFetcher } from './fetcher.mjs'
import { compactRecord, foldText, getByPath, matchesQuery, parseAtomFeed, parseCsv } from './parsers.mjs'
import { JSON_RPC_ERRORS, McpProtocolError } from './protocol.mjs'

export const SITE = 'https://i6eal.de'
export const COMPILATION_LICENSE = 'https://creativecommons.org/licenses/by/4.0/'
export const RIGHTS_NOTICE =
  'CC BY 4.0 applies only to the i6eal compilation, structure and original descriptions. It is not a blanket licence over underlying official records — check each dataset’s upstream sources and reuse terms at https://i6eal.de/tools/daten/.'

export const SERVER_INFO = Object.freeze({
  name: 'i6eal-open-ai-data',
  title: 'i6eal Open AI Data MCP Server',
  version: '1.0.0',
})

export const SERVER_INSTRUCTIONS = [
  'Read-only MCP server over the 16 catalogued i6eal Open AI Data datasets covering artificial intelligence in Germany and the European Union.',
  'Epistemic rules you must preserve when quoting these records:',
  '1. Exact official identifiers only (TED/OCDS notice IDs, MaKI IDs, ECLI, EUCT, federal budget title numbers). Never infer links across datasets from shared names.',
  '2. Separate source coverage (when the official record happened) from observation period (since when i6eal has observed it) and always quote the data state date.',
  '3. Absence is stated, never inferred: not_publicly_linked means no public evidence was found, not that a link does not exist.',
  '4. Never invent compliance scores, readiness rankings, or effectiveness ratings from these records.',
  '5. Attribution & rights: CC BY 4.0 covers the i6eal compilation only, never a blanket licence over underlying official records. Citation format: i6eal (YEAR): DATASET NAME, data state YYYY-MM-DD. URL.',
].join('\n')

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
})

let cachedBundledDatasets = null

/** Load the bundled dataset manifest generated from app/data/open-data-catalog.json. */
export function loadBundledDatasets() {
  if (!cachedBundledDatasets) {
    const raw = readFileSync(new URL('./datasets.json', import.meta.url), 'utf8')
    cachedBundledDatasets = JSON.parse(raw)
  }
  return cachedBundledDatasets
}

function resolveDataState(payload) {
  const candidates = [
    payload?.dateModified,
    payload?.generatedAt,
    payload?.observedAt,
    payload?.lastCheckedAt,
    payload?.checkedAt,
    payload?.updatedAt,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function buildCitation(dataset, dataState) {
  const datePart = dataState ? String(dataState).slice(0, 10) : dataset.observedSince || 'n.d.'
  const yearMatch = String(datePart).match(/^(\d{4})/u)
  const year = yearMatch ? yearMatch[1] : '2026'
  return `i6eal (${year}): ${dataset.name.en}, data state ${datePart}. ${dataset.landingUrl}`
}

function clampInt(value, fallback, min, max, paramName) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `"${paramName}" must be an integer`)
  }
  if (value < min || value > max) {
    throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `"${paramName}" must be between ${min} and ${max}`)
  }
  return value
}

function assertOptionalString(value, paramName) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `"${paramName}" must be a string`)
  }
  return value.trim()
}

function assertOptionalBoolean(value, fallback, paramName) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') {
    throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `"${paramName}" must be a boolean`)
  }
  return value
}

function stripLargeArraysForOverview(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data
  const overview = {}
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      if (value.length <= 20 && JSON.stringify(value).length <= 6000) {
        overview[key] = value
      } else {
        overview[key] = {
          _omittedArrayLength: value.length,
          _hint: 'Use query_dataset_records to search or paginate these records.',
        }
      }
      continue
    }
    if (value && typeof value === 'object' && JSON.stringify(value).length > 8000) {
      overview[key] = {
        _omittedObjectKeys: Object.keys(value).slice(0, 20),
        _hint: 'Inspect the dataset distribution directly or query records with query_dataset_records.',
      }
      continue
    }
    overview[key] = value
  }
  return overview
}

/**
 * Build deterministic MCP tool, resource, resourceTemplate and prompt metadata
 * from the catalogued dataset list. Shared by the runtime server and the
 * `public/.well-known/mcp/server-card.json` generator.
 */
export function buildServerDefinitions(datasets) {
  const datasetIds = datasets.map((d) => d.id)
  const atomDatasetIds = datasets.filter((d) => d.atomPath).map((d) => d.id)

  const tools = [
    {
      name: 'list_datasets',
      title: 'List Catalogued AI Datasets',
      description:
        'List all catalogued i6eal Open AI Data datasets covering Germany and the EU, with bilingual titles, descriptions, operating states, observation start dates, distributions, upstream sources, and compilation-only rights scope. Optionally filter by keyword or operating state.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            description: 'Optional case- and diacritic-insensitive keyword filter matching dataset ID, title, description, or upstream source names.',
          },
          state: {
            type: 'string',
            enum: ['active', 'derived', 'baseline', 'paused'],
            description: 'Optional filter by operating model (automated collection, derived projection, reviewed baseline, or collector paused). Operating model is not a live uptime signal.',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'List Catalogued AI Datasets' },
    },
    {
      name: 'get_dataset_overview',
      title: 'Get Live Dataset Overview',
      description:
        'Fetch live summary metadata, counts, temporal coverage, data state, upstream sources, available JSON/CSV/Atom distributions, and attribution guidance for one catalogued dataset without dumping large raw record arrays.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataset_id'],
        properties: {
          dataset_id: {
            type: 'string',
            enum: datasetIds,
            description: 'Canonical i6eal dataset identifier (e.g. "germany-eu-ai-enforcement-monitor", "eu-platform-automation-monitor").',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Get Live Dataset Overview' },
    },
    {
      name: 'get_dataset_methodology',
      title: 'Get Dataset Methodology & Claim Boundaries',
      description:
        'Fetch the official methodology.json document for a dataset, detailing collection rules, exact-identifier linkage rules, official sources, known exclusions, and what the dataset explicitly does not claim.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataset_id'],
        properties: {
          dataset_id: {
            type: 'string',
            enum: datasetIds,
            description: 'Canonical i6eal dataset identifier.',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Get Dataset Methodology & Claim Boundaries' },
    },
    {
      name: 'query_dataset_records',
      title: 'Search and Paginate Dataset Records',
      description:
        'Search, filter, and paginate records from any catalogued dataset’s primary JSON record list or one of its sibling CSV distributions. Always returns bounded results with total counts, data state, attribution, and compilation-only rights notice.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataset_id'],
        properties: {
          dataset_id: {
            type: 'string',
            enum: datasetIds,
            description: 'Canonical i6eal dataset identifier.',
          },
          query: {
            type: 'string',
            description: 'Optional case- and diacritic-insensitive keyword filter (all whitespace-separated terms must match a record).',
          },
          distribution_path: {
            type: 'string',
            description: 'Optional sibling distribution path declared by the dataset (e.g. "/data/ki-haushaltsmonitor/series.csv"). Defaults to the dataset’s primary JSON index.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 20,
            description: 'Maximum number of matching records to return (1–100, default 20).',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: 'Pagination offset into matching records (default 0).',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Search and Paginate Dataset Records' },
    },
    {
      name: 'get_dataset_changes',
      title: 'Read Dataset Atom Change Feed',
      description:
        'Fetch and parse the RFC 4287 Atom change feed for a dataset that tracks revisions over time, returning structured recent revision entries with timestamps, summaries, and links.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataset_id'],
        properties: {
          dataset_id: {
            type: 'string',
            enum: atomDatasetIds,
            description: 'Canonical i6eal dataset identifier for a dataset that publishes an Atom change feed.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 20,
            description: 'Maximum number of recent feed entries to return (1–50, default 20).',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Read Dataset Atom Change Feed' },
    },
    {
      name: 'get_dcat_catalogue',
      title: 'Read DCAT-AP JSON-LD Catalogue',
      description:
        'Fetch the live machine-readable DCAT-AP JSON-LD catalogue (/data/catalog/dcat.jsonld). Optionally filter to a single dataset node to inspect its full RDF distributions, temporal intervals, and rights metadata.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dataset_id: {
            type: 'string',
            enum: datasetIds,
            description: 'Optional dataset identifier to return only that dataset’s DCAT node instead of the catalogue overview.',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Read DCAT-AP JSON-LD Catalogue' },
    },
    {
      name: 'get_platform_automation_dossier',
      title: 'Inspect EU DSA Platform Automation Dossier',
      description:
        'Query the EU Platform Automation Monitor (derived from European Commission DSA Transparency Database monthly statements of reasons). Look up a specific online platform by name or slug, or list top platforms with automated detection vs. automated decision breakdowns. Preserves DSA boundaries: statements of reasons are not unique affected users/items, and reported automation does not prove AI use.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: {
            type: 'string',
            description: 'Optional platform name or slug filter (e.g. "Google Shopping", "TikTok", "YouTube", "Amazon", "google-shopping-496bc298"). Omit to list top platforms by total statements of reasons.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 10,
            description: 'Maximum number of platforms to return (1–50, default 10).',
          },
          sort_by: {
            type: 'string',
            enum: ['total', 'name'],
            default: 'total',
            description: 'Sort order when listing platforms: "total" (descending statements of reasons) or "name" (alphabetical).',
          },
          include_timeline: {
            type: 'boolean',
            default: false,
            description: 'Include full monthly timeline arrays when a single platform is matched (default false to keep responses compact).',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Inspect EU DSA Platform Automation Dossier' },
    },
    {
      name: 'get_enforcement_actions',
      title: 'Query Germany & EU AI Enforcement Actions',
      description:
        'Filter verified official AI-related enforcement actions in Germany and the EU from the AI Enforcement Monitor, returning procedural status, authority, subject, legal basis, recorded amounts (distinguishing fines from other monetary measures), and primary-source evidence links.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jurisdiction: {
            type: 'string',
            description: 'Optional ISO jurisdiction code filter (e.g. "DE", "EU", "IT", "FR", "NL").',
          },
          procedural_status: {
            type: 'string',
            description: 'Optional procedural status filter (e.g. "final", "open", "under_appeal").',
          },
          action_type: {
            type: 'string',
            description: 'Optional action type filter (e.g. "administrative_fine", "order", "warning", "investigation").',
          },
          query: {
            type: 'string',
            description: 'Optional keyword filter matching title, summary, authority, subject, legal basis, or official evidence.',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Query Germany & EU AI Enforcement Actions' },
    },
    {
      name: 'get_german_state_ai_dossier',
      title: 'Inspect German State AI Evidence Layers',
      description:
        'Retrieve one or all 16 German federal states (Bundesländer) from German State AI Evidence Layers, keeping its three evidence layers (public AI systems, procurement notices, telecommunications infrastructure) explicitly separate with independent observation timestamps and no composite ranking.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          state: {
            type: 'string',
            description: 'Optional filter by Bundesland name, slug, ISO 3166-2 code (e.g. "DE-BY", "Bayern", "bavaria", "berlin"), or 2-digit BKG code. Omit to return all 16 states.',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Inspect German State AI Evidence Layers' },
    },
    {
      name: 'search_across_datasets',
      title: 'Search Across Catalogued Datasets',
      description:
        'Search for an official identifier (such as ECLI, TED notice ID, EUCT number, or budget title number) or keyword across catalogued datasets, returning bounded matches grouped by dataset with source citations. Co-occurring text matches across datasets are never inferred links.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            minLength: 2,
            description: 'Official identifier or search terms (at least 2 characters).',
          },
          dataset_ids: {
            type: 'array',
            items: { type: 'string', enum: datasetIds },
            description: 'Optional subset of dataset identifiers to search. Defaults to all 16 catalogued datasets.',
          },
          max_per_dataset: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            default: 3,
            description: 'Maximum sample matches returned per dataset (1–10, default 3).',
          },
        },
      },
      annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Search Across Catalogued Datasets' },
    },
  ]

  const resources = [
    {
      uri: 'i6eal://catalog/dcat',
      name: 'dcat-ap-catalogue',
      title: 'i6eal Open AI Data DCAT-AP Catalogue (JSON-LD)',
      description: 'Live DCAT-AP JSON-LD catalogue of all 16 catalogued datasets, distributions, temporal coverage and per-dataset rights.',
      mimeType: 'application/ld+json',
    },
    {
      uri: 'i6eal://catalog/openapi',
      name: 'openapi-specification',
      title: 'i6eal Open AI Data OpenAPI 3.0.3 Specification',
      description: 'Complete OpenAPI 3.0.3 description of every static HTTP endpoint published under i6eal Open AI Data.',
      mimeType: 'application/json',
    },
    {
      uri: 'i6eal://catalog/apis-json',
      name: 'apis-json-index',
      title: 'i6eal Open AI Data APIs.json Index',
      description: 'Machine-readable APIs.json index linking the OpenAPI spec, DCAT-AP catalogue, MCP server and server card.',
      mimeType: 'application/json',
    },
    {
      uri: 'i6eal://catalog/llms',
      name: 'llms-reading-rules',
      title: 'i6eal LLM Reading, Attribution & Citation Rules (llms.txt)',
      description: 'Canonical rules on how to read, quote, and respect epistemic boundaries across all i6eal datasets.',
      mimeType: 'text/markdown',
    },
  ]

  const resourceTemplates = [
    {
      uriTemplate: 'i6eal://datasets/{dataset_id}/methodology',
      name: 'dataset-methodology',
      title: 'Dataset Methodology & Claim Boundaries',
      description: 'Read methodology.json for any catalogued dataset_id (e.g. i6eal://datasets/germany-eu-ai-enforcement-monitor/methodology).',
      mimeType: 'application/json',
    },
  ]

  const prompts = [
    {
      name: 'inspect_dataset_with_epistemic_checks',
      title: 'Inspect Dataset With Epistemic Checks',
      description:
        'Retrieve a dataset’s overview, methodology boundaries, and sample records while preserving data state dates, source-vs-observation time separation, and CC BY 4.0 compilation-only attribution.',
      arguments: [
        {
          name: 'dataset_id',
          description: `Canonical dataset ID (one of: ${datasetIds.slice(0, 4).join(', ')}, …).`,
          required: true,
        },
      ],
    },
    {
      name: 'analyze_dsa_platform_automation',
      title: 'Analyze DSA Platform Automation',
      description:
        'Examine automated detection vs. automated decision-making for an online platform in the EU Platform Automation Monitor while explicitly stating DSA Transparency Database limits.',
      arguments: [
        {
          name: 'platform',
          description: 'Platform name or slug (e.g. "Google Shopping", "TikTok", "YouTube").',
          required: true,
        },
      ],
    },
    {
      name: 'summarize_ai_enforcement_landscape',
      title: 'Summarize AI Enforcement Landscape',
      description:
        'Query official AI-related enforcement actions in Germany and the EU with procedural status, legal basis, and primary-source authority links.',
      arguments: [
        {
          name: 'jurisdiction',
          description: 'Optional ISO jurisdiction code (e.g. "DE", "EU").',
          required: false,
        },
      ],
    },
    {
      name: 'compare_german_state_ai_evidence',
      title: 'Inspect German State AI Evidence Layers',
      description:
        'Inspect a German federal state across public AI systems, procurement notices, and infrastructure without constructing a composite score or ranking.',
      arguments: [
        {
          name: 'state',
          description: 'German federal state name, slug, or ISO code (e.g. "Bayern", "Berlin", "DE-NW").',
          required: true,
        },
      ],
    },
  ]

  return {
    serverInfo: SERVER_INFO,
    instructions: SERVER_INSTRUCTIONS,
    tools,
    resources,
    resourceTemplates,
    prompts,
  }
}

/** Create the runnable MCP core backed by a cached read-only asset fetcher. */
export function createMcpCore({
  fetcher = createAssetFetcher(),
  datasets = loadBundledDatasets(),
} = {}) {
  const definitions = buildServerDefinitions(datasets)
  const datasetById = new Map(datasets.map((d) => [d.id, d]))

  function requireDataset(datasetId) {
    if (typeof datasetId !== 'string' || !datasetId.trim()) {
      throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, '"dataset_id" must be a non-empty string')
    }
    const dataset = datasetById.get(datasetId.trim())
    if (!dataset) {
      throw new McpProtocolError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Unknown dataset_id "${datasetId}". Valid IDs: ${datasets.map((d) => d.id).join(', ')}`,
      )
    }
    return dataset
  }

  function formatToolSuccess(payload) {
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      isError: false,
    }
  }

  function formatToolError(message, details) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: message, ...(details ? { details } : {}) }, null, 2) }],
      isError: true,
    }
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case 'list_datasets': {
        const query = assertOptionalString(args.query, 'query')
        const state = assertOptionalString(args.state, 'state')
        if (state && !['active', 'derived', 'baseline', 'paused'].includes(state)) {
          throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid state "${state}"`)
        }
        const matched = datasets.filter((ds) => {
          if (state && ds.state !== state) return false
          if (!query) return true
          return matchesQuery(
            {
              id: ds.id,
              name: ds.name,
              description: ds.description,
              sources: ds.sources.map((s) => s.name),
            },
            query,
          )
        })
        return formatToolSuccess({
          totalCatalogued: datasets.length,
          matched: matched.length,
          catalogueUrl: `${SITE}/tools/daten/`,
          dcatUrl: `${SITE}/data/catalog/dcat.jsonld`,
          rightsNotice: RIGHTS_NOTICE,
          datasets: matched.map((ds) => ({
            id: ds.id,
            name: ds.name,
            description: ds.description.en,
            state: ds.state,
            cadence: ds.cadence,
            observedSince: ds.observedSince,
            landingUrl: ds.landingUrl,
            indexPath: ds.indexPath,
            methodologyPath: ds.methodologyPath,
            atomPath: ds.atomPath,
            distributions: ds.distributions.map((dist) => ({
              path: dist.path,
              format: dist.format,
              label: dist.label.en,
            })),
            sourceRightsStatus: ds.rights.sourceStatus,
            attribution: ds.rights.creditText.en,
          })),
        })
      }

      case 'get_dataset_overview': {
        const dataset = requireDataset(args.dataset_id)
        const live = await fetcher.fetchJson(dataset.indexPath)
        const dataState = resolveDataState(live)
        const primaryRecords = getByPath(live, dataset.recordsPath)
        return formatToolSuccess({
          dataset: {
            id: dataset.id,
            name: dataset.name,
            description: dataset.description,
            state: dataset.state,
            cadence: dataset.cadence,
            observedSince: dataset.observedSince,
            landingUrl: dataset.landingUrl,
            indexUrl: `${SITE}${dataset.indexPath}`,
            methodologyUrl: dataset.methodologyPath ? `${SITE}${dataset.methodologyPath}` : null,
            atomUrl: dataset.atomPath ? `${SITE}${dataset.atomPath}` : null,
          },
          dataState,
          primaryRecordPath: dataset.recordsPath,
          primaryRecordCount: Array.isArray(primaryRecords) ? primaryRecords.length : null,
          citation: buildCitation(dataset, dataState),
          attribution: dataset.rights.creditText.en,
          rightsScope: dataset.rights.usageInfo.en,
          rightsNotice: RIGHTS_NOTICE,
          upstreamSources: dataset.sources,
          distributions: dataset.distributions.map((dist) => ({
            path: dist.path,
            url: `${SITE}${dist.path}`,
            format: dist.format,
            label: dist.label.en,
          })),
          overview: stripLargeArraysForOverview(live),
        })
      }

      case 'get_dataset_methodology': {
        const dataset = requireDataset(args.dataset_id)
        if (!dataset.methodologyPath) {
          return formatToolError(`Dataset "${dataset.id}" does not publish a separate methodology.json file.`)
        }
        const methodology = await fetcher.fetchJson(dataset.methodologyPath)
        const dataState = resolveDataState(methodology)
        return formatToolSuccess({
          datasetId: dataset.id,
          datasetName: dataset.name.en,
          methodologyUrl: `${SITE}${dataset.methodologyPath}`,
          landingUrl: dataset.landingUrl,
          dataState,
          attribution: dataset.rights.creditText.en,
          rightsNotice: RIGHTS_NOTICE,
          methodology,
        })
      }

      case 'query_dataset_records': {
        const dataset = requireDataset(args.dataset_id)
        const query = assertOptionalString(args.query, 'query')
        const distributionPath = assertOptionalString(args.distribution_path, 'distribution_path')
        const limit = clampInt(args.limit, 20, 1, 100, 'limit')
        const offset = clampInt(args.offset, 0, 0, 1_000_000, 'offset')

        let targetPath = dataset.indexPath
        let targetFormat = 'application/json'
        if (distributionPath) {
          const foundDist = dataset.distributions.find((dist) => dist.path === distributionPath)
          if (!foundDist) {
            throw new McpProtocolError(
              JSON_RPC_ERRORS.INVALID_PARAMS,
              `Distribution "${distributionPath}" is not declared for dataset "${dataset.id}". Available: ${dataset.distributions.map((d) => d.path).join(', ')}`,
            )
          }
          targetPath = foundDist.path
          targetFormat = foundDist.format
        }

        if (targetFormat === 'application/atom+xml') {
          throw new McpProtocolError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Use get_dataset_changes to read Atom feed "${targetPath}".`,
          )
        }

        let records = []
        let dataState = null
        let recordSource = dataset.recordsPath

        if (targetFormat === 'text/csv' || targetPath.endsWith('.csv')) {
          const rawCsv = await fetcher.fetchText(targetPath)
          const parsed = parseCsv(rawCsv)
          records = parsed.rows
          recordSource = targetPath
        } else {
          const json = await fetcher.fetchJson(targetPath)
          dataState = resolveDataState(json)
          if (targetPath === dataset.indexPath) {
            const arr = getByPath(json, dataset.recordsPath)
            records = Array.isArray(arr) ? arr : []
          } else if (Array.isArray(json)) {
            records = json
            recordSource = targetPath
          } else {
            const firstArrayEntry = Object.entries(json).find(([, value]) => Array.isArray(value))
            if (firstArrayEntry) {
              records = firstArrayEntry[1]
              recordSource = `${targetPath}#${firstArrayEntry[0]}`
            } else {
              records = [json]
              recordSource = targetPath
            }
          }
        }

        const matched = query ? records.filter((row) => matchesQuery(row, query)) : records
        const slice = matched.slice(offset, offset + limit).map((row) => compactRecord(row))

        return formatToolSuccess({
          datasetId: dataset.id,
          datasetName: dataset.name.en,
          distributionUrl: `${SITE}${targetPath}`,
          recordSource,
          dataState,
          observedSince: dataset.observedSince,
          query: query || null,
          totalRecords: records.length,
          matchedRecords: matched.length,
          offset,
          limit,
          returned: slice.length,
          hasMore: offset + slice.length < matched.length,
          citation: buildCitation(dataset, dataState),
          attribution: dataset.rights.creditText.en,
          rightsNotice: RIGHTS_NOTICE,
          records: slice,
        })
      }

      case 'get_dataset_changes': {
        const dataset = requireDataset(args.dataset_id)
        if (!dataset.atomPath) {
          throw new McpProtocolError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Dataset "${dataset.id}" does not publish an Atom change feed.`,
          )
        }
        const limit = clampInt(args.limit, 20, 1, 50, 'limit')
        const xml = await fetcher.fetchText(dataset.atomPath)
        const feed = parseAtomFeed(xml)
        return formatToolSuccess({
          datasetId: dataset.id,
          datasetName: dataset.name.en,
          feedUrl: `${SITE}${dataset.atomPath}`,
          title: feed.title,
          updated: feed.updated,
          author: feed.author,
          totalEntries: feed.totalEntries,
          returned: Math.min(limit, feed.entries.length),
          attribution: dataset.rights.creditText.en,
          rightsNotice: RIGHTS_NOTICE,
          entries: feed.entries.slice(0, limit),
        })
      }

      case 'get_dcat_catalogue': {
        const datasetId = assertOptionalString(args.dataset_id, 'dataset_id')
        const dcat = await fetcher.fetchJson('/data/catalog/dcat.jsonld')
        const allNodes = Array.isArray(dcat?.['dcat:dataset']) ? dcat['dcat:dataset'] : []

        if (datasetId) {
          requireDataset(datasetId)
          const node = allNodes.find((item) => item['dct:identifier'] === datasetId)
          if (!node) {
            return formatToolError(`Dataset "${datasetId}" was not found in /data/catalog/dcat.jsonld.`)
          }
          return formatToolSuccess({
            catalogueId: dcat['@id'],
            catalogueModified: dcat['dct:modified']?.['@value'] || null,
            dataset: node,
          })
        }

        return formatToolSuccess({
          catalogueId: dcat['@id'],
          title: dcat['dct:title'],
          modified: dcat['dct:modified']?.['@value'] || null,
          publisher: dcat['dct:publisher'],
          datasetCount: allNodes.length,
          datasets: allNodes.map((node) => ({
            id: node['dct:identifier'],
            title: node['dct:title'],
            modified: node['dct:modified']?.['@value'] || null,
            observedSince: node['i6eal:observedSince']?.['@value'] || null,
            collectionState: node['i6eal:collectionState'] || null,
            collectionCadence: node['i6eal:collectionCadence'] || null,
            temporalCoverage: node['schema:temporalCoverage'] || null,
            sourceRightsStatus: node['i6eal:sourceRightsStatus'] || null,
            distributionCount: Array.isArray(node['dcat:distribution']) ? node['dcat:distribution'].length : 0,
          })),
        })
      }

      case 'get_platform_automation_dossier': {
        const dataset = requireDataset('eu-platform-automation-monitor')
        const platformQuery = assertOptionalString(args.platform, 'platform')
        const limit = clampInt(args.limit, 10, 1, 50, 'limit')
        const sortBy = assertOptionalString(args.sort_by, 'sort_by') || 'total'
        if (sortBy !== 'total' && sortBy !== 'name') {
          throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, '"sort_by" must be "total" or "name"')
        }
        const includeTimeline = assertOptionalBoolean(args.include_timeline, false, 'include_timeline')

        const data = await fetcher.fetchJson(dataset.indexPath)
        const dataState = resolveDataState(data)
        const allPlatforms = Array.isArray(data.platforms) ? data.platforms : []

        let matched = allPlatforms
        if (platformQuery) {
          const needle = foldText(platformQuery)
          const exact = allPlatforms.filter(
            (p) => foldText(p.slug) === needle || foldText(p.name) === needle,
          )
          matched = exact.length
            ? exact
            : allPlatforms.filter(
                (p) => foldText(p.name).includes(needle) || foldText(p.slug).includes(needle),
              )
        }

        const sorted = [...matched].sort((a, b) =>
          sortBy === 'name'
            ? String(a.name || '').localeCompare(String(b.name || ''), 'en')
            : Number(b.total || 0) - Number(a.total || 0),
        )
        const selected = sorted.slice(0, limit).map((p) => {
          const total = Number(p.total || 0)
          const detectedYes = Number(p.detection?.yes || 0)
          const decidedFully = Number(p.decisions?.fully || 0)
          const decidedPartially = Number(p.decisions?.partially || 0)
          const entry = {
            slug: p.slug,
            name: p.name,
            dossierUrl: `${SITE}/en/tools/plattformautomationsmonitor/plattform/${p.slug}/`,
            machineDossierUrl: `${SITE}/data/plattformautomationsmonitor/platforms/${p.slug}.json`,
            totalStatements: total,
            firstPeriod: p.firstPeriod,
            latestPeriod: p.latestPeriod,
            periodCount: p.periodCount,
            detection: p.detection,
            automatedDetectionShare: total > 0 ? Number((detectedYes / total).toFixed(4)) : null,
            decisions: p.decisions,
            fullyAutomatedDecisionShare: total > 0 ? Number((decidedFully / total).toFixed(4)) : null,
            anyAutomatedDecisionShare:
              total > 0 ? Number(((decidedFully + decidedPartially) / total).toFixed(4)) : null,
            outcomes: p.outcomes,
            topCategories: Array.isArray(p.categories) ? p.categories.slice(0, 6) : [],
            contentTypes: Array.isArray(p.contentTypes) ? p.contentTypes.slice(0, 6) : [],
            grounds: p.grounds,
          }
          if (includeTimeline && sorted.length === 1) {
            const rawTimeline = Array.isArray(p.timeline) ? p.timeline : Array.isArray(p.periods) ? p.periods : []
            entry.timeline = rawTimeline.map((pt) => ({
              period: pt.period,
              total: pt.total,
              detection: pt.detection,
              decisions: pt.decisions,
              outcomes: pt.outcomes,
            }))
          }
          return entry
        })

        return formatToolSuccess({
          datasetId: dataset.id,
          dataState,
          observedSince: dataset.observedSince,
          sourceCoverage: data.coverage || null,
          overallCounts: data.counts || null,
          epistemicBoundary:
            'Counts represent platform-submitted DSA Statements of Reasons, not deduplicated counts of affected users or content items. Reported automated detection or decision-making does not establish AI use, and figures do not measure moderation accuracy, fairness, or legal compliance.',
          citation: buildCitation(dataset, dataState),
          attribution: dataset.rights.creditText.en,
          rightsNotice: RIGHTS_NOTICE,
          query: platformQuery || null,
          totalMatchedPlatforms: matched.length,
          returned: selected.length,
          platforms: selected,
        })
      }

      case 'get_enforcement_actions': {
        const dataset = requireDataset('germany-eu-ai-enforcement-monitor')
        const jurisdiction = assertOptionalString(args.jurisdiction, 'jurisdiction')
        const proceduralStatus = assertOptionalString(args.procedural_status, 'procedural_status')
        const actionType = assertOptionalString(args.action_type, 'action_type')
        const query = assertOptionalString(args.query, 'query')

        const data = await fetcher.fetchJson(dataset.indexPath)
        const dataState = resolveDataState(data)
        const actions = Array.isArray(data.actions) ? data.actions : []

        const matched = actions.filter((action) => {
          if (jurisdiction && foldText(action.jurisdiction) !== foldText(jurisdiction)) return false
          if (proceduralStatus && foldText(action.proceduralStatus) !== foldText(proceduralStatus)) return false
          if (actionType && foldText(action.actionType) !== foldText(actionType)) return false
          if (query && !matchesQuery(action, query)) return false
          return true
        })

        return formatToolSuccess({
          datasetId: dataset.id,
          dataState,
          observedSince: dataset.observedSince,
          counts: data.counts || null,
          legalClock: data.legalClock || null,
          epistemicBoundary:
            'Includes only officially published authority records with explicit primary-source evidence. Legal basis (e.g. GDPR vs. EU AI Act) and monetary amount type (administrative fine vs. disgorgement/other measure) are preserved verbatim and must not be conflated.',
          citation: buildCitation(dataset, dataState),
          attribution: dataset.rights.creditText.en,
          rightsNotice: RIGHTS_NOTICE,
          filters: {
            jurisdiction: jurisdiction || null,
            procedural_status: proceduralStatus || null,
            action_type: actionType || null,
            query: query || null,
          },
          matchedActions: matched.length,
          actions: matched.map((action) => ({
            id: action.id,
            slug: action.slug,
            dossierUrl: `${SITE}/en/tools/ki-durchsetzungsmonitor/massnahme/${action.slug}/`,
            jurisdiction: action.jurisdiction,
            regionGroup: action.regionGroup,
            actionType: action.actionType,
            proceduralStatus: action.proceduralStatus,
            actionDate: action.actionDate,
            publicationDate: action.publicationDate,
            amount: action.amount || null,
            legalBasis: action.legalBasis || [],
            title: action.title,
            summary: action.summary,
            authority: action.authority
              ? {
                  id: action.authority.id,
                  shortName: action.authority.shortName,
                  name: action.authority.name,
                  jurisdiction: action.authority.jurisdiction,
                }
              : null,
            subject: action.subject || null,
            technologyEvidence: action.technologyEvidence || null,
            evidence: Array.isArray(action.evidence)
              ? action.evidence.map((ev) => ({
                  id: ev.id,
                  officialIdentifier: ev.officialIdentifier,
                  title: ev.title,
                  publishedAt: ev.publishedAt,
                  kind: ev.kind,
                  url: ev.url,
                }))
              : [],
            dateModified: action.dateModified,
          })),
        })
      }

      case 'get_german_state_ai_dossier': {
        const dataset = requireDataset('german-state-ai-evidence-layers')
        const stateQuery = assertOptionalString(args.state, 'state')
        const data = await fetcher.fetchJson(dataset.indexPath)
        const dataState = resolveDataState(data)
        const states = Array.isArray(data.states) ? data.states : []

        let matched = states
        if (stateQuery) {
          const needle = foldText(stateQuery)
          matched = states.filter((st) => {
            const fields = [
              st.slug,
              st.code,
              st.bkgStateCode,
              st.iso3166_2,
              st.names?.de,
              st.names?.en,
              st.procurementLabel,
            ]
            return fields.some((f) => foldText(f) === needle || foldText(f).includes(needle))
          })
        }

        return formatToolSuccess({
          datasetId: dataset.id,
          dataState,
          observedSince: dataset.observedSince,
          summary: data.summary || null,
          federalContext: data.federalContext || null,
          excludedProcurement: data.excludedProcurement || null,
          epistemicBoundary:
            'The three evidence layers (publicSystems, procurement, infrastructure) come from separate official sources with independent observation timestamps and coverage windows. Do not combine them into a composite state score or readiness ranking.',
          citation: buildCitation(dataset, dataState),
          attribution: dataset.rights.creditText.en,
          rightsNotice: RIGHTS_NOTICE,
          query: stateQuery || null,
          matchedStates: matched.length,
          states: matched.map((st) => ({
            id: st.id,
            code: st.code,
            iso3166_2: st.iso3166_2,
            slug: st.slug,
            names: st.names,
            profileUrl: `${SITE}${st.profilePath}`,
            machineDossierUrl: `${SITE}${st.dossier}`,
            layers: st.layers,
          })),
        })
      }

      case 'search_across_datasets': {
        const query = assertOptionalString(args.query, 'query')
        if (query.length < 2) {
          throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, '"query" must be at least 2 characters long')
        }
        const maxPerDataset = clampInt(args.max_per_dataset, 3, 1, 10, 'max_per_dataset')

        let targets = datasets
        if (args.dataset_ids !== undefined) {
          if (!Array.isArray(args.dataset_ids) || args.dataset_ids.length === 0) {
            throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, '"dataset_ids" must be a non-empty array of dataset IDs')
          }
          targets = [...new Set(args.dataset_ids)].map((id) => requireDataset(id))
        }

        const results = []
        const errors = []
        const CONCURRENCY = 6
        let cursor = 0

        await Promise.all(
          Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
            while (cursor < targets.length) {
              const ds = targets[cursor]
              cursor += 1
              try {
                const payload = await fetcher.fetchJson(ds.indexPath)
                const dataState = resolveDataState(payload)
                const arr = getByPath(payload, ds.recordsPath)
                const rows = Array.isArray(arr) ? arr : []
                const hits = rows.filter((row) => matchesQuery(row, query))
                if (hits.length > 0) {
                  results.push({
                    datasetId: ds.id,
                    datasetName: ds.name.en,
                    landingUrl: ds.landingUrl,
                    indexUrl: `${SITE}${ds.indexPath}`,
                    dataState,
                    matchedRecords: hits.length,
                    totalRecords: rows.length,
                    citation: buildCitation(ds, dataState),
                    sampleMatches: hits.slice(0, maxPerDataset).map((row) => compactRecord(row, 5)),
                  })
                }
              } catch (err) {
                errors.push({ datasetId: ds.id, error: err instanceof Error ? err.message : String(err) })
              }
            }
          }),
        )

        results.sort((a, b) => b.matchedRecords - a.matchedRecords)
        return formatToolSuccess({
          query,
          searchedDatasets: targets.length,
          datasetsWithMatches: results.length,
          epistemicBoundary:
            'Matches are independent keyword/identifier hits within each dataset. Co-occurring names across datasets never establish an official link — only exact official identifiers (TED/OCDS, MaKI, ECLI, EUCT, CORDIS PIC, federal budget title numbers) link records.',
          rightsNotice: RIGHTS_NOTICE,
          results,
          ...(errors.length ? { errors } : {}),
        })
      }

      default:
        throw new McpProtocolError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Unknown tool: ${name}`)
    }
  }

  async function readResource(uri) {
    const resourceMap = {
      'i6eal://catalog/dcat': { path: '/data/catalog/dcat.jsonld', mimeType: 'application/ld+json' },
      'i6eal://catalog/openapi': { path: '/openapi.json', mimeType: 'application/json' },
      'i6eal://catalog/apis-json': { path: '/apis.json', mimeType: 'application/json' },
      'i6eal://catalog/llms': { path: '/llms.txt', mimeType: 'text/markdown' },
    }
    if (Object.prototype.hasOwnProperty.call(resourceMap, uri)) {
      const target = resourceMap[uri]
      const text = await fetcher.fetchText(target.path)
      return [{ uri, mimeType: target.mimeType, text }]
    }

    const methMatch = uri.match(/^i6eal:\/\/datasets\/([a-z0-9-]+)\/methodology$/u)
    if (methMatch) {
      const dataset = requireDataset(methMatch[1])
      if (!dataset.methodologyPath) {
        throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `Dataset "${dataset.id}" has no methodology resource`)
      }
      const text = await fetcher.fetchText(dataset.methodologyPath)
      return [{ uri, mimeType: 'application/json', text }]
    }

    throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown resource URI: ${uri}`)
  }

  async function getPrompt(name, args = {}) {
    switch (name) {
      case 'inspect_dataset_with_epistemic_checks': {
        const datasetId = assertOptionalString(args.dataset_id, 'dataset_id') || 'germany-eu-ai-enforcement-monitor'
        requireDataset(datasetId)
        return {
          description: `Inspect dataset "${datasetId}" with full methodology, coverage, and attribution checks.`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: [
                  `Inspect the i6eal dataset "${datasetId}" using get_dataset_overview, get_dataset_methodology, and query_dataset_records (limit 10).`,
                  'Report: (1) what the dataset measures and its explicit claim boundaries, (2) source coverage vs. observation start vs. data state date, (3) key counts and notable records, and (4) the exact citation and CC BY 4.0 compilation-only rights scope.',
                ].join('\n'),
              },
            },
          ],
        }
      }

      case 'analyze_dsa_platform_automation': {
        const platform = assertOptionalString(args.platform, 'platform') || 'Google Shopping'
        return {
          description: `Analyze DSA automated moderation reports for ${platform}.`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: [
                  `Use get_platform_automation_dossier with platform="${platform}" and include_timeline=true, plus get_dataset_methodology for "eu-platform-automation-monitor".`,
                  'Explain: (1) total statements of reasons and covered months, (2) share of automated detection vs. fully/partially automated decisions, (3) top moderation outcomes and categories, and (4) the mandatory DSA epistemic limits (statements != unique affected users/items; reported automation != AI proof; not an accuracy or compliance score).',
                ].join('\n'),
              },
            },
          ],
        }
      }

      case 'summarize_ai_enforcement_landscape': {
        const jurisdiction = assertOptionalString(args.jurisdiction, 'jurisdiction')
        return {
          description: 'Summarize verified Germany & EU AI enforcement actions.',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: [
                  `Call get_enforcement_actions${jurisdiction ? ` with jurisdiction="${jurisdiction}"` : ''} and summarize every matched action.`,
                  'Clearly distinguish legal basis (e.g. GDPR vs. EU AI Act — explicitly state if EU AI Act actions are 0), procedural status, monetary amount type, and cite each official authority evidence URL with the dataset data state.',
                ].join('\n'),
              },
            },
          ],
        }
      }

      case 'compare_german_state_ai_evidence': {
        const state = assertOptionalString(args.state, 'state') || 'Bayern'
        return {
          description: `Inspect the three separate AI evidence layers for ${state}.`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: [
                  `Call get_german_state_ai_dossier with state="${state}".`,
                  'Present the three layers separately (public AI systems, procurement notices, telecommunications infrastructure) with each layer’s own observation timestamp and evidence basis. Do not invent a composite score or rank the state against other states.',
                ].join('\n'),
              },
            },
          ],
        }
      }

      default:
        throw new McpProtocolError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown prompt: ${name}`)
    }
  }

  return {
    ...definitions,
    callTool,
    readResource,
    getPrompt,
  }
}
