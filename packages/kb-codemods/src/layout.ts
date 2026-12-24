import { POD_SLUG_RE } from './contract.ts'
import { Doc } from './doc.ts'
import { slugify } from './markdown.ts'

/** Vault-relative POSIX path -> UTF-8 text. Holds every `.md` file plus the codemod state files. */
export type Files = Map<string, string>

export const STATE_DIR = '.kb-codemods'
export const REDIRECTS_PATH = `${STATE_DIR}/redirects.json`

const POD = new RegExp(POD_SLUG_RE)

export function isMarkdown(path: string): boolean {
  return path.endsWith('.md')
}

/** `<pod>/<law|evidence>/...` paths are in the archway.kb.v1 layout; everything else is legacy. */
export interface PodPath {
  pod: string
  lane: 'law' | 'evidence'
  rest: string
}

const POD_LAYOUT = new Map<string, PodPath | null>()

export function podLayout(path: string): PodPath | null {
  let hit = POD_LAYOUT.get(path)
  if (hit === undefined) {
    const [pod, lane, ...rest] = path.split('/')
    hit = !pod || !POD.test(pod) || (lane !== 'law' && lane !== 'evidence') || rest.length === 0 ? null : { pod, lane, rest: rest.join('/') }
    POD_LAYOUT.set(path, hit)
  }
  return hit
}

export function stripMd(path: string): string {
  return path.replace(/\.md$/, '')
}

export function basename(path: string): string {
  return stripMd(path.slice(path.lastIndexOf('/') + 1))
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

/**
 * The ID other documents use to point at `path`: pod-relative
 * (`law/decisions/foo`) in the pod layout, vault-relative without `.md`
 * for legacy files.
 */
export function canonicalId(path: string): string {
  const p = podLayout(path)
  return p ? `${p.lane}/${stripMd(p.rest)}` : stripMd(path)
}

/** The reference text a document at `from` should use for `to`. */
export function refFor(from: string, to: string): string {
  const a = podLayout(from)
  const b = podLayout(to)
  return a && b && a.pod === b.pod ? canonicalId(to) : stripMd(to)
}

export function docsOf(files: Files): Doc[] {
  const out: Doc[] = []
  for (const path of [...files.keys()].sort()) {
    if (isMarkdown(path)) out.push(Doc.parse(path, files.get(path) as string))
  }
  return out
}

export function readRedirects(files: Files): Record<string, string> {
  const raw = files.get(REDIRECTS_PATH)
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
}

export function writeRedirects(files: Files, redirects: Record<string, string>): void {
  const sorted = Object.fromEntries(Object.entries(redirects).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  files.set(REDIRECTS_PATH, `${JSON.stringify(sorted, null, 2)}\n`)
}

/** Kebab-case every segment so the path satisfies the contract's KbPath pattern. */
export function kebabPath(segments: readonly string[]): string {
  return segments.map(slugify).join('/')
}
