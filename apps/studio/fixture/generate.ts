// Deterministic synthetic knowledge base for local Studio runs. Clean-room: every title, body and
// name is generated here from neutral vocabulary. No client data, no secrets.
import {
  KbDocumentMeta,
  chunkSections,
  checkPodLink,
  type KbChunkDraft,
} from '@archwayai/kb-contract'
import type { z } from 'zod'
import type { EdgeKind, KbBase } from '@archwayai/kb-contract'
import { SUPERSESSION_PHRASE_RE } from '../src/kb/lint.ts'
import { findWikilinks } from '../src/kb/paths.ts'
import { sourceFrontmatter, type SourceEdge } from '../src/kb/markdown.ts'
import type { KbDocIndexRow } from '../src/kb/gaps.ts'

export type Edge = { src_document_id: string; src_uri: string; dst_uri: string; kind: z.infer<typeof EdgeKind> }
export type Chunk = KbChunkDraft & { chunk_id: string; document_id: string }
export interface FixtureDoc {
  meta: KbDocumentMeta
  uri: string
  body: string
  /** The file as it sits on disk: source frontmatter with `edges:`, then the body. */
  source: string
  chunks: Chunk[]
  index: KbDocIndexRow
}
export interface Fixture {
  docs: FixtureDoc[]
  byId: Map<string, FixtureDoc>
  byUri: Map<string, FixtureDoc>
  edges: Edge[]
  bases: z.infer<typeof KbBase>[]
}

export const DOC_COUNT = 1500
const NOW = Date.parse('2026-12-23T12:00:00Z')
const DAY = 86_400_000

/** UUIDv7-shaped, deterministic: kind picks the rand_a nibbles so docs, chunks and pods never collide. */
export function uuidv7(kind: number, n: number): string {
  const ts = (0x019b4a2e0000 + n).toString(16).padStart(12, '0')
  const tail = n.toString(16).padStart(12, '0')
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7${kind.toString(16).padStart(3, '0')}-8000-${tail}`
}

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const POD_SPECS = [
  { slug: 'archway', kind: 'primary', title: 'Archway', description: 'Company operations', group: null, count: 800, scopes: ['company', 'company', 'team:archway', 'team:forge'] },
  { slug: 'client-alpha', kind: 'shared', title: 'Client Alpha', description: 'Shared client collection', group: 'Clients', count: 300, scopes: ['team:client-alpha'] },
  { slug: 'client-beta', kind: 'shared', title: 'Client Beta', description: '', group: 'Clients', count: 250, scopes: ['team:client-beta'] },
  { slug: 'personal-operator', kind: 'personal', title: 'Personal (Operator)', description: '', group: null, count: 150, scopes: ['personal:operator'] },
] as const

const TOPICS = ['release', 'deploy', 'incident', 'billing', 'refund', 'onboarding', 'retention', 'pricing', 'search', 'ingest', 'backup', 'access', 'audit', 'support', 'catalog', 'shipping', 'returns', 'forecast', 'privacy', 'vendor']
const TYPES = [
  { type: 'policy', dir: 'policies', lane: 'law' },
  { type: 'runbook', dir: 'runbooks', lane: 'law' },
  { type: 'decision', dir: 'decisions', lane: 'law' },
  { type: 'spec', dir: 'specs', lane: 'law' },
  { type: 'meeting', dir: 'meetings', lane: 'evidence' },
  { type: 'ticket', dir: 'tickets', lane: 'evidence' },
  { type: 'report', dir: 'reports', lane: 'evidence' },
  { type: 'note', dir: 'notes', lane: 'evidence' },
] as const
const AUTHORITIES = ['ops-council', 'eng-leads', 'finance-desk', 'support-leads', 'data-guild', 'founder']
const VERBS = ['owns', 'reviews', 'approves', 'tracks', 'documents', 'audits', 'schedules', 'escalates']
const NOUNS = ['the change window', 'the rollback plan', 'the on-call rota', 'the release train', 'customer notices', 'the audit trail', 'the cost model', 'the freeze calendar', 'the review queue', 'service owners']

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

interface Draft {
  n: number
  pod: (typeof POD_SPECS)[number]
  uri: string
  path: string
  title: string
  meta: Omit<KbDocumentMeta, 'id'> & { id: string }
  topic: string
  links: { uri: string; kind: Exclude<Edge['kind'], 'supersedes'> }[]
  /** Frontmatter edges written in a non-canonical form. They feed unnormalized_edges. */
  looseEdges: SourceEdge[]
  extra: string[]
}

/** The fixture's stand-in for kb-core's canonical edge form: the target as one [[wikilink]]. */
const CANONICAL_EDGE_TO = /^\[\[[^\]]+\]\]$/

/** Hand-written documents the live scenarios rely on. They come first so their ids are stable. */
const SHOWCASE: Array<Partial<Draft['meta']> & { pod: string; lane: 'law' | 'evidence'; path: string; title: string; topic: string }> = [
  { pod: 'archway', lane: 'law', path: 'policies/release-policy-v1.md', title: 'Release Policy v1', topic: 'release', type: 'policy', lifecycle: 'superseded', scope: 'company', clearance: 'general' },
  { pod: 'archway', lane: 'law', path: 'policies/release-policy-v2.md', title: 'Release Policy v2', topic: 'release', type: 'policy', lifecycle: 'active', scope: 'company', clearance: 'general' },
  { pod: 'archway', lane: 'law', path: 'runbooks/deploy-checklist.md', title: 'Deploy Checklist', topic: 'deploy', type: 'runbook', lifecycle: 'active', scope: 'company', clearance: 'general', aliases: ['Ship checklist'] },
  { pod: 'archway', lane: 'evidence', path: 'reports/release-retro-2026-q4.md', title: 'Release Retro 2026 Q4', topic: 'release', type: 'report', lifecycle: 'active', scope: 'team:archway', clearance: 'confidential' },
  { pod: 'archway', lane: 'law', path: 'decisions/adr-release-freeze.md', title: 'ADR: Holiday Release Freeze', topic: 'release', type: 'decision', lifecycle: 'active', scope: 'company', clearance: 'general' },
  { pod: 'archway', lane: 'law', path: 'policies/release-exceptions.md', title: 'Release Policy Exceptions', topic: 'release', type: 'policy', lifecycle: 'active', scope: 'team:archway', clearance: 'restricted' },
  { pod: 'client-alpha', lane: 'law', path: 'policies/release-policy.md', title: 'Client Alpha Release Policy', topic: 'release', type: 'policy', lifecycle: 'active', scope: 'team:client-alpha', clearance: 'general' },
  { pod: 'client-alpha', lane: 'evidence', path: 'tickets/release-window-request.md', title: 'Release Window Request', topic: 'release', type: 'ticket', lifecycle: 'active', scope: 'team:client-alpha', clearance: 'general' },
  { pod: 'client-beta', lane: 'law', path: 'policies/release-calendar.md', title: 'Client Beta Release Calendar', topic: 'release', type: 'policy', lifecycle: 'active', scope: 'team:client-beta', clearance: 'general' },
  { pod: 'personal-operator', lane: 'evidence', path: 'notes/release-thoughts.md', title: 'Release Policy Thoughts', topic: 'release', type: 'note', lifecycle: 'active', scope: 'personal:operator', clearance: 'restricted' },
]

function baseMeta(id: string, podId: string, path: string, title: string, lane: 'law' | 'evidence', type: string, topic: string, r: () => number) {
  return {
    id,
    pod_id: podId,
    path,
    title,
    tldr: `How we handle ${topic} ${type === 'policy' ? 'rules' : 'work'}: ${VERBS[Math.floor(r() * VERBS.length)]} ${NOUNS[Math.floor(r() * NOUNS.length)]}.`,
    answers: [`Who ${VERBS[Math.floor(r() * VERBS.length)]} ${topic}?`, `What is the ${topic} ${type}?`].slice(0, 1 + Math.floor(r() * 2)),
    aliases: [],
    type,
    lifecycle: 'active' as KbDocumentMeta['lifecycle'],
    lane,
    authority: AUTHORITIES[Math.floor(r() * AUTHORITIES.length)] ?? 'ops-council',
    scope: 'company',
    clearance: 'general' as KbDocumentMeta['clearance'],
    valid_from: new Date(NOW - Math.floor(r() * 300 + 30) * DAY).toISOString(),
    valid_until: null as string | null,
    supersedes: null as string | null,
    superseded_by: null as string | null,
    governs_contracts: lane === 'law' && r() < 0.15 ? ['archway.kb.v1'] : [],
    governs_symbols: [],
    evidence_refs: [],
  }
}

export function generateFixture(seed = 20261223): Fixture {
  const r = rng(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T
  const bases = POD_SPECS.map((p, i) => ({
    id: uuidv7(0x100, i),
    slug: p.slug,
    kind: p.kind,
    title: p.title,
    description: p.description,
    ...(p.group ? { group: p.group } : {}),
    document_count: p.count,
  }))
  const podId = new Map(bases.map((b) => [b.slug, b.id]))
  const drafts: Draft[] = []
  const used = new Set<string>()

  const add = (pod: (typeof POD_SPECS)[number], lane: 'law' | 'evidence', path: string, title: string, topic: string, type: string) => {
    const n = drafts.length
    const uri = `pod://${pod.slug}/${lane}/${path}`
    used.add(uri)
    const meta = baseMeta(uuidv7(0x001, n), podId.get(pod.slug) ?? '', path, title, lane, type, topic, r)
    meta.scope = pick(pod.scopes)
    const d: Draft = { n, pod, uri, path, title, meta, topic, links: [], looseEdges: [], extra: [] }
    drafts.push(d)
    return d
  }

  for (const s of SHOWCASE) {
    const pod = POD_SPECS.find((p) => p.slug === s.pod) ?? POD_SPECS[0]
    const d = add(pod, s.lane, s.path, s.title, s.topic, s.type ?? 'policy')
    Object.assign(d.meta, { lifecycle: s.lifecycle, scope: s.scope, clearance: s.clearance, aliases: s.aliases ?? [], tldr: `${s.title}: the rules and evidence for shipping a release.` })
  }

  for (const pod of POD_SPECS) {
    const have = drafts.filter((d) => d.pod.slug === pod.slug).length
    for (let i = have; i < pod.count; i++) {
      const topic = pick(TOPICS)
      const t = pick(TYPES)
      let path = `${t.dir}/${topic}-${t.type}-${i}.md`
      while (used.has(`pod://${pod.slug}/${t.lane}/${path}`)) path = path.replace('.md', '-x.md')
      const d = add(pod, t.lane, path, `${cap(topic)} ${cap(t.type)} ${i}`, topic, t.type)
      const roll = r()
      d.meta.lifecycle = roll < 0.07 ? 'draft' : roll < 0.13 ? 'proposed' : roll < 0.19 ? 'retired' : 'active'
      d.meta.clearance = pod.kind === 'personal' ? pick(['confidential', 'restricted'] as const) : pod.kind === 'shared' ? (r() < 0.75 ? 'general' : 'confidential') : pick(['general', 'general', 'confidential', 'restricted'] as const)
      if (r() < 0.12) d.meta.tldr = ''
      if (r() < 0.12) d.meta.answers = []
      if (t.type === 'runbook') d.meta.valid_from = new Date(NOW - 400 * DAY).toISOString()
      if (t.type === 'runbook') d.meta.valid_until = new Date(NOW + (r() < 0.45 ? -1 : 1) * Math.floor(r() * 120 + 5) * DAY).toISOString()
    }
  }

  const byUri = new Map(drafts.map((d) => [d.uri, d]))
  const draftAt = (uri: string) => byUri.get(uri) as Draft

  // Supersession pairs: the showcase pair, then about 6% of generated active docs.
  const pair = (oldD: Draft, newD: Draft) => {
    oldD.meta.lifecycle = 'superseded'
    oldD.meta.superseded_by = newD.meta.id
    newD.meta.supersedes = oldD.meta.id
    newD.meta.lifecycle = 'active'
    oldD.extra.push(`Superseded by [[${newD.uri}|${newD.title}]]. Read that page instead.`)
  }
  pair(draftAt('pod://archway/law/policies/release-policy-v1.md'), draftAt('pod://archway/law/policies/release-policy-v2.md'))
  for (let i = SHOWCASE.length; i < drafts.length - 1; i++) {
    const a = drafts[i] as Draft
    const b = drafts[i + 1] as Draft
    if (a.pod === b.pod && a.meta.lane === b.meta.lane && a.meta.lifecycle === 'active' && b.meta.lifecycle === 'active' && !a.meta.supersedes && r() < 0.07) {
      pair(a, b)
      i++
    }
  }

  // Showcase edges for the reader rail and the rename dry run.
  const v2 = 'pod://archway/law/policies/release-policy-v2.md'
  draftAt('pod://archway/law/runbooks/deploy-checklist.md').links.push({ uri: v2, kind: 'governs' })
  draftAt('pod://archway/evidence/reports/release-retro-2026-q4.md').links.push({ uri: v2, kind: 'evidence' })
  draftAt('pod://archway/law/decisions/adr-release-freeze.md').links.push({ uri: v2, kind: 'cites' })
  draftAt('pod://archway/law/policies/release-exceptions.md').links.push({ uri: v2, kind: 'related' })
  draftAt(v2).links.push({ uri: 'pod://archway/law/runbooks/deploy-checklist.md', kind: 'related' }, { uri: 'pod://client-alpha/law/policies/release-policy.md', kind: 'cites' })
  draftAt('pod://client-alpha/evidence/tickets/release-window-request.md').links.push({ uri: 'pod://client-alpha/law/policies/release-policy.md', kind: 'evidence' })

  // Random links that respect the pod boundary.
  const kinds = ['cites', 'governs', 'evidence', 'related'] as const
  for (const d of drafts.slice(SHOWCASE.length)) {
    const k = Math.floor(r() * 4)
    for (let j = 0; j < k; j++) {
      const target = drafts[Math.floor(r() * drafts.length)] as Draft
      if (target === d || !checkPodLink(d.uri, target.uri).ok) continue
      d.links.push({ uri: target.uri, kind: pick(kinds) })
    }
    const h = r()
    if (h < 0.04) d.extra.push(`See also [[pod://${d.pod.slug}/law/missing/${d.topic}-gone-${d.n}.md]] for the old notes.`)
    else if (h < 0.07) {
      d.extra.push(`Background lives in [[${d.path}]].`)
      d.looseEdges.push({ kind: 'related', to: d.path })
    }
    else if (h < 0.11 && d.meta.lifecycle === 'active') d.extra.push(`Note: this page is deprecated in favour of the newer ${d.topic} guide.`)
  }

  const docs: FixtureDoc[] = drafts.map((d) => {
    const body = renderBody(d, r, byUri)
    const meta = KbDocumentMeta.parse(d.meta)
    const chunks = chunkSections(body).map((c, i) => ({ ...c, chunk_id: uuidv7(0x002, d.n * 64 + i), document_id: meta.id }))
    const links = findWikilinks(body)
    const edges = [...d.links.map((l) => ({ kind: l.kind, to: `[[${l.uri}]]` })), ...d.looseEdges]
    // Like a real vault file, leave out the keys the engine defaults: scope company, clearance general.
    const front = sourceFrontmatter(meta, edges).replace(/^scope: company\n/m, '').replace(/^clearance: general\n/m, '')
    const source = `---\n${front}---\n\n${body}\n`
    return {
      meta,
      uri: d.uri,
      body,
      source,
      chunks,
      index: {
        uri: d.uri,
        document: meta,
        size_bytes: new TextEncoder().encode(source).length,
        dated_headers: (body.match(/^#{2,3} \d{4}-\d{2}-\d{2}/gm) ?? []).length,
        supersession_phrases: [...body.matchAll(SUPERSESSION_PHRASE_RE)].length,
        broken_links: links.filter((l) => l.target.startsWith('pod://') && !byUri.has(l.target)).length,
        unnormalized_edges: edges.filter((e) => !CANONICAL_EDGE_TO.test(e.to)).length,
        updated_at: new Date(NOW - (d.n % 90) * DAY).toISOString(),
      },
    }
  })

  const edges: Edge[] = []
  for (const d of drafts) {
    for (const l of d.links) if (byUri.has(l.uri)) edges.push({ src_document_id: d.meta.id, src_uri: d.uri, dst_uri: l.uri, kind: l.kind })
    for (const extra of d.extra) {
      for (const l of findWikilinks(extra)) {
        if (byUri.has(l.target) && !d.links.some((x) => x.uri === l.target)) edges.push({ src_document_id: d.meta.id, src_uri: d.uri, dst_uri: l.target, kind: 'related' })
      }
    }
    if (d.meta.supersedes) {
      const old = drafts.find((x) => x.meta.id === d.meta.supersedes)
      if (old) edges.push({ src_document_id: d.meta.id, src_uri: d.uri, dst_uri: old.uri, kind: 'supersedes' })
    }
  }

  return {
    docs,
    byId: new Map(docs.map((d) => [d.meta.id, d])),
    byUri: new Map(docs.map((d) => [d.uri, d])),
    edges,
    bases,
  }
}

function renderBody(d: Draft, r: () => number, byUri: Map<string, Draft>): string {
  const sentence = () => `${cap(pick(r, AUTHORITIES).replace('-', ' '))} ${pick(r, VERBS)} ${pick(r, NOUNS)} for every ${d.topic} change.`
  const para = (n: number) => Array.from({ length: n }, sentence).join(' ')
  const lane = d.meta.lane
  const parts = [`# ${d.title}`, '', d.meta.tldr || para(1), '']
  parts.push(lane === 'law' ? '## Rules' : '## Findings', '', para(3), '', `- ${sentence()}`, `- ${sentence()}`, `- ${sentence()}`, '')
  parts.push(lane === 'law' ? '## Procedure' : '## Context', '', para(2), '')
  if (d.extra.length > 0) parts.push(...d.extra, '')
  if (d.links.length > 0) {
    parts.push('## Links', '')
    for (const l of d.links) parts.push(`- ${l.kind}: [[${l.uri}|${byUri.get(l.uri)?.title ?? l.uri}]]`)
    parts.push('')
  }
  const log = r()
  const entries = log < 0.05 ? 40 + Math.floor(r() * 30) : log < 0.12 ? 2 + Math.floor(r() * 4) : 0
  for (let i = 0; i < entries; i++) {
    const day = new Date(NOW - (entries - i) * 3 * DAY).toISOString().slice(0, 10)
    parts.push(`## ${day} update`, '', para(4), '')
  }
  return parts.join('\n').trim()
}

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)] as T
}
