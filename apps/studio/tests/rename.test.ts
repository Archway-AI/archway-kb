import { describe, expect, it } from 'vitest'
import { generateFixture, type FixtureDoc } from '../fixture/generate.ts'
import { createFixtureHandler } from '../fixture/server.ts'
import { createKbClient, KbHttpError } from '../src/kb/client.ts'
import * as rename from '../src/kb/rename.ts'
import { V2, fetchFor, withoutGapRoutes } from './helpers.ts'

const SRC = 'pod://archway/law/runbooks/deploy-checklist.md'
const TO = 'pod://archway/law/policies/release-policy.md'
/** Every way a Rust vault writes a link to release-policy-v2.md, with the line the rename leaves behind. */
const LINKS: Array<[string, string]> = [
  ['Bare [[release-policy-v2]] here.', 'Bare [[release-policy]] here.'],
  ['Alias [[release-policy-v2|Alias]] here.', 'Alias [[release-policy|Alias]] here.'],
  ['| row | [[release-policy-v2\\|Table]] |', '| row | [[release-policy\\|Table]] |'],
  [`Full [[${V2}]] here.`, `Full [[${TO}]] here.`],
  ['Heading [[release-policy-v2#Rules]] here.', 'Heading [[release-policy#Rules]] here.'],
  ['Lane [[policies/release-policy-v2.md]] here.', 'Lane [[policies/release-policy.md]] here.'],
]

function appendLines(doc: FixtureDoc, lines: readonly string[]) {
  const extra = lines.join('\n')
  doc.source = `${doc.source}\n${extra}\n`
  const last = doc.chunks.at(-1)
  if (last) last.body = `${last.body}\n\n${extra}`
}

const fx = generateFixture()
const src = fx.byUri.get(SRC)
const v2 = fx.byUri.get(V2)
if (!src || !v2) throw new Error('fixture lacks the showcase documents')
appendLines(src, LINKS.map(([before]) => before))
const serve = fetchFor(createFixtureHandler(fx))
const client = createKbClient('', serve)
const knownUris = new Set(fx.byUri.keys())
const ours = <T extends { uri: string; before: string; after: string }>(rows: readonly T[]) =>
  rows.filter((r) => r.uri === SRC && LINKS.some(([before]) => before === r.before)).map((r) => [r.before, r.after])

describe('rename dry run against a vault of bare-stem wikilinks', () => {
  it('POST /v1/kb/rename/preview lists every link form with exact file lines', async () => {
    const preview = await client.previewRename({ from_uri: V2, to_uri: TO })
    expect(ours(preview.changes)).toEqual(LINKS)
    const lines = src.source.split('\n')
    for (const c of preview.changes.filter((x) => x.uri === SRC)) expect(lines[c.line - 1]).toBe(c.before)
    expect(preview.affected_files).toBe(new Set(preview.changes.map((c) => c.uri)).size)
    expect(preview.total_rewrites).toBeGreaterThanOrEqual(preview.changes.length)
  })

  it('the preview route is read-only and rejects a target outside the pod', async () => {
    const before = await client.readDocRaw(src.meta.id)
    const proposalsBefore = (await client.listProposals()).proposals
    await client.previewRename({ from_uri: V2, to_uri: TO })
    expect(await client.readDocRaw(src.meta.id)).toEqual(before)
    expect((await client.listProposals()).proposals).toEqual(proposalsBefore)
    const err = await client.previewRename({ from_uri: V2, to_uri: 'pod://client-alpha/law/x.md' }).catch((e: unknown) => e)
    expect((err as KbHttpError).status).toBe(400)
  })

  it('the dialog plan uses the engine preview when the server has it', async () => {
    const plan = await rename.dryRunRename(client, { from: V2, to: TO, documentId: v2.meta.id, knownUris })
    if (!plan.ok) throw new Error(plan.error)
    expect(plan.source).toBe('engine')
    expect(ours(plan.links)).toEqual(LINKS)
  })

  it('the client-side planner alone resolves every link form (the 0-wikilinks hold)', async () => {
    const plan = await rename.planRename({ from: V2, to: TO, knownUris, graph: await client.documentGraph(v2.meta.id), read: (id) => client.readDocument(id) })
    if (!plan.ok) throw new Error(plan.error)
    expect(ours(plan.links)).toEqual(LINKS)
  })

  it('falls back to a Studio plan from contract reads that resolves the same link forms', async () => {
    const legacy = createKbClient('', withoutGapRoutes(serve, /\/rename\/preview$/))
    const plan = await rename.dryRunRename(legacy, { from: V2, to: TO, documentId: v2.meta.id, knownUris })
    if (!plan.ok) throw new Error(plan.error)
    expect(plan.source).toBe('studio')
    expect(ours(plan.links)).toEqual(LINKS)
    expect(plan.documents).toBe(new Set(plan.links.map((l) => l.uri)).size)
  })
})
