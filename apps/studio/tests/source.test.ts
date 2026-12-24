import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { generateFixture } from '../fixture/generate.ts'
import { createFixtureHandler } from '../fixture/server.ts'
import { createKbClient } from '../src/kb/client.ts'
import { lintMarkdown } from '../src/kb/lint.ts'
import * as markdown from '../src/kb/markdown.ts'
import { fetchFor, withoutGapRoutes } from './helpers.ts'

const URI = 'pod://archway/law/runbooks/deploy-checklist.md'
const SOURCE = [
  '---',
  'title: Deploy Checklist',
  'tldr: How we ship a release.',
  'type: runbook',
  'lifecycle: active',
  'authority: ops-council',
  'scope: company',
  'clearance: general',
  'edges: [{kind: cites, to: "[[other-doc]]"}]',
  '---',
  '',
  '# Deploy Checklist',
  '',
  '## Context',
  '',
  '## Rules',
  '',
  'Ship on green.',
  '',
].join('\n')

const fx = generateFixture()
const doc = fx.byUri.get(URI)
if (!doc) throw new Error('fixture lacks the deploy checklist')
doc.source = SOURCE
const serve = fetchFor(createFixtureHandler(fx))
const client = createKbClient('', serve)
const knownUris = new Set(fx.byUri.keys())
const errors = (markdown: string) => lintMarkdown(markdown, { selfUri: URI, knownUris }).filter((d) => d.severity === 'error')

describe('editor source', () => {
  it('serves the exact file with its hash on GET /v1/kb/docs/{id}/raw', async () => {
    const raw = await client.readDocRaw(doc.meta.id)
    expect(raw).toEqual({
      contract: 'archway.kb.v1',
      id: doc.meta.id,
      uri: URI,
      content_sha256: createHash('sha256').update(SOURCE).digest('hex'),
      markdown: SOURCE,
    })
  })

  it('opens the source losslessly and files it through Propose Update unchanged', async () => {
    const source = await markdown.loadEditorSource(client, doc.meta.id)
    expect(source).toEqual({ origin: 'raw', markdown: SOURCE })
    expect(errors(source.markdown)).toEqual([])

    const filed = await client.createProposal({ target: doc.meta.id, proposed_markdown: source.markdown, rationale: 'round trip' })
    const stored = (await client.listProposals()).proposals.find((p) => p.id === filed.proposal_id)?.proposed_markdown
    expect(stored).toBe(SOURCE)
    expect(stored).toContain('edges: [{kind: cites, to: "[[other-doc]]"}]')
    expect(stored).toContain('## Context\n\n## Rules')
    expect(stored).not.toMatch(/^(id|pod_id|lane|path):/m)
  })

  it('falls back to sections plus outbound graph edges when the server has no /raw route', async () => {
    const legacy = createKbClient('', withoutGapRoutes(serve, /\/raw$/))
    const source = await markdown.loadEditorSource(legacy, doc.meta.id)
    expect(source.origin).toBe('composed')

    const front = parse(markdown.splitFrontmatter(source.markdown).frontmatter ?? '') as Record<string, unknown>
    for (const key of ['id', 'pod_id', 'lane', 'path']) expect(front).not.toHaveProperty(key)
    expect(Object.entries(front).filter(([, v]) => v === null || (Array.isArray(v) && v.length === 0))).toEqual([])

    const graph = await client.documentGraph(doc.meta.id)
    const outbound = graph.edges.filter((e) => e.src_uri === URI && e.kind !== 'supersedes')
    expect(outbound.length).toBeGreaterThan(0)
    expect(front.edges).toEqual(outbound.map((e) => ({ kind: e.kind, to: `[[${e.dst_uri}]]` })))
    expect(errors(source.markdown)).toEqual([])
  })
})
