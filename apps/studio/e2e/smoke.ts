// Live scenario suite for Archway Knowledge Studio in headless Chromium. Run against `pnpm start:demo`:
//   STUDIO_URL=http://127.0.0.1:4110 RECEIPTS_DIR=../../receipts pnpm e2e
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium, type Page } from 'playwright-core'

const BASE = process.env.STUDIO_URL ?? 'http://127.0.0.1:4110'
const OUT = resolve(process.env.RECEIPTS_DIR ?? '../../receipts')
const CHROMIUM = process.env.CHROMIUM_PATH ?? '/usr/bin/chromium'
const V1 = '/doc/archway/law/policies/release-policy-v1.md'
const V2 = '/doc/archway/law/policies/release-policy-v2.md'
const V2_URI = 'pod://archway/law/policies/release-policy-v2.md'
const RENAMED_URI = 'pod://archway/law/policies/release-policy.md'
const EXPECTED_RENAME_SOURCES = [
  'pod://archway/law/policies/release-policy-v1.md',
  'pod://archway/law/runbooks/deploy-checklist.md',
  'pod://archway/evidence/reports/release-retro-2026-q4.md',
  'pod://archway/law/decisions/adr-release-freeze.md',
  'pod://archway/law/policies/release-exceptions.md',
]
const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'mobile-390', width: 390, height: 844 },
] as const
const SCREENS = [
  { name: 'reader-home', path: '/', ready: '.ks-home' },
  { name: 'reader-doc', path: V1, ready: '[data-testid="supersession-banner"]' },
  { name: 'debugger', path: '/debug', ready: '[data-testid="hit-row"]' },
  { name: 'bases', path: '/bases', ready: '[data-testid="queue-meta"]' },
  { name: 'graph', path: '/graph', ready: '[data-testid="graph-canvas"]' },
  { name: 'proposals', path: '/proposals', ready: '[data-testid="proposal-detail"]' },
  { name: 'pods', path: '/pods', ready: '[data-testid="pod"]' },
  { name: 'editor', path: '/edit/archway/law/policies/release-policy-v2.md', ready: '[data-testid="editor"] .cm-content' },
] as const

interface Check {
  name: string
  pass: boolean
  detail: string
}

const checks: Check[] = []
const consoleErrors: string[] = []
const check = (name: string, pass: boolean, detail: string) => {
  checks.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
}

function watch(page: Page) {
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`${page.url()} :: ${m.text()}`)
  })
  page.on('pageerror', (e) => consoleErrors.push(`${page.url()} :: pageerror ${e.message}`))
}

async function overflow(page: Page) {
  return page.evaluate(() => Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)))
}

async function renders(page: Page) {
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    for (const s of SCREENS) {
      await page.goto(`${BASE}${s.path}`, { waitUntil: 'networkidle' })
      await page.locator(s.ready).first().waitFor({ state: 'visible', timeout: 20_000 })
      await page.waitForTimeout(250)
      const px = await overflow(page)
      check(`render ${s.name} @ ${vp.name}`, px <= 1, `horizontal overflow ${px}px`)
      await page.screenshot({ path: join(OUT, `${s.name}-${vp.name}.png`), fullPage: false })
    }
  }
}

async function warmStone(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}${V2}`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="meta-chips"]').waitFor()
  const t = await page.evaluate(async () => {
    await document.fonts.ready
    const body = getComputedStyle(document.body)
    const scoped = document.querySelector('[data-ds-root]')
    const scope = scoped ? getComputedStyle(scoped) : null
    const title = document.querySelector('.ks-page__title')
    return {
      surface: document.documentElement.getAttribute('data-ds-surface'),
      bodyBg: body.backgroundColor,
      bodyInk: body.color,
      scopedBackground: scope?.getPropertyValue('--ds-background').trim(),
      scopedForeground: scope?.getPropertyValue('--ds-foreground').trim(),
      accent: scope?.getPropertyValue('--ds-accent').trim(),
      titleFont: title ? getComputedStyle(title).fontFamily : '',
      instrumentSans: document.fonts.check('600 16px "Instrument Sans"'),
    }
  })
  check('warm stone: app surface', t.surface === 'app', `data-ds-surface=${t.surface}`)
  check('warm stone: page ground', t.bodyBg === 'rgb(250, 250, 249)' && t.bodyInk === 'rgb(28, 25, 23)', `body ${t.bodyBg} / ink ${t.bodyInk}`)
  check('warm stone: docs-ui scope tokens', t.scopedBackground === '#fafaf9' && t.scopedForeground === '#1c1917' && t.accent === '#0f766e', `--ds-background ${t.scopedBackground}, --ds-foreground ${t.scopedForeground}, --ds-accent ${t.accent}`)
  check('typography: Instrument Sans titles', /Instrument Sans/.test(t.titleFont) && !/Instrument Serif|Inter\b/.test(t.titleFont) && t.instrumentSans, `title font ${t.titleFont}; loaded=${t.instrumentSans}`)
}

async function reader(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}${V1}`, { waitUntil: 'networkidle' })
  const banner = page.locator('[data-testid="supersession-banner"]')
  await banner.waitFor()
  check('reader: supersession banner', await banner.isVisible(), (await banner.innerText()).replace(/\s+/g, ' ').slice(0, 120))
  const chips = await page.locator('[data-testid="meta-chips"]').innerText()
  check('reader: typed frontmatter chips', ['pod', 'lifecycle', 'authority', 'clearance', 'valid until'].every((k) => chips.includes(k)), chips.replace(/\s+/g, ' '))
  await page.locator('[data-testid="supersession-jump"]').click()
  await page.waitForURL(`**${V2}`)
  check('reader: one-click jump to superseded_by', page.url().endsWith(V2), page.url())
  const backlinks = page.locator('.ks-rail [data-testid="backlink"]')
  await backlinks.first().waitFor()
  const kinds = await backlinks.evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))
  check('reader: typed backlinks', kinds.length >= 5 && ['governs', 'evidence', 'cites', 'related'].every((k) => kinds.includes(k)), `${kinds.length} backlinks: ${[...new Set(kinds)].join(', ')}`)
  const outbound = await page.locator('.ks-rail [data-testid="outbound-edge"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))
  check('reader: outbound edges', outbound.includes('supersedes'), `outbound kinds: ${[...new Set(outbound)].join(', ')}`)
  await page.locator('.ks-rail [data-testid="backlink"][data-kind="governs"]').first().click()
  await page.waitForURL('**/deploy-checklist.md')
  check('reader: backlink is clickable', page.url().endsWith('/deploy-checklist.md'), page.url())
}

async function debuggerScenario(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}/debug`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="hit-row"]').first().waitFor()
  const stageCells = await page.locator('[data-testid="hit-row"]').first().evaluate((row) =>
    ['bm25', 'dense', 'rrf'].map((s) => row.querySelector(`[data-testid="stage-${s}"]`)?.textContent ?? '')
  )
  check('debugger: BM25 / Dense / RRF breakdown', stageCells.every((c) => /#\d+/.test(c)), stageCells.join(' | '))
  const basePods = await page.locator('[data-testid="hit-row"]').evaluateAll((rows) => [...new Set(rows.map((r) => r.getAttribute('data-pod')))])
  check('debugger: federated lens spans pods', basePods.length >= 3, basePods.join(', '))
  check('debugger: winning section highlighted', (await page.locator('[data-testid="winning-section"] mark').count()) > 0, 'query terms marked in the winning snippet')

  for (const [lens, pod, label] of [
    ['client-bot', 'client-alpha', 'Client Bot'],
    ['field-laptop', 'client-beta', 'Field Laptop'],
  ] as const) {
    await page.locator(`[data-testid="lens-${lens}"]`).click()
    await page.locator('[data-testid="served-lens"]', { hasText: label }).waitFor()
    await page.locator('[data-testid="hit-row"]').first().waitFor()
    const pods = await page.locator('[data-testid="hit-row"]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-pod')))
    const crossPod = pods.filter((p) => p !== pod).length
    const scope = Number(await page.locator('[data-testid="filtered-scope"]').getAttribute('data-count'))
    const removed = await page.locator('[data-testid="removed-hit"]').count()
    check(`debugger: ${label} lens removes restricted pods`, pods.length > 0 && crossPod === 0 && scope > 0 && removed > 0, `${pods.length} hits, ${crossPod} cross-pod, scope_denied=${scope}, hidden vs federated=${removed}`)
  }

  await page.locator('[data-testid="tab-context"]').click()
  const tokens = page.locator('[data-testid="context-tokens"]')
  await tokens.waitFor()
  const text = (await tokens.innerText()).replace(/\s+/g, ' ')
  check('debugger: hydrate context pack with token count', /\d[\d,]* \/ 4,000 tokens/.test(text), text)
}

async function bases(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}/bases`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="queue-meta"]').waitFor()
  const ids = ['zombie-active', 'append-log-bloat', 'draft-proposed', 'broken-links', 'missing-tldr', 'overdue-runbooks']
  const results: Array<{ id: string; rows: number; filterMs: number; clickToDomMs: number; clickToPaintMs: number }> = []
  for (let pass = 0; pass < 2; pass++) {
    for (const id of [...ids.slice(1), ids[0] as string]) {
      const r = await page.evaluate(async (queueId) => {
        const btn = document.querySelector<HTMLButtonElement>(`[data-testid="queue-${queueId}"]`)
        if (!btn) throw new Error(`no tab ${queueId}`)
        const t0 = performance.now()
        btn.click()
        const dom = () => document.querySelector('[data-testid="queue-meta"]')?.getAttribute('data-queue') === queueId
        while (!dom()) await new Promise((res) => setTimeout(res, 0))
        const t1 = performance.now()
        await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)))
        const t2 = performance.now()
        const meta = document.querySelector('[data-testid="queue-meta"]')
        return { id: queueId, rows: Number(meta?.getAttribute('data-rows')), filterMs: Number(meta?.getAttribute('data-filter-ms')), clickToDomMs: t1 - t0, clickToPaintMs: t2 - t0 }
      }, id)
      if (pass === 1) results.push(r)
    }
  }
  const total = await page.evaluate(() => document.querySelectorAll('[role="tab"][data-testid^="queue-"]').length)
  for (const r of results) {
    check(`bases: ${r.id}`, r.rows > 0 && r.filterMs < 50 && r.clickToDomMs < 50, `${r.rows} rows · filter ${r.filterMs.toFixed(2)} ms · click→DOM ${r.clickToDomMs.toFixed(1)} ms · click→paint ${r.clickToPaintMs.toFixed(1)} ms`)
  }
  check('bases: six saved tabs', total === 6, `${total} queue tabs`)
  writeFileSync(join(OUT, 'bases-perf.json'), `${JSON.stringify(results, null, 2)}\n`)
}

async function editor(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}/edit/archway/law/policies/release-policy-v2.md`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="editor"] .cm-content').waitFor()
  await page.waitForTimeout(400)
  const status = await page.locator('[data-testid="frontmatter-status"]').innerText()
  check('editor: live frontmatter schema validation', /valid/i.test(status) && !/invalid/i.test(status), status.replace(/\s+/g, ' '))
  const source = await page.locator('[data-testid="editor"] .cm-content').innerText()
  const composed = await page.locator('[data-testid="editor-source-composed"]').count()
  const derived = source.match(/^(id|pod_id|lane|path):/gm) ?? []
  check('editor: opens the lossless source file', /^edges:/m.test(source) && derived.length === 0 && composed === 0, `edges: ${/^edges:/m.test(source)}; derived keys ${derived.length}; rebuilt-from-sections banner ${composed}`)

  await page.locator('[data-testid="editor"] .cm-content').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('\n\nSee [[pod://personal-operator/evidence/notes/release-thoughts.md]].')
  await page.locator('[data-testid="lint-diagnostic"]', { hasText: /pod boundary/i }).first().waitFor({ timeout: 5000 })
  const disabled = await page.locator('[data-testid="propose-update"]').isDisabled()
  check('editor: inline lint blocks a cross-pod link', disabled, `pod-boundary diagnostic shown; propose disabled=${disabled}`)

  await page.goto(`${BASE}/edit/archway/law/policies/release-policy-v2.md`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="editor"] .cm-content').waitFor()
  const raw = await page.locator('[data-testid="editor"] .cm-content').innerText()
  await page.getByTestId('propose-rationale').fill('Clarify the release window.')
  const button = page.getByRole('button', { name: /propose update/i })
  const enabled = await button.isEnabled()
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/kb/proposals'), { timeout: 10_000 }),
    button.click({ timeout: 5000 }),
  ])
  await page.getByTestId('proposal-result').waitFor({ timeout: 5000 })
  check('editor: propose update files a source without scope:', !/^scope:/m.test(raw) && enabled && response.status() === 201, `scope: in source ${/^scope:/m.test(raw)}; button enabled=${enabled}; POST /v1/kb/proposals ${response.status()}`)

  await page.goto(`${BASE}/edit/archway/law/policies/release-policy-v2.md`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="editor"] .cm-content').waitFor()
  await page.locator('[data-testid="rename-open"]').click()
  await page.locator('[data-testid="rename-input"]').fill(RENAMED_URI)
  await page.locator('[data-testid="rename-preview"]').click()
  await page.locator('[data-testid="rename-summary"]').waitFor()
  const rows = await page.locator('[data-testid="rename-change"]').evaluateAll((els) => els.map((e) => ({ uri: e.getAttribute('data-uri') ?? '', text: e.textContent ?? '' })))
  const sources = EXPECTED_RENAME_SOURCES.filter((u) => rows.some((r) => r.uri === u))
  const exact = rows.every((r) => r.text.includes(V2_URI) && r.text.includes(RENAMED_URI))
  const strays = rows.filter((r) => !EXPECTED_RENAME_SOURCES.includes(r.uri)).length
  const edgeRows = rows.filter((r) => r.text.includes('to:')).length
  const planner = await page.locator('[data-testid="rename-source"]').getAttribute('data-source')
  check('rename: dry-run previews exact wikilinks', planner === 'engine' && sources.length === EXPECTED_RENAME_SOURCES.length && strays === 0 && edgeRows > 0 && exact, `planner ${planner}; ${rows.length} changes (${edgeRows} frontmatter edges); ${sources.length}/${EXPECTED_RENAME_SOURCES.length} expected sources, ${strays} others; before/after shown=${exact}; summary "${(await page.locator('[data-testid="rename-summary"]').innerText()).replace(/\s+/g, ' ')}"`)
  await page.screenshot({ path: join(OUT, 'rename-dry-run-desktop-1440.png') })
  await page.locator('[data-testid="rename-confirm"]').click()
  const result = await page.locator('[data-testid="rename-result"]').innerText({ timeout: 5000 })
  check('rename: confirm files a proposal', /open/i.test(result), result.replace(/\s+/g, ' '))
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    watch(page)
    for (const step of [renders, warmStone, reader, debuggerScenario, bases, editor]) {
      try {
        await step(page)
      } catch (e) {
        check(`step ${step.name}`, false, e instanceof Error ? e.message.split('\n')[0] ?? '' : String(e))
      }
    }
  } finally {
    await browser.close()
  }
  check('zero console errors', consoleErrors.length === 0, consoleErrors.length === 0 ? 'none' : consoleErrors.slice(0, 5).join(' || '))
  const failed = checks.filter((c) => !c.pass)
  writeFileSync(join(OUT, 'e2e-report.json'), `${JSON.stringify({ base: BASE, at: new Date().toISOString(), passed: failed.length === 0, checks, consoleErrors }, null, 2)}\n`)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main()
