import { chunkSections, type KbChunkDraft } from './chunks.ts'
import { KbDocumentMeta } from './envelope.ts'
import { PERSONAL_PATH_PATTERNS, RAW_SECRET_PATTERNS, type RawSecretKind } from './patterns.ts'
import { checkPodLink, inferPodKind, parsePodUri, type PodKinds } from './pod-uri.ts'

export const MAX_DOCUMENT_BYTES = 262_144
export const MAX_CHUNK_BYTES = 32_768

/** Quarantine reasons, in the order planIngest checks them. */
export const INGEST_REJECT_REASONS = ['malformed', 'oversized', 'raw_secret', 'personal_path', 'pod_boundary'] as const
export type IngestRejectReason = (typeof INGEST_REJECT_REASONS)[number]

export interface IngestInput {
  sourceUri: string
  meta: unknown
  body: string
  /** Hub-assigned pod kinds; unlisted pods use `inferPodKind()`. */
  kinds?: PodKinds
}

export interface QuarantineLedger {
  isQuarantined(sourceUri: string, sha256: string): boolean
}

/**
 * accept: write the document and chunks. quarantine: write one
 * kb_ingest_quarantine row and stop. skip: this exact payload already failed
 * once, so it is never retried (one strike, no WAL retry loop).
 */
export type IngestPlan =
  | { kind: 'accept'; sha256: string; document: KbDocumentMeta; chunks: KbChunkDraft[] }
  | { kind: 'quarantine'; sha256: string; byteSize: number; reason: IngestRejectReason; detail: string }
  | { kind: 'skip'; reason: 'already_quarantined'; sha256: string }

const SECRETS = RAW_SECRET_PATTERNS.map(([kind, re]) => [kind, new RegExp(re)] as const)
const PERSONAL = PERSONAL_PATH_PATTERNS.map((re) => new RegExp(re))

export function findRawSecret(text: string): RawSecretKind | null {
  return SECRETS.find(([, re]) => re.test(text))?.[0] ?? null
}

export function findPersonalPath(text: string): boolean {
  return PERSONAL.some((re) => re.test(text))
}

/** Content verdict shared with kb.ingest_violation() in SQL. */
export function ingestViolation(text: string): 'raw_secret' | 'personal_path' | null {
  if (findRawSecret(text)) return 'raw_secret'
  return findPersonalPath(text) ? 'personal_path' : null
}

const encoder = new TextEncoder()

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

type Verdict = { reason: IngestRejectReason; detail: string } | { document: KbDocumentMeta; chunks: KbChunkDraft[] }

function judge(input: IngestInput, byteSize: number): Verdict {
  const uri = parsePodUri(input.sourceUri)
  if (!uri.ok) return { reason: 'malformed', detail: 'source URI is not a pod:// URI' }
  const meta = KbDocumentMeta.safeParse(input.meta)
  if (!meta.success) {
    const fields = [...new Set(meta.error.issues.map((i) => i.path.join('.') || '(root)'))]
    return { reason: 'malformed', detail: `invalid metadata fields: ${fields.join(', ')}` }
  }
  const doc = meta.data
  if (doc.path !== uri.value.path || doc.lane !== uri.value.lane) {
    return { reason: 'malformed', detail: 'metadata path/lane disagree with the source URI' }
  }
  if (byteSize > MAX_DOCUMENT_BYTES) {
    return { reason: 'oversized', detail: `document is ${byteSize} bytes; limit is ${MAX_DOCUMENT_BYTES}` }
  }
  const chunks = chunkSections(input.body)
  const big = chunks.find((c) => encoder.encode(c.body).byteLength > MAX_CHUNK_BYTES)
  if (big) return { reason: 'oversized', detail: `section ${big.ord} exceeds ${MAX_CHUNK_BYTES} bytes` }

  const searchable = [doc.title, doc.tldr, ...doc.answers, ...doc.aliases, input.body].join('\n')
  const secret = findRawSecret(searchable)
  if (secret) return { reason: 'raw_secret', detail: `found a ${secret}; value withheld` }
  if (findPersonalPath(searchable)) return { reason: 'personal_path', detail: 'found a home-directory path' }

  const kind = input.kinds?.[uri.value.pod] ?? inferPodKind(uri.value.pod)
  if (doc.scope.startsWith('personal:') && kind !== 'personal') {
    return { reason: 'pod_boundary', detail: 'personal scope outside a personal pod' }
  }
  const crossing = doc.evidence_refs.find((ref) => !checkPodLink(input.sourceUri, ref, input.kinds).ok)
  if (crossing) return { reason: 'pod_boundary', detail: 'evidence_refs link across a forbidden pod boundary' }
  return { document: doc, chunks }
}

export async function planIngest(input: IngestInput, ledger: QuarantineLedger): Promise<IngestPlan> {
  const payload = JSON.stringify([input.sourceUri, input.meta, input.body])
  const sha256 = await sha256Hex(payload)
  if (ledger.isQuarantined(input.sourceUri, sha256)) return { kind: 'skip', reason: 'already_quarantined', sha256 }
  const byteSize = encoder.encode(input.body).byteLength
  const verdict = judge(input, byteSize)
  return 'reason' in verdict
    ? { kind: 'quarantine', sha256, byteSize, ...verdict }
    : { kind: 'accept', sha256, ...verdict }
}
