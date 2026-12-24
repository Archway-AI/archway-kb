import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createFixtureHandler } from '../fixture/server.ts'
import { createKbClient } from '../src/kb/client.ts'
import type { KbPodRow } from '../src/kb/gaps.ts'
import {
  ConnectSnippets,
  EMPTY_ATTACH_FORM,
  IndexSummaryView,
  PodCard,
  buildAttachPayload,
  connectSnippet,
  runPodAction,
} from '../src/screens/Pods.tsx'
import { copyText } from '../src/kb/clipboard.ts'
import { fetchFor, fixture } from './helpers.ts'

const fresh = (operator = true) => createKbClient('', fetchFor(createFixtureHandler(fixture, { operator })))

describe('pods list', () => {
  it('renders each mounted pod with group label, slug, kind, origin and count', async () => {
    const { pods, can_manage } = await fresh().listPods()
    expect(can_manage).toBe(true)
    const globex = pods.find((p) => p.slug === 'globex') as KbPodRow
    const out = renderToStaticMarkup(createElement(PodCard, { pod: globex, canManage: true, onDetach: async () => null }))
    expect(out).toContain('Clients · Globex')
    expect(out).toContain('<p class="ks-mono ks-dim ks-pods__slug">globex</p>')
    expect(out).toContain('external')
    expect(out).toContain('read-only')
    expect(out).toContain('/srv/pods/globex-site')
    expect(out).toContain('data-testid="detach"')

    const local = renderToStaticMarkup(createElement(PodCard, { pod: pods[0] as KbPodRow, canManage: true, onDetach: async () => null }))
    expect(local).toContain('local')
    expect(local).not.toContain('data-testid="detach"')
  })

  it('hides operator paths and controls from other principals', async () => {
    const { pods, can_manage } = await fresh(false).listPods()
    expect(can_manage).toBe(false)
    expect(pods.every((p) => p.path === null && p.subdir === null)).toBe(true)
    const out = renderToStaticMarkup(createElement(PodCard, { pod: pods.find((p) => p.external) as KbPodRow, canManage: false }))
    expect(out).not.toContain('detach')
    expect(out).not.toContain('/srv/')
  })
})

describe('attach form', () => {
  it('trims fields and leaves out empty optional ones', () => {
    expect(buildAttachPayload({ ...EMPTY_ATTACH_FORM, path: ' /srv/pods/northstar-kb ' })).toEqual({ ok: true, body: { path: '/srv/pods/northstar-kb' } })
    expect(buildAttachPayload({ ...EMPTY_ATTACH_FORM, path: '/srv/pods/northstar-kb', slug: 'northstar-cdp', group: 'Clients', kind: 'shared', read_only: true, title: ' ' })).toEqual({
      ok: true,
      body: { path: '/srv/pods/northstar-kb', slug: 'northstar-cdp', group: 'Clients', kind: 'shared', read_only: true },
    })
    expect(buildAttachPayload(EMPTY_ATTACH_FORM).ok).toBe(false)
  })

  it('surfaces the exact fail-closed message for a missing path', async () => {
    const client = fresh()
    const out = await runPodAction(() => client.attachPod({ path: '/srv/pods/nowhere' }))
    expect(out).toEqual({ ok: false, message: 'path /srv/pods/nowhere does not exist or is not a directory.' })
  })

  it('attaches a pod, returns the new list and the index summary, then detaches it', async () => {
    const client = fresh()
    const built = buildAttachPayload({ ...EMPTY_ATTACH_FORM, path: '/srv/pods/northstar-kb', slug: 'northstar-cdp', title: 'Northstar CDP', group: 'Clients' })
    if (!built.ok) throw new Error(built.message)
    const attached = await client.attachPod(built.body)
    expect(attached.slug).toBe('northstar-cdp')
    expect(attached.pods.find((p) => p.slug === 'northstar-cdp')).toMatchObject({ external: true, kind: 'shared', title: 'Northstar CDP', group: 'Clients' })
    expect(attached.index.mode).toBe('incremental')
    const again = await runPodAction(() => client.attachPod(built.body))
    expect(again).toEqual({ ok: false, message: 'pod northstar-cdp is already mounted.' })
    const detached = await client.detachPod('northstar-cdp')
    expect(detached.pods.some((p) => p.slug === 'northstar-cdp')).toBe(false)
  })
})

describe('detach refusals', () => {
  it('shows the 409 when an open proposal targets the pod', async () => {
    const out = await runPodAction(() => fresh().detachPod('globex'))
    expect(out).toEqual({ ok: false, message: '1 open proposal targets globex; decide it before detaching.' })
  })

  it('refuses a local pod with 404 and a non-operator with 403', async () => {
    expect(await runPodAction(() => fresh().detachPod('archway'))).toEqual({ ok: false, message: 'archway is not an attached external pod.' })
    const forbidden = await runPodAction(() => fresh(false).detachPod('globex'))
    expect(forbidden.ok).toBe(false)
    expect(!forbidden.ok && forbidden.message).toMatch(/^Only an operator can manage pods\./)
  })
})

describe('re-index', () => {
  it('runs incremental and full re-indexes and shows counts and elapsed time', async () => {
    const client = fresh()
    const inc = await client.triggerIndex(false)
    const full = await client.triggerIndex(true)
    expect(inc.mode).toBe('incremental')
    expect(full).toMatchObject({ mode: 'full', scanned: fixture.docs.length, indexed: fixture.docs.length })
    const out = renderToStaticMarkup(createElement(IndexSummaryView, { summary: full }))
    expect(out).toContain('data-mode="full"')
    expect(out).toContain('1,500')
    expect(out).toContain(`${full.elapsed_ms.toLocaleString()}<span class="ks-pods__unit"> ms</span>`)
  })
})

describe('connect snippets', () => {
  it('switches between Claude Code, Codex and Cursor configs', async () => {
    const data = await fresh().connectSnippets()
    expect(JSON.parse(connectSnippet(data, 'claude').text)).toEqual({ mcpServers: { 'archway-kb': { command: 'archway-kb', args: ['mcp', '--vault', '/srv/vault'] } } })
    expect(connectSnippet(data, 'codex').text).toContain('[mcp_servers.archway-kb]')
    expect(connectSnippet(data, 'cursor').where).toContain('.cursor/mcp.json')
    const out = renderToStaticMarkup(createElement(ConnectSnippets, { data }))
    expect(out).toContain('data-tab="claude"')
    expect(out).toContain('&quot;mcpServers&quot;')
    expect(out).toContain('kb_propose_update')
  })

  it('is refused to non-operators', async () => {
    const err = await fresh(false).connectSnippets().catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 403, code: 'forbidden' })
  })

  it('copies with navigator.clipboard and falls back to execCommand', async () => {
    let written = ''
    expect(await copyText('a', { navigator: { clipboard: { writeText: async (t) => void (written = t) } } })).toBe(true)
    expect(written).toBe('a')
    const area = { value: '', style: {} as Record<string, string>, setAttribute: () => {}, select: () => {}, remove: () => {} }
    const doc = { createElement: () => area, body: { appendChild: () => {} }, execCommand: (cmd: string) => cmd === 'copy' } as unknown as Document
    expect(await copyText('b', { navigator: { clipboard: { writeText: async () => Promise.reject(new Error('denied')) } }, document: doc })).toBe(true)
    expect(area.value).toBe('b')
    expect(await copyText('c', {})).toBe(false)
  })
})
