import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { designLabRegistry } from '@/design-lab/registry'
import { DesignLabStudio } from '@/design-lab/studio'
import { resolveOwnerTimeZone } from '@/server/owner/config'
import { getOwnerRuntime } from '@/server/owner/runtime'
import { requireOwnerPageSession } from '@/server/owner/session'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  robots: { follow: false, index: false, noarchive: true },
  title: 'Design lab',
}

export default async function DesignLabNewStoryPage({
  params,
}: {
  readonly params: Promise<{ direction: string }>
}) {
  const { direction: directionId } = await params
  await requireOwnerPageSession()
  const direction = designLabRegistry.find(directionId)
  if (!direction) notFound()
  const runtime = getOwnerRuntime()
  const [media, settings] = await Promise.all([
    runtime.workspace.listMedia(),
    runtime.workspace.publicationSettings(),
  ])
  return (
    <div className="mx-auto max-w-[100rem]">
      <DesignLabStudio
        directionId={direction.id}
        initialMedia={media}
        initialWorkspace={null}
        timeZone={settings?.ownerTimeZone ?? resolveOwnerTimeZone()}
      />
    </div>
  )
}
