import { cpSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/cli.ts'
import { type Codemod, DEFAULT_OPTIONS, type Options } from '../src/codemod.ts'
import type { Files } from '../src/layout.ts'
import { loadVault } from '../src/vault.ts'

export const MINI = join(import.meta.dirname, '../fixtures/mini-vault')
export const MINI_GOLD = join(import.meta.dirname, '../fixtures/mini-vault.gold.json')

export function mini(): Files {
  return loadVault(MINI).files
}

export function opts(over: Partial<Options> = {}): Options {
  return { ...DEFAULT_OPTIONS, ...over }
}

export function copyMini(): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kb-codemods-'))
  cpSync(MINI, dir, { recursive: true })
  return dir
}

/** A copy of the mini vault at `<base>/vault` next to an empty `<base>/outside`. */
export function sandbox(): { base: string; vault: string; outside: string } {
  const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kb-codemods-sandbox-'))
  const vault = join(base, 'vault')
  const outside = join(base, 'outside')
  cpSync(MINI, vault, { recursive: true })
  mkdirSync(outside)
  return { base, vault, outside }
}

/** Runs the codemod twice and returns both results; the second must change nothing. */
export function twice(codemod: Codemod, files: Files, o: Options) {
  const first = codemod.run(files, o)
  const second = codemod.run(first.files, o)
  return { first, second }
}

export function changed(before: Files, after: Files): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)).sort()
}

/** Runs the CLI in-process and captures its output. */
export async function cli(...args: string[]) {
  let out = ''
  let err = ''
  const code = await main(args, { out: (t) => (out += t), err: (t) => (err += t) })
  return { code, out, err, json: () => JSON.parse(out) }
}
