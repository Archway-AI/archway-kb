'use client'

import type { KeyboardEvent } from 'react'
import { EDGE_STYLE } from '../kb/graph.ts'
import { CAPTION_PX, LABEL_PX, type GhostReason, type GraphViewModel, type ViewNode } from '../kb/graph-views.ts'
import { useStudioAnchor } from '../kb/navigation.tsx'

export const GHOST_LABEL: Record<GhostReason, string> = {
  unresolved: 'Unresolved',
  dangling: 'Missing',
  hidden: 'Hidden by your lens',
  not_loaded: 'Not loaded (quarantined)',
}

export interface GraphSvgProps {
  model: GraphViewModel
  /** Where a node links: usually the graph refocused on it. Null leaves it unlinked. */
  hrefFor: (node: ViewNode) => string | null
  /** Pod slug -> CSS custom property holding its color. */
  podColors?: ReadonlyMap<string, string>
  podOf?: (uri: string) => string
  /** True for nodes outside the active highlight set. */
  dimmed?: (node: ViewNode) => boolean
  onExpand?: (sector: string) => void
  /** The focus node toggles the inspector instead of linking to itself. */
  onFocusNode?: () => void
}

const activate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  fn()
}

/**
 * One question-shaped graph as SVG. Documents are real links (`<a>` through the Studio anchor, so
 * an embedding host routes them), overflow markers are buttons, and ghosts are labelled images.
 */
export function GraphSvg({ model, hrefFor, podColors, podOf, dimmed = () => false, onExpand, onFocusNode }: GraphSvgProps) {
  const anchor = useStudioAnchor()
  const dim = new Map(model.nodes.map((n) => [n.key, dimmed(n)]))
  const fill = (n: ViewNode) => {
    if (n.kind === 'focus') return 'var(--ds-foreground)'
    const pod = n.uri && podOf ? podOf(n.uri) : ''
    const v = podColors?.get(pod)
    return v ? `var(${v})` : 'var(--ds-muted)'
  }

  const body = (n: ViewNode) => (
    <>
      {n.kind === 'ghost' ? (
        <circle className="ks-gsvg__ghost" cx={n.x} cy={n.y} r={n.r} />
      ) : n.kind === 'more' ? (
        <circle className="ks-gsvg__more" cx={n.x} cy={n.y} r={n.r} />
      ) : (
        <circle className="ks-gsvg__dot" cx={n.x} cy={n.y} r={n.r} style={{ fill: fill(n) }} />
      )}
      <text className={`ks-gsvg__label ks-gsvg__label--${n.kind}`} x={n.lx} y={n.ly} textAnchor={n.anchor} fontSize={n.kind === 'focus' ? LABEL_PX + 1 : LABEL_PX} data-graph-label="">
        {n.label}
      </text>
    </>
  )

  const node = (n: ViewNode) => {
    const common = { className: 'ks-gsvg__node', 'data-kind': n.kind, 'data-dim': dim.get(n.key) ? 'true' : undefined, 'data-testid': 'graph-node' } as const
    if (n.kind === 'more' && n.expand && onExpand) {
      const sector = n.expand
      return (
        <g key={n.key} {...common} role="button" tabIndex={0} aria-label={`Show ${n.title}`} onClick={() => onExpand(sector)} onKeyDown={activate(() => onExpand(sector))}>
          {body(n)}
        </g>
      )
    }
    if (n.kind === 'focus' && onFocusNode) {
      return (
        <g key={n.key} {...common} role="button" tabIndex={0} aria-label={`${n.title}: show details`} onClick={onFocusNode} onKeyDown={activate(onFocusNode)}>
          {body(n)}
        </g>
      )
    }
    const href = n.kind === 'ghost' ? null : hrefFor(n)
    if (href) {
      const a = anchor(href)
      return (
        <a key={n.key} {...common} href={a.href} onClick={a.onClick} role="link" tabIndex={0} aria-label={n.title}>
          {body(n)}
        </a>
      )
    }
    return (
      <g key={n.key} {...common} role="img" aria-label={n.kind === 'ghost' ? `${n.title} (${GHOST_LABEL[n.reason ?? 'unresolved'].toLowerCase()})` : n.title}>
        <title>{n.title}</title>
        {body(n)}
      </g>
    )
  }

  return (
    <svg className="ks-gsvg" viewBox={`0 0 ${model.svgViewBox.w} ${model.svgViewBox.h}`} width="100%" role="group" aria-label={model.question} data-testid="graph-svg" data-mode={model.mode}>
      <defs>
        <marker id="ks-gsvg-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L8,4 L0,8 z" className="ks-gsvg__arrow" />
        </marker>
      </defs>
      <g className="ks-gsvg__edges" aria-hidden="true">
        {model.edges.map((e) => {
          const style = e.kind === 'aggregate' ? null : EDGE_STYLE[e.kind]
          return (
            <path
              key={e.key}
              className={`ks-gsvg__edge${e.ghost ? ' ks-gsvg__edge--ghost' : ''}`}
              d={e.d}
              data-kind={e.kind}
              data-dim={dim.get(e.from) || dim.get(e.to) ? 'true' : undefined}
              strokeWidth={e.width ?? style?.width ?? 1}
              strokeDasharray={e.ghost ? '4 3' : style?.dash.length ? style.dash.join(' ') : undefined}
              markerEnd={e.kind === 'aggregate' ? undefined : 'url(#ks-gsvg-arrow)'}
            />
          )
        })}
      </g>
      <g className="ks-gsvg__captions" aria-hidden="true">
        {model.captions.map((c) => (
          <text key={c.key} className="ks-gsvg__caption" x={c.x} y={c.y} textAnchor={c.anchor} fontSize={CAPTION_PX} data-graph-caption="">
            {c.text}
          </text>
        ))}
      </g>
      <g className="ks-gsvg__nodes">{model.nodes.map(node)}</g>
    </svg>
  )
}
