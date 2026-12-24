import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const SRC = join(import.meta.dirname, '../src')
const ALLOWED = new Set(['node:crypto', 'node:fs', 'node:path', 'node:util', 'node:worker_threads', 'yaml'])

it('codemod sources import nothing that can reach the network', () => {
  for (const file of readdirSync(SRC).filter((f) => f.endsWith('.ts'))) {
    const text = readFileSync(join(SRC, file), 'utf8')
    const imports = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string).filter((s) => !s.startsWith('./'))
    for (const spec of imports) expect(ALLOWED, `${file} imports ${spec}`).toContain(spec)
    expect(text, file).not.toMatch(/\bfetch\(|\brequire\(|\bimport\(/)
  }
})
