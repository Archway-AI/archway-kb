import { DocScreen } from '../../../screens/DocView.tsx'

export default async function DocPage({ params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params
  return <DocScreen segments={path} />
}
