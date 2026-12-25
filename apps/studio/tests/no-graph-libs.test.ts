import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const BANNED = ['sigma', 'graphology', 'cytoscape', 'd3-force', 'vis-network', 'force-graph', '3d-force-graph', 'three']

describe('graph dependencies', () => {
  it('ships no graph or 3D library: layouts are hand-rolled SVG and canvas', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, Record<string, string> | undefined>
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })
    const hits = deps.filter((d) => BANNED.some((b) => d === b || d.startsWith(`${b}/`) || d.startsWith(`@${b}/`) || d.endsWith(`/${b}`)))
    expect(hits).toEqual([])
  })
})
