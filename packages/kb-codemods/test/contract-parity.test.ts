import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as contract from '@archwayai/kb-contract'
import { expect, it } from 'vitest'
import * as local from '../src/contract.ts'

interface Schema {
  $defs: Record<string, { pattern?: string; enum?: string[]; properties?: Record<string, { maxLength?: number }> }>
}

const schemaPath = createRequire(import.meta.url).resolve('@archwayai/kb-contract/schema/kb-v1.schema.json')
const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Schema

it('mirrors the frozen archway.kb.v1 contract exactly', () => {
  expect(local.LIFECYCLES).toEqual(contract.LIFECYCLES)
  expect(local.CLEARANCES).toEqual(contract.CLEARANCES)
  expect(local.POD_SLUG_RE).toBe(contract.POD_SLUG_RE)
  expect(local.KB_PATH_RE).toBe(contract.KB_PATH_RE)
  expect(local.DOC_TYPE_RE).toBe(contract.DOC_TYPE_RE)
  expect(local.KB_PATH_MAX).toBe(contract.KB_PATH_MAX)
  expect(local.SCOPE_RE).toBe(contract.SCOPE_RE)
  expect(local.EDGE_KINDS).toEqual(contract.EDGE_KINDS)
})

it('mirrors kb-v1.schema.json for scope, pod slugs, tldr and edge kinds', () => {
  expect(local.SCOPE_RE).toBe(schema.$defs.Scope?.pattern)
  expect(local.POD_SLUG_RE).toBe(schema.$defs.PodSlug?.pattern)
  expect(local.EDGE_KINDS).toEqual(schema.$defs.EdgeKind?.enum)
  const tldr = Object.values(schema.$defs).flatMap((d) => (d.properties?.tldr?.maxLength === undefined ? [] : [d.properties.tldr.maxLength]))
  expect(tldr.length).toBeGreaterThan(0)
  for (const max of tldr) expect(local.TLDR_MAX).toBe(max)
})

it('accepts neutral and legacy pod slugs alike', () => {
  const slug = new RegExp(local.POD_SLUG_RE)
  for (const ok of ['globex', 'northstar-cdp', 'acme', 'archway', 'client-acme', 'personal-sam']) expect(slug.test(ok), ok).toBe(true)
  for (const bad of ['Globex', '1acme', 'acme-', 'globex--corp', 'globex_corp', '']) expect(slug.test(bad), bad).toBe(false)
})
