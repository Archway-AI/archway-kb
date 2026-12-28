'use client'

import { Disclosure, EmptyState } from '@archwayai/ui/ui'
import { LifecycleChip } from './Chips.tsx'
import { Badge } from '@archwayai/ui/ui'
import { Route } from 'lucide-react'
import type { ReactNode } from 'react'
import { EDGE_STYLE } from '../kb/graph.ts'
import { connection, describeHop, type ListModel, type Ref } from '../kb/graph-views.ts'
import { StudioLink } from '../kb/navigation.tsx'
import { uriSegments } from '../kb/paths.ts'
import { GHOST_LABEL } from './GraphSvg.tsx'

const docHref = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

function routeLabel(verb: string) {
  const kind = verb.replace(/[←→]/g, '').trim()
  const label = kind === 'cites' ? 'Cites' : EDGE_STYLE[kind as keyof typeof EDGE_STYLE]?.label
  return <span title={describeHop(verb)}>{label ?? '—'}</span>
}

function DocRef({ r, dim }: { r: Ref; dim?: (uri: string) => boolean }) {
  if (r.ghost === 'hidden') return <span>One document you cannot see</span>
  if (r.ghost) {
    return (
      <span className="ks-twin__ghost" data-testid="twin-ghost">
        <span className="ks-mono">{r.uri}</span> <span className="ks-dim">· {GHOST_LABEL[r.ghost]}</span>
      </span>
    )
  }
  return (
    <StudioLink href={docHref(r.uri)} data-dim={dim?.(r.uri) ? 'true' : undefined} data-testid="twin-link" title={r.uri}>
      {r.title}
    </StudioLink>
  )
}

const n = (v: number) => <span data-metric>{v.toLocaleString()}</span>

/**
 * The accessible twin of a graph view: the same model as semantic tables and lists. It keeps
 * every row the drawing caps, so nothing is only reachable by pointer.
 */
export function ListTwin({ model, dim, groupHref, describe }: { model: ListModel; describe?: (uri: string) => [string, string] | null; dim?: (uri: string) => boolean; groupHref?: (key: string) => string }): ReactNode {
  switch (model.kind) {
    case 'neighbourhood':
      if (model.groups.length === 0) return <p className="ks-dim">No typed links in or out of {model.focus.title}.</p>
      return (
        <table className="ks-twin__table" data-testid="list-twin" data-kind={model.kind}>
          <thead><tr>{['Document', 'Connection', 'Collection', 'Kind'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>
            {model.groups.flatMap(g => g.rows.map(r => {
              const facts = r.ghost ? null : describe?.(r.uri)
              return <tr key={g.side + g.verb + r.uri}>
                <th scope="row"><DocRef r={r} dim={dim} /></th>
                <td>{connection(g.verb, g.side)}</td>
                <td>{facts?.[0]}</td><td>{facts?.[1]}</td>
              </tr>
            }))}
          </tbody>
        </table>
      )
    case 'impact':
      return (
        <table className="ks-twin__table" data-testid="list-twin" data-kind={model.kind}>

          <thead>
            <tr>
              <th scope="col">Depth</th>
              <th scope="col">Document</th>
              <th scope="col">Via</th>
            </tr>
          </thead>
          <tbody>
            {!model.rows.length && <tr><td colSpan={3}>No documents in your view depend on {model.focus.title} within {model.limit === 2 ? 'two' : 'three'} links.</td></tr>}
            {model.rows.map((r, i) => (
              <tr key={r.ref?.uri ?? `more:${i}`}>
                <td data-metric>{r.depth}</td>
                <th scope="row" style={{ paddingLeft: `${(r.depth - 1) * 1.25 + 0.5}rem` }}>
                  {r.ref ? <DocRef r={r.ref} dim={dim} /> : <span className="ks-dim">+{r.more?.toLocaleString()} more not shown</span>}
                </th>
                <td title={describeHop(r.via)}><DocRef r={r.parent} /></td>
              </tr>
            ))}
          </tbody>
          {!!model.rows.length && <tfoot><tr><td colSpan={3}>{model.rows.filter(r => r.ref && r.depth === 1).length} directly, {model.rows.filter(r => r.ref && r.depth > 1).length} more through them</td></tr></tfoot>}
        </table>
      )
    case 'lineage':
      return (
        <table className="ks-twin__table" data-testid="list-twin" data-kind={model.kind} aria-label="Supersession chain, oldest first">
          <thead><tr><th>Document</th><th>Status</th><th>Starts</th><th>Ends</th></tr></thead>
          <tbody>{model.rows.map(r => (
            <tr key={r.ref.uri} aria-current={r.focus ? 'true' : undefined}>
              <th scope="row"><DocRef r={r.ref} dim={dim} /></th>
              <td>{r.lifecycle === 'superseded' ? <Badge tone="idle" data-lifecycle={r.lifecycle}>Replaced</Badge> : <LifecycleChip lifecycle={r.lifecycle} />}</td>
              {[r.validFrom, r.validUntil].map((date, i) => (
                <td key={i}>{date ? new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—'}</td>
              ))}
            </tr>
          ))}</tbody>
        </table>
      )
    case 'path':
      if (!model.routes.length) return <div className="ks-twin__empty">
        <EmptyState icon={<Route />} title="No path within five links"
          description={`${model.from.title} and ${model.to.title} have no path in your view.`} />
      </div>
      return (
        <div className="ks-twin__scroll" data-testid="list-twin" data-kind={model.kind}>
          <table className="ks-twin__table">
            <thead><tr><th>Route</th><th>From</th><th>Links to</th><th>Next step</th><th>To</th></tr></thead>
            <tbody>{model.routes.map((route, i) => (
              <tr key={i}>
                <th scope="row">{i + 1}</th>
                <td><DocRef r={model.from} dim={dim} /></td>
                <td>{route.steps.length > 2 ? <DocRef r={route.steps[1]!} dim={dim} /> : routeLabel(route.verbs[0] ?? '')}</td>
                <td>{route.steps.slice(2, -1).map(step => <span key={step.uri}><DocRef r={step} dim={dim} /> · </span>)}{route.verbs.length > 1 ? routeLabel(route.verbs.at(-1)!) : '—'}
                </td>
                <td><DocRef r={model.to} dim={dim} /></td>
              </tr>
            ))}</tbody>
            <tfoot><tr><td colSpan={5}>Up to 3 routes with 5 links each</td></tr></tfoot>
          </table>
          <Disclosure summary="For developers">
            {model.routes.map((route, i) => <p key={i}>Route {i + 1} · {route.verbs.map(describeHop).join(' · ')}</p>)}
          </Disclosure>
        </div>
      )
    case 'overview':
      return (
        <div className="ks-twin__scroll">
          <table className="ks-twin__table ks-twin__matrix" data-testid="list-twin" data-kind={model.kind}>
            <thead>
              <tr>
                <th scope="col">
                  From {model.group === 'pods' ? 'collection' : model.group === 'types' ? 'type' : 'collection and type'}
                </th>
                <th scope="col">Documents</th>
                {model.groups.map((g) => (
                  <th key={g.key} scope="col">
                    {g.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {model.groups.map((g, i) => (
                <tr key={g.key}>
                  <th scope="row">{groupHref && g.key !== '(other)' ? <StudioLink href={groupHref(g.key)}>› {g.label}</StudioLink> : g.label}</th>
                  <td className="ks-twin__num">{n(g.count)}</td>
                  {(model.matrix[i] ?? []).map((c, j) => (
                    <td key={j} className="ks-twin__num" data-zero={c === 0 ? 'true' : undefined}>
                      {n(c)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan={model.groups.length + 2}>Select a {model.group === 'pods' ? 'collection' : model.group === 'types' ? 'type' : 'collection and type'} to open it in Library.</td></tr></tfoot>
          </table>
        </div>
      )
  }
}
