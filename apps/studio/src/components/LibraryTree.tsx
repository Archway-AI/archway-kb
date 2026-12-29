'use client'

import { useMemo, useState } from 'react'
import { ChevronRight, Search } from 'lucide-react'
import { StudioLink } from '../kb/navigation.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { uriSegments } from '../kb/paths.ts'

export interface TreeNode {
  id: string
  label: string
  kind: 'pod' | 'lane' | 'folder' | 'doc'
  /** Documents at or under this node. */
  count: number
  lifecycle?: string
  uri?: string
  children: TreeNode[]
}

/**
 * Pod → lane → folder → document. With one pod in scope the tree starts at its lanes. Folders and
 * documents sort by label; documents come after folders.
 */
export function buildLibraryTree(rows: readonly KbDocIndexRow[], opts: { podScope?: string | null; podLabel?: (slug: string) => string } = {}): TreeNode[] {
  const label = opts.podLabel ?? ((s: string) => s)
  const root: TreeNode = { id: '', label: '', kind: 'pod', count: 0, children: [] }
  const index = new Map<string, TreeNode>()
  const child = (parent: TreeNode, id: string, lbl: string, kind: TreeNode['kind']) => {
    let n = index.get(id)
    if (!n) {
      n = { id, label: lbl, kind, count: 0, children: [] }
      index.set(id, n)
      parent.children.push(n)
    }
    return n
  }
  for (const r of rows) {
    const [pod = '', lane = '', ...rest] = uriSegments(r.uri)
    if (opts.podScope && pod !== opts.podScope) continue
    let at = opts.podScope ? root : child(root, pod, label(pod), 'pod')
    const chain: TreeNode[] = [at]
    at = child(at, `${pod}/${lane}`, lane, 'lane')
    chain.push(at)
    let path = `${pod}/${lane}`
    for (const dir of rest.slice(0, -1)) {
      path = `${path}/${dir}`
      at = child(at, path, dir, 'folder')
      chain.push(at)
    }
    at.children.push({ id: r.uri, label: r.document.title, kind: 'doc', count: 1, lifecycle:r.document.lifecycle, uri: r.uri, children: [] })
    for (const n of chain) n.count++
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => (a.kind === 'doc') === (b.kind === 'doc') ? a.label.localeCompare(b.label) : a.kind === 'doc' ? 1 : -1)
    for (const n of nodes) sort(n.children)
  }
  sort(root.children)
  return root.children
}

/** Ids of every node above `uri`, so the tree can open onto the current document. */
export function ancestorIds(uri: string | null | undefined): Set<string> {
  if (!uri) return new Set()
  const [pod = '', lane = '', ...rest] = uriSegments(uri)
  const out = new Set([pod, `${pod}/${lane}`])
  let path = `${pod}/${lane}`
  for (const dir of rest.slice(0, -1)) {
    path = `${path}/${dir}`
    out.add(path)
  }
  return out
}

const MAX_FILTER_HITS = 200

export function LibraryTree({ rows, activeUri, podScope, podLabel, onNavigate }: { rows: readonly KbDocIndexRow[]; activeUri?: string | null; podScope?: string | null; podLabel?: (slug: string) => string; onNavigate?: () => void }) {
  const [filter, setFilter] = useState('')
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
  const needle = filter.trim().toLowerCase()
  const shown = useMemo(() => (needle ? rows.filter(r => (!podScope || r.uri.startsWith(`pod://${podScope}/`)) &&
    (r.document.title.toLowerCase().includes(needle) || r.uri.toLowerCase().includes(needle))).slice(0, MAX_FILTER_HITS + 1) : rows), [rows, needle, podScope])
  const tree = useMemo(() => buildLibraryTree(needle ? shown.slice(0, MAX_FILTER_HITS) : shown, { podScope, podLabel }), [shown, podScope, podLabel, needle])
  const active = useMemo(() => ancestorIds(activeUri), [activeUri])
  const isOpen = (id: string) => needle !== '' || opened.has(id) || (active.has(id) && !closed.has(id))
  const toggle = (id: string) => {
    const open = isOpen(id)
    setOpened((s) => {
      const n = new Set(s)
      if (open) n.delete(id)
      else n.add(id)
      return n
    })
    setClosed((s) => {
      const n = new Set(s)
      if (open) n.add(id)
      else n.delete(id)
      return n
    })
  }

  const render = (nodes: TreeNode[], depth: number) => (
    <ul className="ks-tree__list" role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? 'Library' : undefined}>
      {nodes.map((n) =>
        n.kind === 'doc' ? (
          <li key={n.id} role="treeitem" aria-selected={n.uri === activeUri} className="ks-tree__item">
            <StudioLink
              href={`/doc/${uriSegments(n.uri ?? '').join('/')}`}
              className="ks-tree__doc"
              aria-current={n.uri === activeUri ? 'page' : undefined}
              style={{ paddingLeft: `${0.5 + depth * 0.75}rem` }}
              title={n.uri}
              onClick={onNavigate}
              data-testid="tree-doc"
            >
              {n.label} · {n.lifecycle==='superseded'?'Replaced':n.lifecycle?.replace(/^./, c => c.toUpperCase())}
            </StudioLink>
          </li>
        ) : (
          <li key={n.id} role="treeitem" aria-expanded={isOpen(n.id)} aria-selected={false} className="ks-tree__item">
            <button type="button" className="ks-tree__branch" data-kind={n.kind} style={{ paddingLeft: `${0.25 + depth * 0.75}rem` }} onClick={() => toggle(n.id)} data-testid="tree-branch">
              <ChevronRight aria-hidden="true" size={14} className="ks-tree__chevron" />
              <span className="ks-tree__label">{n.kind==='lane'?(n.label==='law'?'Rules':'Evidence'):n.label}</span>
              <span className="ks-tree__count">{n.count.toLocaleString()}<span className="ks-tree__unit"> document{n.count === 1 ? '' : 's'}</span></span>
            </button>
            {isOpen(n.id) ? render(n.children, depth + 1) : null}
          </li>
        ),
      )}
    </ul>
  )

  return (
    <div className="ks-tree" data-testid="library-tree">
      <label className="ks-visually-hidden" htmlFor="ks-tree-filter">
        Search folders and documents
      </label>
      <div className="ks-tree-search"><Search size={15} aria-hidden /><input id="ks-tree-filter" className="ks-input ks-tree__filter" type="search" placeholder="Search folders and documents" value={filter} onChange={(e) => setFilter(e.target.value)} /></div>
      {needle && shown.length > MAX_FILTER_HITS && <p role="status">Showing the first {MAX_FILTER_HITS} matching documents.</p>}
      {tree.length === 0 ? <p className="ks-dim ks-tree__empty">{needle ? 'No match' : 'No documents'}</p> : render(tree, 0)}
    </div>
  )
}
