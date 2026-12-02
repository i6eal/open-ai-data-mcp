# i6eal Open AI Data MCP Server

[![i6eal/open-ai-data-mcp MCP server](https://glama.ai/mcp/servers/i6eal/open-ai-data-mcp/badges/score.svg)](https://glama.ai/mcp/servers/i6eal/open-ai-data-mcp)
[![i6eal Open AI Data MCP connector](https://glama.ai/mcp/connectors/de.i6eal/open-ai-data/badges/score.svg)](https://glama.ai/mcp/connectors/de.i6eal/open-ai-data)
[![mcptry](https://mcptry.com/badge/de.i6eal/open-ai-data)](https://mcptry.com/servers/de.i6eal/open-ai-data)

Stateless, read-only, zero-authentication [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server over all **16 catalogued datasets** of the **i6eal Open AI Data API** covering artificial intelligence in Germany and the European Union.

- **Hosted Streamable HTTP endpoint:** `https://i6eal.de/mcp`
- **MCP Server Card (SEP-2127):** `https://i6eal.de/.well-known/mcp/server-card.json`
- **Official MCP Registry:** `de.i6eal/open-ai-data` ([registry record](https://registry.modelcontextprotocol.io/v0.1/servers?search=de.i6eal/open-ai-data))
- **Open Data Hub:** `https://i6eal.de/en/tools/data/` · `https://i6eal.de/tools/daten/`
- **RFC 9727 API Catalog:** `https://i6eal.de/.well-known/api-catalog`
- **OpenAPI 3.0.3:** `https://i6eal.de/openapi.json`
- **DCAT-AP Catalogue (JSON-LD):** `https://i6eal.de/data/catalog/dcat.jsonld`
- **APIs.json:** `https://i6eal.de/apis.json`
- **Reading & attribution rules:** `https://i6eal.de/llms.txt`

Zero runtime npm dependencies. Pure ESM Node 20+.

## Quick Connect (Hosted Remote — Recommended)

No API key, registration, or local install required.

### Claude Code
```bash
claude mcp add --transport http open-ai-data https://i6eal.de/mcp
```

### Cursor / VS Code / Claude Desktop (Streamable HTTP)
```json
{
  "mcpServers": {
    "i6eal-open-ai-data": {
      "url": "https://i6eal.de/mcp"
    }
  }
}
```

### Local `stdio` Mode
```bash
git clone https://github.com/i6eal/open-ai-data-mcp.git
cd open-ai-data-mcp
node src/stdio.mjs
```

```json
{
  "mcpServers": {
    "i6eal-open-ai-data": {
      "command": "node",
      "args": ["/path/to/open-ai-data-mcp/src/stdio.mjs"]
    }
  }
}
```

## Browse Tools & Test Online on Glama

You can inspect `i6eal/open-ai-data-mcp` on [Glama MCP Servers](https://glama.ai/mcp/servers/i6eal/open-ai-data-mcp) (and its hosted remote endpoint on [Glama MCP Connectors](https://glama.ai/mcp/connectors/de.i6eal/open-ai-data)) before installing anything locally:

- Browse all 10 read-only tools, resources, prompts, and check the server's quality score
- Test the server live online in your browser using the [Glama MCP Inspector](https://glama.ai/mcp/inspector)

## Available Tools (10 strictly read-only tools)

Every tool declares `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`, returns bounded paginated results, and attaches `dataState`, citation text, and attribution scope:

| Tool | Description |
| --- | --- |
| `list_datasets` | List or filter all 16 catalogued German & EU AI datasets with bilingual titles, states, distributions, and sources |
| `get_dataset_overview` | Fetch live top-level summary counts, temporal coverage, data state, and distributions without dumping multi-MB arrays |
| `get_dataset_methodology` | Read a dataset's `methodology.json` stating collection rules, official sources, and explicit claim boundaries |
| `query_dataset_records` | Search and paginate records from any dataset's primary JSON list or sibling CSV distribution |
| `get_dataset_changes` | Parse RFC 4287 Atom change feeds for datasets tracking revisions over time |
| `get_dcat_catalogue` | Read the live DCAT-AP JSON-LD catalogue or a single dataset node |
| `get_platform_automation_dossier` | Inspect EU DSA platform automated detection vs. automated decision breakdowns (European Commission DSA Transparency Database) |
| `get_enforcement_actions` | Filter verified official AI enforcement actions in Germany and the EU with procedural status and primary evidence URLs |
| `get_german_state_ai_dossier` | Inspect any of Germany's 16 Bundesländer across its three separate AI evidence layers |
| `search_across_datasets` | Search an official identifier (ECLI, TED, EUCT, budget title number) or keyword across datasets |

Also exposes **4 MCP resources** (`i6eal://catalog/{dcat,openapi,apis-json,llms}`), **1 resource template** (`i6eal://datasets/{dataset_id}/methodology`), and **4 research prompts**.

## Covered Datasets (16)

1. German AI Procurement Chronicle (`procurement-chronicle`)
2. Observed Changes in Public AI Procurement (`procurement-observed-changes`)
3. Federal AI Budget Monitor (`federal-ai-budget-monitor`)
4. Public AI System Evidence Pass (`public-ai-system-evidence-pass`)
5. German AI Evidence Network (`german-ai-evidence-network`)
6. Federal AI Case Law Observatory (`federal-ai-case-law-observatory`)
7. AI Supervision Monitor (`ai-supervision-monitor`)
8. AI Standardisation Monitor (`ai-standardisation-monitor`)
9. EU AI Transparency Evidence Monitor (`eu-ai-transparency-evidence-monitor`)
10. German & EU AI Adoption Atlas (`german-eu-ai-adoption-atlas`)
11. Parliamentary AI Accountability Monitor (`parliamentary-ai-accountability-monitor`)
12. German State AI Evidence Layers (`german-state-ai-evidence-layers`)
13. EU Platform Automation Monitor (`eu-platform-automation-monitor`)
14. EU AI Medical Device Lifecycle Monitor (`eu-ai-medical-device-lifecycle-monitor`)
15. AI Enforcement Monitor Germany & EU (`germany-eu-ai-enforcement-monitor`)
16. EU AI Clinical Trial Lifecycle Monitor (`eu-ai-clinical-trial-lifecycle-monitor`)

## Epistemic Boundaries & Licensing

- **Code license:** MIT (see `LICENSE`).
- **Data license:** CC BY 4.0 applies **only** to the i6eal compilation, structure, and original descriptions — never as a blanket licence over underlying official source records. Check each dataset's upstream sources and reuse terms at `https://i6eal.de/en/tools/data/`.
- **Exact identifiers only:** Records are linked exclusively on official identifiers (TED/OCDS, MaKI, ECLI, EUCT, CORDIS PIC, federal budget title numbers); shared names never create links.
- **No synthetic scores:** Datasets publish no compliance scores, readiness rankings, or completeness claims.

## Development & Tests

```bash
npm test
```
