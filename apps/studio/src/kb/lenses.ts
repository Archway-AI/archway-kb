import type { z } from 'zod'
import type { PrincipalLens } from '@archwayai/kb-contract'

export type Lens = z.infer<typeof PrincipalLens>

export interface LensPreset {
  id: string
  label: string
  description: string
  lens: Lens
}

/**
 * The five principals Studio can simulate. The server clamps every lens to the caller's own view,
 * so a preset can only narrow what the operator already sees. Client-facing presets use neutral
 * labels: this repository is clean-room and carries no client names.
 */
export const LENS_PRESETS = [
  {
    id: 'operator-federated',
    label: 'Operator Federated',
    description: 'Every pod, restricted clearance',
    lens: {
      principal: 'operator',
      scopes: ['company', 'team:archway', 'team:forge', 'team:client-alpha', 'team:client-beta', 'personal:operator'],
      clearance: 'restricted',
    },
  },
  {
    id: 'archway-internal',
    label: 'Archway Internal',
    description: 'Company and team pods, confidential',
    lens: { principal: 'archway-staff', scopes: ['company', 'team:archway'], clearance: 'confidential' },
  },
  {
    id: 'client-bot',
    label: 'Client Bot',
    description: 'One client pod, general clearance',
    lens: { principal: 'client-alpha-bot', scopes: ['team:client-alpha'], clearance: 'general' },
  },
  {
    id: 'field-laptop',
    label: 'Field Laptop',
    description: 'One client pod, general clearance',
    lens: { principal: 'client-beta-laptop', scopes: ['team:client-beta'], clearance: 'general' },
  },
  {
    id: 'forge-eng',
    label: 'Forge Eng',
    description: 'Company and Forge team, confidential',
    lens: { principal: 'forge-eng', scopes: ['company', 'team:forge'], clearance: 'confidential' },
  },
] as const satisfies readonly LensPreset[]

export type LensPresetId = (typeof LENS_PRESETS)[number]['id']

export const DEFAULT_LENS_ID: LensPresetId = 'operator-federated'

export function lensPreset(id: string): LensPreset {
  return LENS_PRESETS.find((p) => p.id === id) ?? LENS_PRESETS[0]
}
