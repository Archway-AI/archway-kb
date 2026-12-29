import { Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui'
export interface SegmentedOption<T extends string> {
  id: T
  label: string
}

/** A small exclusive choice (view, depth, grouping): pressed buttons in one group. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  testId,
}: {
  options: readonly SegmentedOption<T>[]
  value: T
  onChange: (id: T) => void
  label: string
  testId?: string
}) {
  return (
    <Tabs value={value} onValueChange={(v) => onChange(v as T)} data-testid={testId}>
      <TabsList aria-label={label}>
        {options.map((o) => (
          <TabsTrigger key={o.id} value={o.id} data-testid={testId ? `${testId}-${o.id}` : undefined}>
            {o.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}
