import { describe, expect, it } from 'vitest'
import { matchDoc, parseQuery, rankDocs, removeToken } from '../src/kb/search-rank.ts'
import { fixture } from './helpers.ts'

const rows = fixture.docs.map((d) => d.index)

describe('palette query parsing', () => {
  it('splits filters from free text', () => {
    const q = parseQuery('pod:acme type:policy lane:law refund window')
    expect(q).toMatchObject({ text: 'refund window', pods: ['acme'], types: ['policy'], lane: 'law' })
    expect(q.pills.map((p) => p.kind)).toEqual(['pod', 'type', 'lane'])
  })

  it('leaves an invalid lane in the text', () => {
    const q = parseQuery('lane:maybe deploy')
    expect(q.lane).toBeNull()
    expect(q.text).toBe('lane:maybe deploy')
  })

  it('removes one pill token', () => {
    expect(removeToken('pod:acme deploy', 'pod:acme').trim()).toBe('deploy')
  })
})

describe('palette ranking', () => {
  const deploy = rows.find((r) => r.document.title === 'Deploy Checklist')
  if (!deploy) throw new Error('fixture lost its showcase doc')

  it('ranks exact > prefix > alias > substring', () => {
    expect(matchDoc(deploy, 'deploy checklist')?.tier).toBe('exact')
    expect(matchDoc(deploy, 'deploy che')?.tier).toBe('prefix')
    expect(matchDoc(deploy, 'ship checklist')?.tier).toBe('alias')
    expect(matchDoc(deploy, 'ploy check')?.tier).toBe('substring')
    expect(matchDoc(deploy, 'zzzz')).toBeNull()
  })

  it('finds a document by alias', () => {
    const top = rankDocs(rows, parseQuery('ship checklist'))[0]
    expect(top?.row.uri).toBe(deploy.uri)
    expect(top?.tier).toBe('alias')
  })

  it('puts the exact title first and respects the limit', () => {
    const out = rankDocs(rows, parseQuery('deploy checklist'), { limit: 3 })
    expect(out[0]?.row.uri).toBe(deploy.uri)
    expect(out.length).toBeLessThanOrEqual(3)
  })

  it('applies pod and lane filters', () => {
    const out = rankDocs(rows, parseQuery('lane:evidence release'), { limit: 50 })
    expect(out.length).toBeGreaterThan(0)
    expect(out.every((r) => r.row.document.lane === 'evidence')).toBe(true)
    const pod = deploy.uri.split('/')[2] ?? ''
    expect(rankDocs(rows, parseQuery('release'), { podScope: pod, limit: 50 }).every((r) => r.row.uri.startsWith(`pod://${pod}/`))).toBe(true)
  })
})
