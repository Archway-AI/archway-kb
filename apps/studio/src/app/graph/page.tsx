import { GraphScreen } from '../../screens/Graph.tsx'

export default async function GraphPage({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const { focus } = await searchParams
  return <GraphScreen focus={typeof focus === 'string' ? focus : undefined} />
}
