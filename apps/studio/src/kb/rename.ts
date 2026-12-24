import type { z } from 'zod'
import { PodUri, parsePodUri, type KbGraphResponse, type KbReadOutput } from '@archwayai/kb-contract'
import { GAP_ROUTE_MISSING, KbHttpError, type KbClient } from './client.ts'
import { findWikilinks } from './paths.ts'

type Graph = z.infer<typeof KbGraphResponse>
type Read = z.infer<typeof KbReadOutput>

/** One line the rename rewrites, shown before the user confirms. */
export interface RenameLinkChange {
  uri: string
  title: string
  /** Section breadcrumb when Studio planned from sections; null when the engine planned from the file. */
  section: string | null
  /** 1-based, within the section body or within the source file. */
  line: number
  before: string
  after: string
}

export interface RenameEdge {
  srcUri: string
  kind: string
}

export type RenamePlan =
  | { ok: false; error: string }
  | {
      ok: true
      /** engine: POST /v1/kb/rename/preview. studio: built here from archway.kb.v1 reads. */
      source: 'engine' | 'studio'
      from: string
      to: string
      links: RenameLinkChange[]
      rewrites: number
      documents: number
      edges: RenameEdge[]
    }

export function validateRenameTarget(from: string, to: string, knownUris: ReadonlySet<string>): string | null {
  if (to === from) return 'The new URI is the same as the current one.'
  if (!PodUri.safeParse(to).success) return 'Use pod://<pod>/<law|evidence>/<path> with a lowercase path.'
  const a = parsePodUri(from)
  const b = parsePodUri(to)
  if (!a.ok || !b.ok) return 'Malformed URI.'
  if (a.value.pod !== b.value.pod) return 'Rename stays inside one pod. Moving across pods changes who can see the document.'
  if (knownUris.has(to)) return 'A document already exists at that URI.'
  return null
}

function linkForms(p: { lane: string; path: string }) {
  const path = p.path.replace(/\.md$/, '')
  return { stem: path.slice(path.lastIndexOf('/') + 1), path, lanePath: `${p.lane}/${path}` }
}

/**
 * The target a wikilink in `src` carries once `from` is renamed to `to`, written in the same form,
 * or null when the link names another document. A full pod:// URI resolves anywhere. Inside the
 * pod, so do `lane/path` and a bare stem. A lane-relative `path` resolves only within its lane.
 */
export function retarget(target: string, from: string, to: string, src: string): string | null {
  if (target === from) return to
  const a = parsePodUri(from)
  const b = parsePodUri(to)
  const s = parsePodUri(src)
  if (!a.ok || !b.ok || !s.ok || s.value.pod !== a.value.pod) return null
  const md = target.endsWith('.md') ? '.md' : ''
  const bare = md ? target.slice(0, -md.length) : target
  const old = linkForms(a.value)
  const next = linkForms(b.value)
  if (bare === old.lanePath) return next.lanePath + md
  if (bare === old.stem) return next.stem + md
  if (bare === old.path && s.value.lane === a.value.lane) return (b.value.lane === a.value.lane ? next.path : next.lanePath) + md
  return null
}

/** Rewrites every link to `from` on one line of `src`, keeping each link's heading and label. */
export function rewriteLine(line: string, from: string, to: string, src: string): { after: string; count: number } {
  let after = line
  let count = 0
  for (const link of findWikilinks(line).reverse()) {
    const target = retarget(link.target, from, to, src)
    if (target === null) continue
    after = after.slice(0, link.targetIndex) + target + after.slice(link.targetIndex + link.target.length)
    count++
  }
  return { after, count }
}

function inboundEdges(graph: Graph, uri: string) {
  return graph.edges.filter((e) => e.dst_uri === uri && e.src_uri !== uri)
}

/**
 * Dry run of a rename, built only from archway.kb.v1 reads: the graph names the documents that link
 * here, and reading each one finds the exact wikilinks to rewrite. Nothing is written.
 */
export async function planRename(input: {
  from: string
  to: string
  knownUris: ReadonlySet<string>
  graph: Graph
  read: (documentId: string) => Promise<Read>
}): Promise<RenamePlan> {
  const error = validateRenameTarget(input.from, input.to, input.knownUris)
  if (error) return { ok: false, error }

  const inbound = inboundEdges(input.graph, input.from)
  const docs = await Promise.all([...new Set(inbound.map((e) => e.src_document_id))].map((id) => input.read(id)))

  const links: RenameLinkChange[] = []
  let rewrites = 0
  for (const doc of docs) {
    for (const section of [...doc.sections].sort((a, b) => a.ord - b.ord)) {
      section.body.split('\n').forEach((before, i) => {
        const { after, count } = rewriteLine(before, input.from, input.to, doc.uri)
        if (count === 0) return
        rewrites += count
        links.push({ uri: doc.uri, title: doc.document.title, section: section.breadcrumb, line: i + 1, before, after })
      })
    }
  }

  return {
    ok: true,
    source: 'studio',
    from: input.from,
    to: input.to,
    links,
    rewrites,
    documents: new Set(links.map((l) => l.uri)).size,
    edges: inbound.map((e) => ({ srcUri: e.src_uri, kind: e.kind })),
  }
}

/**
 * The plan the rename dialog shows: the engine's own preview when the server offers one, else
 * Studio's plan from contract reads.
 */
export async function dryRunRename(
  client: Pick<KbClient, 'previewRename' | 'documentGraph' | 'readDocument'>,
  input: { from: string; to: string; documentId: string; knownUris: ReadonlySet<string> },
): Promise<RenamePlan> {
  const error = validateRenameTarget(input.from, input.to, input.knownUris)
  if (error) return { ok: false, error }
  const graph = await client.documentGraph(input.documentId, 1)
  try {
    const preview = await client.previewRename({ from_uri: input.from, to_uri: input.to })
    return {
      ok: true,
      source: 'engine',
      from: input.from,
      to: input.to,
      links: preview.changes.map((c) => ({ ...c, section: null })),
      rewrites: preview.total_rewrites,
      documents: preview.affected_files,
      edges: inboundEdges(graph, input.from).map((e) => ({ srcUri: e.src_uri, kind: e.kind })),
    }
  } catch (e) {
    if (!(e instanceof KbHttpError && e.code === GAP_ROUTE_MISSING)) throw e
  }
  return planRename({ ...input, graph, read: (id) => client.readDocument(id) })
}

/** The proposal a confirmed rename files. The Rust engine applies it atomically on accept. */
export function renameProposal(plan: Extract<RenamePlan, { ok: true }>, targetId: string, markdown: string) {
  return {
    target: targetId,
    proposed_markdown: markdown,
    rationale: `Rename ${plan.from} -> ${plan.to}. Rewrites ${plan.rewrites} wikilink(s) in ${plan.documents} document(s).`,
    evidence_refs: [...new Set(plan.links.map((l) => l.uri))].slice(0, 100),
  }
}
