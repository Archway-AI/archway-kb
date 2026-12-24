export type ActorKind = 'agent' | 'person' | 'unknown'

export interface Actor {
  kind: ActorKind
  /** Short display name: "Codex", "Support bot", "dana". */
  name: string
  /** One or two letters for the monochrome avatar. */
  initials: string
  raw: string
}

const AGENT_FAMILIES = ['claude', 'codex', 'cursor', 'hermes', 'eve'] as const
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)
const initialsOf = (name: string) => {
  const words = name.split(/[\s._-]+/).filter(Boolean)
  return ((words[0]?.[0] ?? '?') + (words[1]?.[0] ?? '')).toUpperCase()
}

/**
 * Who filed a proposal, from its free-text `proposed_by`. Agents: an `agent:` prefix, a `-bot` or
 * `-agent` suffix, or a known agent family prefix (claude, codex, cursor, hermes, eve). People: an
 * email address or a name with a space. Anything else, such as a bare role, is unknown.
 */
export function classifyActor(proposedBy: string): Actor {
  const raw = proposedBy.trim()
  const prefixed = /^agent:/i.test(raw)
  const id = raw.replace(/^agent:/i, '')
  const email = EMAIL_RE.test(id)
  const handle = (email ? id.split('@')[0]! : id).toLowerCase()
  const family = AGENT_FAMILIES.find((f) => handle.startsWith(f))
  const spaced = /\s/.test(id)
  const agentish = prefixed || (!spaced && (/-(bot|agent)$/.test(handle) || family !== undefined))
  if (agentish) {
    const name = family && !prefixed ? cap(family) : cap(handle.replace(/[-_]+/g, ' '))
    return { kind: 'agent', name, initials: initialsOf(name), raw }
  }
  if (email) return { kind: 'person', name: handle, initials: initialsOf(handle), raw }
  if (spaced) return { kind: 'person', name: id, initials: initialsOf(id), raw }
  return { kind: 'unknown', name: id || 'unknown', initials: initialsOf(id || '?'), raw }
}
