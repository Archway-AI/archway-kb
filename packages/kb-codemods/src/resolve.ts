import type { Doc } from './doc.ts'
import { basename, dirname, podLayout, stripMd } from './layout.ts'
import { slugify } from './markdown.ts'

export type Resolution =
  | { status: 'ok'; path: string; via: 'path' | 'redirect' | 'name' | 'loose' }
  | { status: 'ambiguous'; candidates: string[] }
  | { status: 'missing' }

interface Entry {
  path: string
  scope: string
}

/**
 * Read-only index over a vault snapshot. Exact resolution mirrors how a vault
 * reader follows a link (path, redirect, then unique name/title/alias).
 * Loose resolution (case, punctuation, moved folder) is only used by the
 * repair codemod, and only a single in-scope match counts.
 */
export class Resolver {
  private readonly byPath = new Map<string, string>()
  private readonly byPathLower = new Map<string, string[]>()
  private readonly byName = new Map<string, Entry[]>()
  private readonly byLoose = new Map<string, Entry[]>()
  /** Every trailing run of path segments (`Folder/Name`, `Name`) -> paths, for partial-path links. */
  private readonly bySuffix = new Map<string, string[]>()
  private readonly redirects: Record<string, string>
  private readonly defaultPod: string

  constructor(docs: readonly Doc[], redirects: Record<string, string>, defaultPod: string) {
    this.redirects = redirects
    this.defaultPod = defaultPod
    for (const doc of docs) {
      const key = stripMd(doc.path)
      this.byPath.set(key, doc.path)
      push(this.byPathLower, key.toLowerCase(), doc.path)
      const segs = key.split('/')
      for (let i = 1; i < segs.length; i++) push(this.bySuffix, segs.slice(i).join('/'), doc.path)
      const scope = this.scopeOf(doc.path)
      const names = new Set([basename(doc.path)])
      if (doc.editable) {
        const title = doc.str('title')
        if (title) names.add(title)
        for (const a of doc.list('aliases')) names.add(a.trim())
      }
      for (const n of names) {
        addEntry(this.byName, n, { path: doc.path, scope })
        const loose = slugify(n)
        if (loose) addEntry(this.byLoose, loose, { path: doc.path, scope })
      }
    }
  }

  has(path: string): boolean {
    return this.byPath.has(stripMd(path))
  }

  scopeOf(path: string): string {
    return podLayout(path)?.pod ?? this.defaultPod
  }

  /** Strips wikilink brackets, aliases, anchors, `.md` and a leading `./`. */
  static clean(ref: string): string {
    let r = ref.trim()
    const wl = /^\[\[([\s\S]*)\]\]$/.exec(r)
    if (wl) r = wl[1] as string
    r = r.replace(/\\*\|[\s\S]*$/, '').replace(/#[\s\S]*$/, '')
    return stripMd(r.trim())
  }

  resolve(from: string, ref: string, opts: { loose?: boolean } = {}): Resolution {
    const target = Resolver.clean(ref)
    if (!target) return { status: 'missing' }
    const exact = this.resolveExact(from, target)
    if (exact.status !== 'missing' || !opts.loose) return exact
    return this.resolveLoose(from, target)
  }

  private resolveExact(from: string, target: string): Resolution {
    for (const key of this.pathCandidates(from, target)) {
      const path = this.byPath.get(key)
      if (path) return { status: 'ok', path, via: 'path' }
    }
    const redirected = this.followRedirects(target) ?? this.followRedirects(stripMd(this.podPrefixed(from, target)))
    if (redirected) return { status: 'ok', path: redirected, via: 'redirect' }

    const scope = this.scopeOf(from)
    const named = (this.byName.get(target) ?? []).filter((e) => e.scope === scope)
    const suffix = target.includes('/') ? this.suffixMatches(target, scope) : []
    return pick([...named.map((e) => e.path), ...suffix], 'name')
  }

  private resolveLoose(from: string, target: string): Resolution {
    const scope = this.scopeOf(from)
    const lowered = (this.byPathLower.get(target.toLowerCase()) ?? []).filter((p) => this.scopeOf(p) === scope)
    if (lowered.length > 0) return pick(lowered, 'loose')
    const last = target.slice(target.lastIndexOf('/') + 1)
    const loose = slugify(last)
    const hits = (this.byLoose.get(loose) ?? []).filter((e) => e.scope === scope).map((e) => e.path)
    return pick(hits, 'loose')
  }

  private pathCandidates(from: string, target: string): string[] {
    const out: string[] = []
    if (target.startsWith('./') || target.startsWith('../')) out.push(normalize(`${dirname(from)}/${target}`))
    else {
      const p = podLayout(from)
      if (p) out.push(`${p.pod}/${target}`)
      out.push(target)
    }
    return out
  }

  private podPrefixed(from: string, target: string): string {
    const p = podLayout(from)
    return p ? `${p.pod}/${target}` : target
  }

  private suffixMatches(target: string, scope: string): string[] {
    return (this.bySuffix.get(target) ?? []).filter((p) => this.scopeOf(p) === scope)
  }

  private followRedirects(key: string): string | null {
    let cur = key
    const seen = new Set<string>()
    while (Object.hasOwn(this.redirects, cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = this.redirects[cur] as string
      const path = this.byPath.get(cur)
      if (path) return path
    }
    return null
  }
}

function pick(paths: string[], via: 'name' | 'loose'): Resolution {
  const unique = [...new Set(paths)].sort()
  if (unique.length === 1) return { status: 'ok', path: unique[0] as string, via }
  return unique.length === 0 ? { status: 'missing' } : { status: 'ambiguous', candidates: unique }
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function addEntry(map: Map<string, Entry[]>, key: string, entry: Entry): void {
  const list = map.get(key)
  if (!list) map.set(key, [entry])
  else if (!list.some((e) => e.path === entry.path)) list.push(entry)
}

function normalize(path: string): string {
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '..') out.pop()
    else if (seg !== '.' && seg !== '') out.push(seg)
  }
  return out.join('/')
}
