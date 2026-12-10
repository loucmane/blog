import type { Metadata } from 'next'
import Link from 'next/link'

import {
  designLabNewStoryHref,
  designLabStoryHref,
  groupDesignLabDirections,
} from '@/design-lab/navigation'
import { designLabRegistry } from '@/design-lab/registry'
import { getOwnerRuntime } from '@/server/owner/runtime'
import { requireOwnerPageSession } from '@/server/owner/session'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  robots: { follow: false, index: false, noarchive: true },
  title: 'Design lab',
}

const primaryAction =
  'inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90'
const secondaryAction =
  'inline-flex min-h-11 items-center rounded-md border border-border bg-card px-4 text-sm font-semibold text-foreground hover:bg-muted'

export default async function DesignLabPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ direction?: string | string[] }>
}) {
  await requireOwnerPageSession()
  const requested = (await searchParams).direction
  const selected =
    designLabRegistry.find(typeof requested === 'string' ? requested : null) ??
    designLabRegistry.control
  const stories = await getOwnerRuntime().workspace.listStories()
  const active = stories.filter(({ deletedAt }) => deletedAt === null)
  const deleted = stories.filter(({ deletedAt }) => deletedAt !== null)

  return (
    <div className="mx-auto max-w-6xl">
      <header className="max-w-3xl">
        <p className="text-sm font-semibold uppercase tracking-[0.18em] text-primary">Design lab</p>
        <h1 className="mt-2 text-4xl font-semibold">Try each editor layout on a real story</h1>
        <p className="mt-3 text-muted-foreground">
          Each direction is a different layout for the same story editor. Saving, previewing, and
          publishing work exactly as they do in your workspace, so a story you publish here is
          published for your readers. You can switch direction while you write without losing
          anything.
        </p>
      </header>

      <section aria-labelledby="design-lab-directions" className="mt-10">
        <h2 className="text-2xl font-semibold" id="design-lab-directions">
          Directions
        </h2>
        {groupDesignLabDirections(designLabRegistry.directions).map((group) => (
          <section aria-label={group.label} className="mt-6" key={group.label}>
            <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              {group.label}
            </h3>
            <ol className="mt-3 grid gap-4 md:grid-cols-2">
              {group.directions.map((direction) => (
                <li
                  className="flex flex-col rounded-xl border border-border bg-card p-6 shadow-sm data-[active=true]:border-primary"
                  data-active={direction.id === selected.id ? 'true' : undefined}
                  data-design-lab-direction-card={direction.id}
                  key={direction.id}
                >
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {direction.metadata.order}
                  </p>
                  <h4 className="mt-1 text-2xl font-semibold">{direction.metadata.name}</h4>
                  {direction.id === designLabRegistry.control.id || direction.id === selected.id ? (
                    <ul
                      aria-label={`About ${direction.metadata.name}`}
                      className="mt-2 flex flex-wrap gap-2"
                    >
                      {direction.id === designLabRegistry.control.id ? (
                        <li className="rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                          What you use today
                        </li>
                      ) : null}
                      {direction.id === selected.id ? (
                        <li className="rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground">
                          Your stories open here
                        </li>
                      ) : null}
                    </ul>
                  ) : null}
                  <p className="mt-3 flex-1 text-muted-foreground">{direction.metadata.thesis}</p>
                  <div className="mt-6 flex flex-wrap gap-3">
                    <Link className={primaryAction} href={designLabNewStoryHref(direction.id)}>
                      Write a new story
                      <span className="sr-only"> in {direction.metadata.name}</span>
                    </Link>
                    <Link
                      className={secondaryAction}
                      href={`/owner/design-lab?direction=${direction.id}#design-lab-stories`}
                    >
                      Open my stories here
                      <span className="sr-only"> in {direction.metadata.name}</span>
                    </Link>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        ))}
      </section>

      <section
        aria-labelledby="design-lab-stories-title"
        className="mt-12 scroll-mt-4"
        id="design-lab-stories"
      >
        <h2 className="text-2xl font-semibold" id="design-lab-stories-title">
          Your stories in {selected.metadata.name}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Open a story to edit it in this direction.
        </p>
        {active.length > 0 ? (
          <ul className="mt-4 divide-y divide-border rounded-xl border border-border bg-card">
            {active.map((story) => (
              <li className="flex flex-wrap items-center justify-between gap-3 p-4" key={story.id}>
                <div className="min-w-0">
                  <p className="font-semibold">{story.title}</p>
                  <p className="text-sm text-muted-foreground">
                    <span className="font-semibold uppercase tracking-wide">{story.status}</span>
                    {' · '}Updated {new Date(story.updatedAt).toLocaleString()}
                  </p>
                </div>
                <Link className={secondaryAction} href={designLabStoryHref(selected.id, story.id)}>
                  Open in {selected.metadata.name}
                  <span className="sr-only">: {story.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 rounded-xl border border-dashed border-border bg-card p-6 text-muted-foreground">
            No stories yet. Write a new story in any direction to begin.
          </p>
        )}
        {deleted.length > 0 ? (
          <>
            <h3 className="mt-8 text-xl font-semibold">Deleted stories</h3>
            <p className="mt-1 text-sm text-muted-foreground">These remain recoverable.</p>
            <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-card">
              {deleted.map((story) => (
                <li
                  className="flex flex-wrap items-center justify-between gap-3 p-4"
                  key={story.id}
                >
                  <span>{story.title}</span>
                  <Link
                    className={secondaryAction}
                    href={designLabStoryHref(selected.id, story.id)}
                  >
                    Review in {selected.metadata.name}
                    <span className="sr-only">: {story.title}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </div>
  )
}
