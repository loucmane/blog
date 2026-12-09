'use client'

import Link from 'next/link'
import type { MouseEvent } from 'react'

import type { DesignLabDirection, DesignLabRegistry, DesignLabView } from './types'

/*
 * The lab bar, ported from the August lab's navigation.tsx: the direction you are in, previous and
 * next, every direction by name, the direction's views, and its notes. Switching a direction is a
 * link to that direction's URL; with JavaScript it switches in place and keeps the open draft.
 */

export const designLabViewLabels: Readonly<Record<DesignLabView, string>> = {
  desk: 'Desk',
  reader: 'Reader',
  write: 'Write',
}

const control =
  'inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-3 text-sm font-semibold hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

/** A primary-button click without modifier keys, which the lab handles in place. */
function plainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

export interface DesignLabBarProps {
  readonly announcement: string
  readonly direction: DesignLabDirection
  readonly hrefFor: (direction: DesignLabDirection) => string
  readonly onDirection: (direction: DesignLabDirection) => void
  readonly onView: (view: DesignLabView) => void
  readonly registry: DesignLabRegistry
  readonly view: DesignLabView
}

export function DesignLabBar({
  announcement,
  direction,
  hrefFor,
  onDirection,
  onView,
  registry,
  view,
}: DesignLabBarProps) {
  const { next, previous } = registry.neighbours(direction.id)
  const { metadata } = direction

  return (
    <section
      aria-label="Design lab"
      className="rounded-xl border border-border bg-card p-4 shadow-sm"
      data-design-lab-bar=""
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Link
            className="inline-flex min-h-11 items-center text-sm font-semibold text-primary underline-offset-4 hover:underline"
            href="/owner/design-lab"
          >
            All directions
          </Link>
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {metadata.order} · {metadata.collection}
          </p>
          <p className="text-2xl font-semibold">{metadata.name}</p>
        </div>
        <nav aria-label="Design lab directions" className="flex flex-wrap items-center gap-2">
          <button
            aria-label={`Previous direction: ${previous.metadata.name}`}
            className={control}
            onClick={() => onDirection(previous)}
            type="button"
          >
            <span aria-hidden="true">←&nbsp;</span>Previous
          </button>
          <ul className="flex flex-wrap gap-2">
            {registry.directions.map((candidate) => (
              <li key={candidate.id}>
                <a
                  aria-current={candidate.id === direction.id ? 'page' : undefined}
                  className={`${control} aria-[current=page]:border-primary aria-[current=page]:bg-primary aria-[current=page]:text-primary-foreground`}
                  data-design-lab-direction-link={candidate.id}
                  href={hrefFor(candidate)}
                  onClick={(event) => {
                    if (!plainClick(event)) return
                    event.preventDefault()
                    onDirection(candidate)
                  }}
                >
                  {candidate.metadata.name}
                </a>
              </li>
            ))}
          </ul>
          <button
            aria-label={`Next direction: ${next.metadata.name}`}
            className={control}
            onClick={() => onDirection(next)}
            type="button"
          >
            Next<span aria-hidden="true">&nbsp;→</span>
          </button>
        </nav>
      </div>
      {direction.viewOrder.length > 1 ? (
        <div
          aria-label={`${metadata.name} views`}
          className="mt-3 flex flex-wrap gap-2"
          role="group"
        >
          {direction.viewOrder.map((candidate) => (
            <button
              aria-pressed={candidate === view}
              className={`${control} aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground`}
              key={candidate}
              onClick={() => onView(candidate)}
              type="button"
            >
              {designLabViewLabels[candidate]}
            </button>
          ))}
        </div>
      ) : null}
      <details className="mt-2">
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold">
          About {metadata.name}
        </summary>
        <p className="max-w-3xl text-muted-foreground">{metadata.thesis}</p>
        <dl className="mt-3 grid max-w-3xl gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-semibold">Signature</dt>
            <dd className="text-muted-foreground">{metadata.signature}</dd>
          </div>
          <div>
            <dt className="font-semibold">Character</dt>
            <dd className="text-muted-foreground">{metadata.character}</dd>
          </div>
          <div>
            <dt className="font-semibold">Owner fit</dt>
            <dd className="text-muted-foreground">{metadata.ownerFit}</dd>
          </div>
          <div>
            <dt className="font-semibold">Watch-out</dt>
            <dd className="text-muted-foreground">{metadata.risk}</dd>
          </div>
        </dl>
      </details>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </section>
  )
}
