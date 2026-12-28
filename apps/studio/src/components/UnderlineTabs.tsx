import { Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui'
export interface UnderlineTab<T extends string> {
  id: T
  label: string
  /** Shown after the label in tabular figures. Null shows a dash: the count is not known yet. */
  count?: number | `${number}+` | null
  title?: string | undefined
  testId?: string
}

/** Console-style underline tabs with inline counts. Arrow keys move between tabs. */
export function UnderlineTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  idPrefix,
}: {
  tabs: readonly UnderlineTab<T>[]
  value: T
  onChange: (id: T) => void
  label: string
  idPrefix?: string
}) {
  return (
    <Tabs value={value} onValueChange={(v) => onChange(v as T)}>
      <TabsList variant="page" aria-label={label}>
        {tabs.map((t) => (
          <TabsTrigger title={t.title} aria-description={t.title} key={t.id} value={t.id} id={idPrefix ? `${idPrefix}-${t.id}` : undefined} count={t.count === null ? '…' : t.count} data-testid={t.testId}>
            {t.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}
