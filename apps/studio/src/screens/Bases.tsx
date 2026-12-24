'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { DsDataTable, type DsDataTableColumn } from '@archwayai/docs-ui/data-table'
import { LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { useAsync, useDocIndex, useKb, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { HYGIENE_QUEUES, filterQueue, type HygieneQueue } from '../kb/hygiene.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import './bases.css'

interface Selection {
  queue: HygieneQueue
  rows: KbDocIndexRow[]
  /** Time spent running the queue predicate over every row, in milliseconds. */
  filterMs: number
}

function select(index: DocIndex, queue: HygieneQueue, now: number): Selection {
  const start = performance.now()
  const rows = filterQueue(index.rows, queue, now)
  return { queue, rows, filterMs: performance.now() - start }
}

export function BasesScreen() {
  const index = useDocIndex()
  if (index.status === 'loading') return <Loading label="Loading the document index…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  return <Bases index={index.data} />
}

function Bases({ index }: { index: DocIndex }) {
  const { client, href } = useKb()
  const router = useRouter()
  const bases = useAsync(() => client.listBases(), 'bases')
  const [now] = useState(Date.now)
  const [selection, setSelection] = useState<Selection>(() => select(index, HYGIENE_QUEUES[0], now))
  const counts = useMemo(() => new Map(HYGIENE_QUEUES.map((q) => [q.id, filterQueue(index.rows, q, now).length])), [index, now])

  const docHref = (uri: string) => href(`/doc/${uriSegments(uri).join('/')}`)
  const podOptions = bases.status === 'ready' ? bases.data.bases.map((b) => ({ value: b.slug, label: podLabel(b) })) : undefined

  const columns: DsDataTableColumn<KbDocIndexRow>[] = [
    { id: 'title', header: 'Document', rowHeader: true, accessor: (r) => r.document.title, cell: (r) => <Link href={docHref(r.uri)}>{r.document.title}</Link> },
    { id: 'reason', header: 'Why it is here', accessor: (r) => selection.queue.reason(r), sortable: false },
    { id: 'pod', header: 'Pod', accessor: (r) => podOf(r.uri), facet: { label: 'Pod', ...(podOptions ? { options: podOptions } : {}) } },
    { id: 'lifecycle', header: 'Lifecycle', accessor: (r) => r.document.lifecycle, cell: (r) => <LifecycleChip lifecycle={r.document.lifecycle} />, facet: { label: 'Lifecycle' } },
    { id: 'type', header: 'Type', accessor: (r) => r.document.type, facet: { label: 'Type' } },
    { id: 'size', header: 'Size', unit: 'KB', numeric: true, accessor: (r) => Math.round(r.size_bytes / 102.4) / 10 },
    { id: 'dated', header: 'Dated headers', numeric: true, accessor: (r) => r.dated_headers },
    { id: 'updated', header: 'Updated', accessor: (r) => r.updated_at.slice(0, 10) },
  ]

  return (
    <div className="ks-page ks-bases">
      <h1 className="ks-page__title">Governance Bases</h1>
      <p className="ks-page__dek">Saved hygiene queues over every document you can see. Each tab is one rule; fix the rows and the queue empties.</p>

      <div className="ks-bases__tabs" role="tablist" aria-label="Hygiene queues">
        {HYGIENE_QUEUES.map((q) => (
          <button
            key={q.id}
            type="button"
            role="tab"
            className="ks-bases__tab"
            aria-selected={selection.queue.id === q.id}
            data-testid={`queue-${q.id}`}
            onClick={() => setSelection(select(index, q, now))}
          >
            <span>{q.label}</span>
            <span className="ks-bases__tab-count" data-metric>
              {(counts.get(q.id) ?? 0).toLocaleString()}
            </span>
          </button>
        ))}
      </div>

      <p className="ks-bases__meta" data-testid="queue-meta" data-queue={selection.queue.id} data-rows={selection.rows.length} data-filter-ms={selection.filterMs.toFixed(3)}>
        <strong>{selection.queue.label}</strong> <span className="ks-muted">{selection.queue.description}</span>{' '}
        <span className="ks-dim">
          {selection.rows.length.toLocaleString()} of {index.rows.length.toLocaleString()} rows · filtered in {selection.filterMs.toFixed(1)} ms
        </span>
      </p>

      <DsDataTable<KbDocIndexRow>
        key={podOptions ? 'pods' : 'nopods'}
        caption={`${selection.queue.label} queue`}
        data={selection.rows}
        columns={columns}
        getRowId={(r) => r.uri}
        getRowName={(r) => r.document.title}
        search={{ label: 'Search this queue', placeholder: 'Filter by title, pod, type…' }}
        pageSize={25}
        rowActions={(r) => [
          { id: 'open', label: 'Open', onSelect: () => router.push(docHref(r.uri)) },
          { id: 'edit', label: 'Edit', onSelect: () => router.push(href(`/edit/${uriSegments(r.uri).join('/')}`)) },
        ]}
        empty={{ title: 'Queue is clear', description: 'No document matches this rule.' }}
      />
    </div>
  )
}
