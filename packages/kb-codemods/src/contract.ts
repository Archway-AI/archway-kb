/**
 * The archway.kb.v1 values the codemods need, mirrored from
 * @archwayai/kb-contract so the CLI does not load zod and every schema at
 * startup. test/contract-parity.test.ts fails if these ever drift.
 */
export const LIFECYCLES = ['draft', 'proposed', 'active', 'superseded', 'retired'] as const
export const CLEARANCES = ['general', 'confidential', 'restricted'] as const

export const POD_SLUG_RE = '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'
export const KB_PATH_RE = '^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$'
export const DOC_TYPE_RE = '^[a-z][a-z0-9_-]{0,63}$'
export const KB_PATH_MAX = 512
export const SCOPE_RE = '^(company|team:[a-z0-9][a-z0-9-]{0,62}|personal:[a-z0-9][a-z0-9-]{0,62})$'
/** `tldr` maxLength in kb-v1.schema.json; Rust `lint` counts Unicode scalar values. */
export const TLDR_MAX = 500
export const EDGE_KINDS = ['cites', 'supersedes', 'governs', 'evidence', 'related'] as const
