import { z } from 'zod'
import { KB_CONTRACT_VERSION, kbRegistry } from './envelope.ts'
import { KB_MCP_TOOLS } from './tools.ts'

type Json = Record<string, unknown>

/** Every registered schema as a component, with refs rooted at `base`. */
function components(base: string): Record<string, Json> {
  const { schemas } = z.toJSONSchema(kbRegistry, { io: 'input', uri: (id) => `${base}${id}` }) as {
    schemas: Record<string, Json>
  }
  return Object.fromEntries(
    Object.entries(schemas)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, { $schema: _s, $id: _i, ...rest }]) => [id, rest])
  )
}

function standalone(schema: z.ZodType): Json {
  const { $schema: _s, ...rest } = z.toJSONSchema(schema, { io: 'input', metadata: z.registry() }) as Json
  return rest
}

const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` })
const json = (id: string) => ({ content: { 'application/json': { schema: ref(id) } } })
const errors = {
  '400': { description: 'Invalid request', ...json('KbError') },
  '401': { description: 'Missing or invalid credentials', ...json('KbError') },
  '403': { description: 'Refused: missing capability, or a non-loopback Host or foreign Origin', ...json('KbError') },
  '404': { description: 'Not found in the caller view', ...json('KbError') },
}
const bodyErrors = {
  ...errors,
  '415': { description: 'Content-Type is not application/json', ...json('KbError') },
}
const ok = (id: string) => ({ '200': { description: 'OK', ...json(id) }, ...errors })
const okBody = (id: string) => ({ '200': { description: 'OK', ...json(id) }, ...bodyErrors })
const idParam = { name: 'id', in: 'path', required: true, schema: ref('Uuidv7') }
const asOfParam = { name: 'as_of', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } }

function openApi(): Json {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Archway KB HTTP API',
      version: KB_CONTRACT_VERSION,
      description:
        'Tenancy, principal and clearance come from the bearer token. Every read is filtered by row-level security on org_id.',
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/v1/kb/search': {
        post: { operationId: 'search', requestBody: { required: true, ...json('KbSearchInput') }, responses: okBody('KbSearchOutput') },
      },
      '/v1/kb/debug/search': {
        post: {
          operationId: 'debugSearch',
          description:
            'Per-stage scores (BM25, trigram, dense, RRF, rerank) and an optional principal lens. Needs the can_debug capability; filter counts cover only the caller pods.',
          requestBody: { required: true, ...json('DebugSearchRequest') },
          responses: okBody('DebugSearchResponse'),
        },
      },
      '/v1/kb/docs': {
        get: {
          operationId: 'listDocuments',
          description: 'Every document in the caller view with gap counts, ordered by pod, lane and path.',
          responses: ok('KbDocList'),
        },
      },
      '/v1/kb/docs/{id}': {
        get: { operationId: 'readDocument', parameters: [idParam, asOfParam], responses: ok('KbReadOutput') },
      },
      '/v1/kb/docs/{id}/raw': {
        get: {
          operationId: 'readRawDocument',
          description:
            'The source file byte for byte, for lossless editing. Hidden, quarantined, symlinked or secret-bearing files read as 404.',
          parameters: [idParam],
          responses: { ...ok('KbRawDocument'), '409': { description: 'The file changed since it was indexed', ...json('KbError') } },
        },
      },
      '/v1/kb/rename/preview': {
        post: {
          operationId: 'previewRename',
          description:
            'Dry run of the engine rename plan; writes nothing. Changes cover only referrers in the caller view. 403 when to_uri is outside the caller pods.',
          requestBody: { required: true, ...json('KbRenamePreviewInput') },
          responses: {
            ...okBody('KbRenamePreview'),
            '409': { description: 'Destination exists, or the move would cross a pod boundary', ...json('KbError') },
          },
        },
      },
      '/v1/kb/bases': { get: { operationId: 'listBases', responses: ok('KbBasesResponse') } },
      '/v1/kb/graph': {
        get: {
          operationId: 'vaultGraph',
          description:
            'Every document in the caller view, highest degree first, with only the edges between returned documents.',
          parameters: [
            { name: 'pod', in: 'query', required: false, schema: ref('PodSlug') },
            { name: 'lane', in: 'query', required: false, schema: ref('Lane') },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 5000, default: 2000 } },
            {
              name: 'include_unresolved',
              in: 'query',
              required: false,
              description: 'Add links from returned documents whose target the caller cannot see.',
              schema: { type: 'string', enum: ['0', '1', 'true', 'false'] },
            },
          ],
          responses: ok('KbVaultGraphResponse'),
        },
      },
      '/v1/kb/telemetry/retrieval': {
        get: {
          operationId: 'retrievalTelemetry',
          description:
            'Needs the can_decide capability. Aggregates the retrieval log since `since` (default 30 days). Chunks resolve through the caller lens; `pod` narrows hot_docs, deadwood and recent_events.',
          parameters: [
            { name: 'since', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
            { name: 'pod', in: 'query', required: false, schema: ref('PodSlug') },
            { name: 'principal', in: 'query', required: false, schema: { type: 'string', maxLength: 200 } },
            {
              name: 'tool',
              in: 'query',
              required: false,
              schema: { type: 'string', enum: ['kb_search', 'kb_read', 'kb_context', 'debug_search'] },
            },
          ],
          responses: ok('KbRetrievalTelemetry'),
        },
      },
      '/v1/kb/graph/{id}': {
        get: {
          operationId: 'documentGraph',
          parameters: [
            idParam,
            { name: 'depth', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 3, default: 1 } },
          ],
          responses: ok('KbGraphResponse'),
        },
      },
      '/v1/kb/hydrate': {
        post: { operationId: 'hydrate', requestBody: { required: true, ...json('KbContextInput') }, responses: okBody('KbContextOutput') },
      },
      '/v1/kb/proposals': {
        get: {
          operationId: 'listProposals',
          parameters: [
            { name: 'status', in: 'query', required: false, schema: ref('ProposalStatus') },
            { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: ok('KbProposalList'),
        },
        post: {
          operationId: 'createProposal',
          requestBody: { required: true, ...json('KbProposeUpdateInput') },
          responses: { '201': { description: 'Created', ...json('KbProposeUpdateOutput') }, ...bodyErrors },
        },
      },
      '/v1/kb/proposals/{id}/decision': {
        post: {
          operationId: 'decideProposal',
          description: 'Needs the can_decide capability.',
          parameters: [idParam],
          requestBody: { required: true, ...json('ProposalDecision') },
          responses: { ...okBody('KbProposal'), '409': { description: 'Proposal already decided', ...json('KbError') } },
        },
      },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: components('#/components/schemas/'),
    },
  }
}

/** File name -> JSON value for every generated file under schema/. */
export function buildKbArtifacts(): Record<string, unknown> {
  return {
    'kb-v1.schema.json': {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://schemas.archwayai.com/kb/v1/kb-v1.schema.json',
      title: KB_CONTRACT_VERSION,
      $defs: components('#/$defs/'),
    },
    'mcp-tools.json': KB_MCP_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: standalone(t.input),
      outputSchema: standalone(t.output),
    })),
    'openapi-kb-v1.json': openApi(),
  }
}
