'use client'

import type { ReactNode } from 'react'
import { verbArrow, type ListModel, type Ref } from '../kb/graph-views.ts'
import { StudioLink } from '../kb/navigation.tsx'
import { uriSegments } from '../kb/paths.ts'
import { GHOST_LABEL } from './GraphSvg.tsx'

const docHref = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

function DocRef({ r, dim }: { r: Ref; dim?: (uri: string) => boolean }) {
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
export function ListTwin({ model, dim, groupHref }: { model: ListModel; dim?: (uri: string) => boolean; groupHref?: (key: string) => string }): ReactNode {
  switch (model.kind) {
    case 'neighbourhood':
      if (model.groups.length === 0) return <p className="ks-dim">No typed links in or out of {model.focus.title}.</p>
      return (
        <div className="ks-twin" data-testid="list-twin" data-kind={model.kind}>
          {model.groups.map((g) => (
            <table key={`${g.side}:${g.verb}`} className="ks-twin__table">
              <caption>
                <span className="ks-mono">{verbArrow(g.verb, g.side)}</span> {g.side === 'in' ? 'into' : 'out of'} {model.focus.title} · {n(g.rows.length)}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Document</th>
                  <th scope="col">URI</th>
                </tr>
              </thead>
              <tbody>
                {g.rows.map((r) => (
                  <tr key={r.uri}>
                    <th scope="row">
                      <DocRef r={r} dim={dim} />
                    </th>
                    <td className="ks-mono ks-dim ks-twin__uri">{r.uri}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </div>
      )
    case 'impact':
      if (model.rows.length === 0) return <p className="ks-dim">Nothing depends on {model.focus.title}.</p>
      return (
        <table className="ks-twin__table" data-testid="list-twin" data-kind={model.kind}>
          <caption>What depends on {model.focus.title}</caption>
          <thead>
            <tr>
              <th scope="col">Depth</th>
              <th scope="col">Document</th>
              <th scope="col">Via</th>
            </tr>
          </thead>
          <tbody>
            {model.rows.map((r, i) => (
              <tr key={r.ref?.uri ?? `more:${i}`}>
                <td data-metric>{r.depth}</td>
                <th scope="row" style={{ paddingLeft: `${(r.depth - 1) * 1.25 + 0.5}rem` }}>
                  {r.ref ? <DocRef r={r.ref} dim={dim} /> : <span className="ks-dim">+{r.more?.toLocaleString()} more not shown</span>}
                </th>
                <td className="ks-mono">{r.via}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )
    case 'lineage':
      return (
        <ol className="ks-twin__chain" data-testid="list-twin" data-kind={model.kind} aria-label="Supersession chain, oldest first">
          {model.rows.map((r) => (
            <li key={r.ref.uri} aria-current={r.focus ? 'true' : undefined}>
              <DocRef r={r.ref} dim={dim} /> <span className="ks-dim">· {r.lifecycle}</span>
              {r.validFrom ? <span className="ks-dim ks-mono"> · from {r.validFrom.slice(0, 10)}</span> : null}
            </li>
          ))}
        </ol>
      )
    case 'path':
      if (model.routes.length === 0) return <p className="ks-dim">No route within five links between {model.from.title} and {model.to.title}.</p>
      return (
        <ol className="ks-twin__routes" data-testid="list-twin" data-kind={model.kind} aria-label={`Routes from ${model.from.title} to ${model.to.title}`}>
          {model.routes.map((route, i) => (
            <li key={i}>
              <span className="ks-dim">
                Route {i + 1} · {route.verbs.length} link{route.verbs.length === 1 ? '' : 's'}:
              </span>{' '}
              {route.steps.map((s, j) => (
                <span key={s.uri}>
                  {j > 0 ? <span className="ks-mono ks-twin__verb"> {route.verbs[j - 1]} </span> : null}
                  <DocRef r={s} dim={dim} />
                </span>
              ))}
            </li>
          ))}
        </ol>
      )
    case 'overview':
      return (
        <div className="ks-twin__scroll">
          <table className="ks-twin__table ks-twin__matrix" data-testid="list-twin" data-kind={model.kind}>
            <caption>Typed links between {model.group === 'pods' ? 'pods' : 'document types'}</caption>
            <thead>
              <tr>
                <th scope="col">
                  From ↓ · to →
                </th>
                <th scope="col">Docs</th>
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
                  <th scope="row">{groupHref && g.key !== '(other)' ? <StudioLink href={groupHref(g.key)}>{g.label}</StudioLink> : g.label}</th>
                  <td className="ks-twin__num">{n(g.count)}</td>
                  {(model.matrix[i] ?? []).map((c, j) => (
                    <td key={j} className="ks-twin__num" data-zero={c === 0 ? 'true' : undefined}>
                      {c === 0 ? '·' : n(c)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}
