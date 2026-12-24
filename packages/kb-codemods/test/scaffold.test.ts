import { describe, expect, it } from 'vitest'
import { scaffoldTldrAndAnswers } from '../src/scaffold.ts'
import { changed, mini, opts } from './helpers.ts'

describe('scaffold-tldr-and-answers', () => {
  it('drafts stubs from existing prose into the review pack and never edits the vault', () => {
    const files = mini()
    const r = scaffoldTldrAndAnswers.run(files, opts())
    expect(changed(files, r.files)).toEqual([])
    expect(r.reviewPack).toContainEqual({
      path: 'Wiki/Runbooks/Refund Runbook.md',
      type: 'runbook',
      needs_review: true,
      tldr: 'Refunds go back to the original payment method within five business days, after a finance check.',
      answers: ['When do we refund?', 'Who approves a refund?'],
      sources: { tldr: 'first_paragraph', answers: 'question_headings' },
    })
    expect(r.reviewPack).toContainEqual(
      expect.objectContaining({ path: 'Wiki/Hubs/Billing Hub.md', tldr: null, answers: [], sources: { tldr: 'present', answers: 'none_found' } }),
    )
    const paths = (r.reviewPack as { path: string }[]).map((i) => i.path)
    expect(paths).not.toContain('Wiki/Hubs/Ops Hub.md')
    expect(paths).not.toContain('Wiki/Decisions/Discount Ladder.md')
    expect(paths).not.toContain('Wiki/MeetingNotes/2026-03-04 Pricing Sync.md')
    expect(r.findings.every((f) => f.queue === 'missing_answer_card')).toBe(true)
  })
})
