import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildKbArtifacts } from '../src/artifacts.ts'

const out = resolve(import.meta.dirname, '../schema')
for (const [file, value] of Object.entries(buildKbArtifacts())) {
  writeFileSync(resolve(out, file), `${JSON.stringify(value, null, 2)}\n`)
  console.log(`wrote schema/${file}`)
}
