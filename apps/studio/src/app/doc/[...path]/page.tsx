import { ReaderScreen } from '../../../screens/Reader.tsx'

export default async function DocPage({ params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params
  return <ReaderScreen segments={path} />
}
