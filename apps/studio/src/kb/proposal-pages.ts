import type { z } from 'zod'
import type { KbProposal } from '@archwayai/kb-contract'
import type { KbClient } from './client.ts'

export type Proposal = z.infer<typeof KbProposal>

export interface ProposalPages {
  proposals: Proposal[]
  /** Set while the server has more pages. */
  nextCursor: string | null
  pages: number
}

/** Appends a page, keeping the first copy of each id, so a page that overlaps an earlier one is harmless. */
export function mergeProposals(a: readonly Proposal[], b: readonly Proposal[]): Proposal[] {
  const seen = new Set(a.map((p) => p.id))
  return [...a, ...b.filter((p) => !seen.has(p.id) && seen.add(p.id))]
}

/** Loads `pages` pages from the start, following next_cursor, so a refresh keeps what "Load more" showed. */
export async function loadProposalPages(client: Pick<KbClient, 'listProposals'>, pages = 1): Promise<ProposalPages> {
  let out: ProposalPages = { proposals: [], nextCursor: null, pages: 0 }
  let cursor: string | undefined
  do {
    const page = await client.listProposals(cursor ? { cursor } : {})
    out = { proposals: mergeProposals(out.proposals, page.proposals), nextCursor: page.next_cursor, pages: out.pages + 1 }
    cursor = page.next_cursor ?? undefined
  } while (cursor && out.pages < pages)
  return out
}

export async function loadNextProposalPage(client: Pick<KbClient, 'listProposals'>, prev: ProposalPages): Promise<ProposalPages> {
  if (!prev.nextCursor) return prev
  const page = await client.listProposals({ cursor: prev.nextCursor })
  return { proposals: mergeProposals(prev.proposals, page.proposals), nextCursor: page.next_cursor, pages: prev.pages + 1 }
}

export const openCount = (pages: ProposalPages | undefined): number | null => (pages ? pages.proposals.filter((p) => p.status === 'open').length : null)
