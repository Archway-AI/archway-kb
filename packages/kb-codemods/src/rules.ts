import type { Doc } from './doc.ts'
import { podLayout } from './layout.ts'

export interface FolderRule {
  lane: 'law' | 'evidence'
  category: string
  type: string
}

const law = (category: string, type: string): FolderRule => ({ lane: 'law', category, type })
const evidence = (category: string, type: string): FolderRule => ({ lane: 'evidence', category, type })

/**
 * Legacy wiki top-level folder -> archway.kb.v1 placement. Keys are the
 * folder name lowercased with everything but letters and digits removed, so
 * `Meeting Notes`, `MeetingNotes` and `meeting-notes` share one rule. A folder
 * missing from this table is never migrated; it lands in the review manifest.
 *
 * `Clients` is deliberately absent: client pages belong in their own pods,
 * never in `pod:archway`. Client pod isolation is its own migration.
 */
export const FOLDER_RULES: Readonly<Record<string, FolderRule>> = {
  decisions: law('decisions', 'adr'),
  adrs: law('decisions', 'adr'),
  adr: law('decisions', 'adr'),
  runbooks: law('runbooks', 'runbook'),
  sops: law('sops', 'sop'),
  sop: law('sops', 'sop'),
  procedures: law('sops', 'sop'),
  hubs: law('hubs', 'hub'),
  mocs: law('hubs', 'hub'),
  policies: law('policies', 'policy'),
  specs: law('specs', 'spec'),
  specifications: law('specs', 'spec'),
  guides: law('guides', 'guide'),
  playbooks: law('playbooks', 'playbook'),
  meetingnotes: evidence('meetings', 'meeting'),
  meetings: evidence('meetings', 'meeting'),
  logs: evidence('logs', 'log'),
  research: evidence('research', 'research'),
  incidents: evidence('incidents', 'incident'),
  postmortems: evidence('incidents', 'incident'),
  concepts: law('concepts', 'concept'),
  patterns: law('patterns', 'pattern'),
  people: law('people', 'person'),
  repos: law('repos', 'repo'),
  company: law('company', 'guide'),
  productideas: evidence('product-ideas', 'research'),
  generated: evidence('generated', 'log'),
}

const BY_CATEGORY = new Map(Object.values(FOLDER_RULES).map((r) => [`${r.lane}/${r.category}`, r]))

export function folderKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** `[Wiki/]<Folder>/[sub/...]<Name>.md` split into its parts, or null for root-level files. */
export function legacyParts(path: string): { folder: string; sub: string[]; name: string } | null {
  const segs = (path.startsWith('Wiki/') ? path.slice(5) : path).split('/')
  if (segs.length < 2) return null
  return { folder: segs[0] as string, sub: segs.slice(1, -1), name: (segs[segs.length - 1] as string).replace(/\.md$/, '') }
}

/** `[Wiki/]Clients/...`: client pages wait for client pod isolation, so no codemod may edit them. */
export function isClientFolder(path: string): boolean {
  const parts = legacyParts(path)
  return parts !== null && folderKey(parts.folder) === 'clients'
}

export function ruleFor(path: string): FolderRule | null {
  const p = podLayout(path)
  if (p) return BY_CATEGORY.get(`${p.lane}/${p.rest.split('/')[0]}`) ?? null
  const parts = legacyParts(path)
  return parts ? (FOLDER_RULES[folderKey(parts.folder)] ?? null) : null
}

/** Frontmatter `type`, else the type the folder implies. */
export function docType(doc: Doc): string | null {
  const t = doc.editable ? doc.str('type') : null
  return t ? t.toLowerCase() : (ruleFor(doc.path)?.type ?? null)
}
