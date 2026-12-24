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

/** The six saved hygiene tabs, in display order. Each is one predicate over an index row. */
export const HYGIENE_QUEUES = [
  {
    id: 'zombie-active',
    label: 'Zombie Active',
    description: 'Active documents whose body says they are superseded or deprecated.',
    match: (r) => r.document.lifecycle === 'active' && r.supersession_phrases > 0,
    reason: (r) => `${r.supersession_phrases} supersession phrase${r.supersession_phrases === 1 ? '' : 's'}`,
  },
  {
    id: 'append-log-bloat',
    label: 'Append-Log Bloat',
    description: `Over ${BLOAT_BYTES / 1024} KB, or ${BLOAT_DATED_HEADERS} or more dated headers.`,
    match: (r) => r.size_bytes > BLOAT_BYTES || r.dated_headers >= BLOAT_DATED_HEADERS,
    reason: (r) => `${kb(r.size_bytes)} · ${r.dated_headers} dated header${r.dated_headers === 1 ? '' : 's'}`,
  },
  {
    id: 'draft-proposed',
    label: 'Draft & Proposed',
    description: 'Documents still waiting for a decision.',
    match: (r) => r.document.lifecycle === 'draft' || r.document.lifecycle === 'proposed',
    reason: (r) => r.document.lifecycle,
  },
  {
    id: 'broken-links',
    label: 'Broken Links',
    description: 'Wikilinks that do not resolve, or frontmatter `edges:` entries not written in canonical form.',
    match: (r) => r.broken_links > 0 || r.unnormalized_edges > 0,
    reason: (r) => `${r.broken_links} broken · ${r.unnormalized_edges} unnormalized edge${r.unnormalized_edges === 1 ? '' : 's'}`,
  },
  {
    id: 'missing-tldr',
    label: 'Missing tldr / answers',
    description: 'No plain-language tldr, or no answers list.',
    match: (r) => r.document.tldr.trim() === '' || r.document.answers.length === 0,
    reason: (r) =>
      [r.document.tldr.trim() === '' ? 'no tldr' : '', r.document.answers.length === 0 ? 'no answers' : '']
        .filter(Boolean)
        .join(' · '),
  },
  {
    id: 'overdue-runbooks',
    label: 'Overdue Runbooks',
    description: 'Runbooks past their valid_until date.',
    match: (r, now) =>
      r.document.type === 'runbook' && r.document.valid_until !== null && Date.parse(r.document.valid_until) < now,
    reason: (r) => `due ${r.document.valid_until?.slice(0, 10) ?? ''}`,
  },
] as const satisfies readonly HygieneQueue[]

export type HygieneQueueId = (typeof HYGIENE_QUEUES)[number]['id']

export function hygieneQueue(id: string): HygieneQueue {
  return HYGIENE_QUEUES.find((q) => q.id === id) ?? HYGIENE_QUEUES[0]
}

export function filterQueue(rows: readonly KbDocIndexRow[], queue: HygieneQueue, now: number): KbDocIndexRow[] {
  return rows.filter((r) => queue.match(r, now))
}
