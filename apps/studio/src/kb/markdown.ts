import { stringify } from 'yaml'
import type { z } from 'zod'
import type { EdgeKind, KbDocumentMeta, KbSection } from '@archwayai/kb-contract'
import { GAP_ROUTE_MISSING, KbHttpError, type KbClient } from './client.ts'

type Section = z.infer<typeof KbSection>

/** Metadata the engine derives from a file's location. A source file does not write them. */
export const DERIVED_KEYS: ReadonlySet<string> = new Set(['id', 'pod_id', 'path', 'lane'])

/** One entry of a source file's frontmatter `edges:` list. */
export interface SourceEdge {
  kind: z.infer<typeof EdgeKind>
  to: string
}

/** Frontmatter as a source file writes it: no derived keys, no empty fields, then `edges:`. */
export function sourceFrontmatter(meta: KbDocumentMeta, edges: readonly SourceEdge[]): string {
  const front: Record<string, unknown> = Object.fromEntries(
    Object.entries(meta).filter(([k, v]) => !DERIVED_KEYS.has(k) && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)),
  )
  if (edges.length > 0) front.edges = edges
  return stringify(front, { lineWidth: 0 })
}

/**
 * Rebuilds a document's Markdown from its parsed sections. Lossy: sections without a body (empty
 * headings) are gone. Use it only when the server cannot serve the source file.
 */
export function composeMarkdown(meta: KbDocumentMeta, sections: readonly Section[], edges: readonly SourceEdge[] = []): string {
  const front = sourceFrontmatter(meta, edges).trimEnd()
  const body = [...sections]
    .sort((a, b) => a.ord - b.ord)
    .map((s) => {
      const path = s.breadcrumb ? s.breadcrumb.split(' > ') : []
      const heading = path.length > 0 ? `${'#'.repeat(Math.min(path.length, 3))} ${path[path.length - 1]}\n\n` : ''
      return `${heading}${s.body}`
    })
    .join('\n\n')
  return `---\n${front}\n---\n\n${body}\n`
}

export interface SplitMarkdown {
  /** YAML between the fences, or null when the document has no frontmatter. */
  frontmatter: string | null
  /** Offset of the first YAML character in the full text. */
  frontmatterOffset: number
  body: string
  bodyOffset: number
}

const FRONT = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/

export function splitFrontmatter(text: string): SplitMarkdown {
  const m = FRONT.exec(text)
  if (!m) return { frontmatter: null, frontmatterOffset: 0, body: text, bodyOffset: 0 }
  return { frontmatter: m[1] ?? '', frontmatterOffset: text.indexOf('\n') + 1, body: text.slice(m[0].length), bodyOffset: m[0].length }
}

/** Rough token estimate (4 characters per token), the same rule the fixture server uses. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export interface EditorSource {
  /** raw: the exact source file. composed: rebuilt from sections and outbound graph edges. */
  origin: 'raw' | 'composed'
  markdown: string
}

/** The text the editor opens, so an unedited proposal changes nothing on disk. */
export async function loadEditorSource(client: Pick<KbClient, 'readDocRaw' | 'readDocument' | 'documentGraph'>, id: string): Promise<EditorSource> {
  try {
    return { origin: 'raw', markdown: (await client.readDocRaw(id)).markdown }
  } catch (e) {
    if (!(e instanceof KbHttpError && e.code === GAP_ROUTE_MISSING)) throw e
  }
  const [doc, graph] = await Promise.all([client.readDocument(id), client.documentGraph(id, 1)])
  // `supersedes:` already records a supersedes edge.
  const edges = graph.edges
    .filter((e) => e.src_uri === doc.uri && e.kind !== 'supersedes')
    .map((e) => ({ kind: e.kind, to: `[[${e.dst_uri}]]` }))
  return { origin: 'composed', markdown: composeMarkdown(doc.document, doc.sections, edges) }
}

/** The local store budgets one token per four UTF-8 bytes of the returned text. */
export function sectionTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 4)
}
