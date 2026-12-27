import type { KbDocIndexRow } from './gaps.ts'

export const BLOAT_BYTES = 15 * 1024
export const BLOAT_DATED_HEADERS = 2

export interface HygieneQueue {
  id: string
  label: string
  description: string
  match: (row: KbDocIndexRow, now: number) => boolean
  /** Why this row is in the queue, in a few words. */
  reason: (row: KbDocIndexRow) => string
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

/** Saved hygiene checks. Each is one predicate over an index row. */
export const HYGIENE_QUEUES = [
  {
    id: 'zombie-active',
    label: 'Says it is replaced, but still active',
    description: 'Active documents whose body says they are superseded or deprecated.',
    match: (r) => r.document.lifecycle === 'active' && r.supersession_phrases > 0,
    reason: (r) => `${r.supersession_phrases} replacement notice${r.supersession_phrases === 1 ? '' : 's'}`,
  },
  {
    id: 'append-log-bloat',
    label: 'Too long',
    description: `Over ${BLOAT_BYTES / 1024} KB, or ${BLOAT_DATED_HEADERS} or more dated headers.`,
    match: (r) => r.size_bytes > BLOAT_BYTES || r.dated_headers >= BLOAT_DATED_HEADERS,
    reason: (r) => `${kb(r.size_bytes)} · ${r.dated_headers} dated header${r.dated_headers === 1 ? '' : 's'}`,
  },
  {
    id: 'draft-proposed',
    label: 'Drafts and proposals',
    description: 'Documents still waiting for a decision.',
    match: (r) => r.document.lifecycle === 'draft' || r.document.lifecycle === 'proposed',
    reason: (r) => r.document.lifecycle,
  },
  {
    id: 'broken-links',
    label: 'Broken links',
    description: 'Links that do not open, or links in the document details with the wrong format.',
    match: (r) => r.broken_links > 0 || r.unnormalized_edges > 0,
    reason: (r) => [
      r.broken_links && `${r.broken_links} broken link${r.broken_links === 1 ? '' : 's'}`,
      r.unnormalized_edges && `${r.unnormalized_edges} incorrectly formatted link${r.unnormalized_edges === 1 ? '' : 's'}`,
    ].filter(Boolean).join(' · '),
  },
  {
    id: 'missing-tldr',
    label: 'No summary or questions',
    description: 'Missing a summary or the questions this document answers.',
    match: (r) => r.document.tldr.trim() === '' || r.document.answers.length === 0,
    reason: (r) =>
      [r.document.tldr.trim() === '' ? 'no summary' : '', r.document.answers.length === 0 ? 'no questions' : '']
        .filter(Boolean)
        .join(' · '),
  },
  {
    id: 'overdue-runbooks',
    label: 'Past its end date',
    description: 'Runbooks past their end date.',
    match: (r, now) =>
      r.document.type === 'runbook' && r.document.valid_until !== null && Date.parse(r.document.valid_until) < now,
    reason: (r) => `due ${r.document.valid_until?.slice(0, 10) ?? ''}`,
  },
  {
    id: 'no-summary',
    label: 'No summary',
    description: 'Documents without a summary.',
    match: (r) => !r.document.tldr.trim(),
    reason: () => 'No summary',
  },
  {
    id: 'long-drafts',
    label: 'Long drafts',
    description: `Drafts over ${BLOAT_BYTES / 1024} KB.`,
    match: (r) => r.document.lifecycle === 'draft' && r.size_bytes > BLOAT_BYTES,
    reason: (r) => kb(r.size_bytes),
  },
] as const satisfies readonly HygieneQueue[]

export type HygieneQueueId = (typeof HYGIENE_QUEUES)[number]['id']

export function hygieneQueue(id: string): HygieneQueue {
  return HYGIENE_QUEUES.find((q) => q.id === id) ?? HYGIENE_QUEUES[0]
}

export function filterQueue(rows: readonly KbDocIndexRow[], queue: HygieneQueue, now: number): KbDocIndexRow[] {
  return rows.filter((r) => queue.match(r, now))
}
