import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { generateVault, writeVault } from '../fixtures/synthetic-vault.ts'

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    files: { type: 'string', default: '1500' },
    bytes: { type: 'string', default: String(24 * 1024 * 1024) },
    seed: { type: 'string', default: '42' },
    gold: { type: 'string' },
  },
})
if (!values.out) throw new Error('usage: node scripts/generate-vault.ts --out <empty dir> [--files 1500] [--bytes 25165824] [--seed 42] [--gold <file>]')
if (existsSync(values.out) && readdirSync(values.out).length > 0) throw new Error(`${values.out} is not empty`)
const vault = generateVault({ files: Number(values.files), bytes: Number(values.bytes), seed: Number(values.seed) })
writeVault(values.out, vault)
if (values.gold) writeFileSync(values.gold, `${JSON.stringify({ entries: vault.gold }, null, 2)}\n`)
const bytes = [...vault.files.values()].reduce((s, t) => s + Buffer.byteLength(t), 0)
process.stdout.write(`${JSON.stringify({ out: values.out, markdownFiles: vault.files.size, bytes, gold: vault.gold.length })}\n`)
