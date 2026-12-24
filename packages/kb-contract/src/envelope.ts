import { z } from 'zod'
import {
  DOC_TYPE_RE,
  KB_PATH_MAX,
  KB_PATH_RE,
  POD_SLUG_MAX,
  POD_SLUG_RE,
  POD_URI_MAX,
  POD_URI_RE,
  SCOPE_RE,
  UUIDV7_RE,
} from './patterns.ts'

export const KB_CONTRACT_VERSION = 'archway.kb.v1'

export const LIFECYCLES = ['draft', 'proposed', 'active', 'superseded', 'retired'] as const
export const LANES = ['law', 'evidence'] as const
export const CLEARANCES = ['general', 'confidential', 'restricted'] as const
export const INTENTS = ['law', 'evidence', 'both'] as const
/**
 * How a pod may link. `primary` is the hub's own pod and may cite `shared`
 * pods; `shared` pods only link inside themselves; `personal` pods are sealed.
 * A pod slug carries no kind: the hub assigns it, else `inferPodKind()`.
 */
export const POD_KINDS = ['primary', 'shared', 'personal'] as const
export const EDGE_KINDS = ['cites', 'supersedes', 'governs', 'evidence', 'related'] as const
/** Action Ledger's canonical decline codes, in ledger order. */
export const DECLINE_CODES = [
  'missing_business_rule',
  'wrong_judgment',
  'wrong_tone_or_creative',
  'bad_or_stale_data',
  'timing_only',
] as const

/** Every registered schema becomes a named component in the generated JSON artifacts. */
export const kbRegistry = z.registry<{ id: string; description?: string }>()

export const Lifecycle = z.enum(LIFECYCLES).register(kbRegistry, { id: 'Lifecycle' })
export const Lane = z.enum(LANES).register(kbRegistry, { id: 'Lane' })
export const Clearance = z.enum(CLEARANCES).register(kbRegistry, { id: 'Clearance' })
export const Intent = z.enum(INTENTS).register(kbRegistry, {
  id: 'Intent',
  description: 'law = rules that govern; evidence = records that show; both = blend.',
})
export const PodKind = z.enum(POD_KINDS).register(kbRegistry, { id: 'PodKind' })
export const DeclineCode = z.enum(DECLINE_CODES).register(kbRegistry, { id: 'DeclineCode' })
export const EdgeKind = z.enum(EDGE_KINDS).register(kbRegistry, { id: 'EdgeKind' })

/** Lowercase canonical UUIDv7. Uppercase input is accepted and lowercased. */
export const Uuidv7 = z
  .string()
  .trim()
  .toLowerCase()
  .regex(new RegExp(UUIDV7_RE), 'must be a UUIDv7')
  .register(kbRegistry, { id: 'Uuidv7' })
export const PodSlug = z
  .string()
  .max(POD_SLUG_MAX)
  .regex(new RegExp(POD_SLUG_RE), 'must be a lowercase slug: letters, digits and single hyphens, starting with a letter')
  .register(kbRegistry, { id: 'PodSlug' })
export const KbPath = z
  .string()
  .max(KB_PATH_MAX)
  .regex(new RegExp(KB_PATH_RE), 'must be a lowercase relative path with no dot segments')
  .register(kbRegistry, { id: 'KbPath' })
export const PodUri = z
  .string()
  .max(POD_URI_MAX)
  .regex(new RegExp(POD_URI_RE), 'must be pod://<pod>/<law|evidence>/<path>')
  .register(kbRegistry, { id: 'PodUri' })
export const Scope = z
  .string()
  .regex(new RegExp(SCOPE_RE), 'must be company, team:<id> or personal:<id>')
  .register(kbRegistry, { id: 'Scope' })
export const DocType = z.string().regex(new RegExp(DOC_TYPE_RE))
export const IsoDateTime = z.iso.datetime({ offset: true })

const label = (max: number) => z.string().trim().min(1).max(max)

const KbDocumentMetaShape = z.strictObject({
  id: Uuidv7,
  pod_id: Uuidv7,
  path: KbPath,
  title: label(300),
  tldr: z.string().trim().max(500),
  answers: z.array(label(500)).max(50),
  aliases: z.array(label(200)).max(50),
  type: DocType,
  lifecycle: Lifecycle,
  lane: Lane,
  authority: label(128),
  scope: Scope,
  clearance: Clearance,
  valid_from: IsoDateTime.nullable(),
  valid_until: IsoDateTime.nullable(),
  supersedes: Uuidv7.nullable(),
  superseded_by: Uuidv7.nullable(),
  governs_contracts: z.array(label(200)).max(100),
  governs_symbols: z.array(label(200)).max(100),
  evidence_refs: z.array(PodUri).max(100),
})

/**
 * archway.kb.v1 document metadata. Cross-field rules (mirrored by CHECKs in
 * 0001_kb_core.sql): lifecycle is `superseded` exactly when `superseded_by`
 * is set, a document never supersedes itself, and validity windows are ordered.
 */
export const KbDocumentMeta = KbDocumentMetaShape.superRefine((d, ctx) => {
  if ((d.lifecycle === 'superseded') !== (d.superseded_by !== null)) {
    ctx.addIssue({ code: 'custom', path: ['superseded_by'], message: 'set exactly when lifecycle is superseded' })
  }
  if (d.supersedes === d.id || d.superseded_by === d.id) {
    ctx.addIssue({ code: 'custom', path: ['supersedes'], message: 'a document cannot supersede itself' })
  }
  if (d.valid_from && d.valid_until && Date.parse(d.valid_until) <= Date.parse(d.valid_from)) {
    ctx.addIssue({ code: 'custom', path: ['valid_until'], message: 'must be after valid_from' })
  }
}).register(kbRegistry, { id: 'KbDocumentMeta' })

export type KbDocumentMeta = z.infer<typeof KbDocumentMeta>
export type Lane = z.infer<typeof Lane>
export type Intent = z.infer<typeof Intent>
export type DeclineCode = z.infer<typeof DeclineCode>
export type PodKind = (typeof POD_KINDS)[number]
