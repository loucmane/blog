'use client'

import { clsx } from 'clsx'
import Link from 'next/link'
import { useId } from 'react'

import type { StoryEditorState } from '@/components/owner/use-story-editor'

import type { DesignLabViewProps } from '../../types'
import {
  headingOutline,
  leadImage,
  readingMinutes,
  readinessChecks,
  revisionLabel,
  scheduledRelease,
  storyStatus,
  type ReadinessCheck,
} from '../../view-helpers'
import {
  DraftStatus,
  Manuscript,
  PublicationActions,
  PublicationChecklist,
  ReaderBody,
  ReaderStatus,
  StoryFrame,
  StoryMedia,
} from '../contact/story-controls'

import styles from './halo.module.css'

function ReadinessOrbit({
  checks,
  state,
}: {
  readonly checks: readonly ReadinessCheck[]
  readonly state: StoryEditorState
}) {
  const status = storyStatus(state)
  const completed = checks.filter((check) => check.ready).length
  return (
    <div className={styles.readinessOrbit} data-story-status={status}>
      {state.deleted ? (
        <strong>Deleted</strong>
      ) : (
        <>
          <span aria-hidden="true" className={styles.orbitCount}>
            {completed} / {checks.length}
          </span>
          <span className="sr-only">
            {completed} of {checks.length} readiness checks complete.
          </span>
          <ul aria-hidden="true" className={styles.orbitDots}>
            {checks.map((check) => (
              <li data-complete={check.ready} key={check.id} />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

function StoryMap({ state }: { readonly state: StoryEditorState }) {
  const occurrences = new Map<string, number>()
  const headings = headingOutline(state.document).map((text) => {
    const occurrence = (occurrences.get(text) ?? 0) + 1
    occurrences.set(text, occurrence)
    return { key: `${occurrence}:${text}`, text }
  })
  return (
    <aside aria-label="Story map" className={styles.map}>
      <h2 className={styles.mono}>Story map</h2>
      <ol>
        <li>Title</li>
        <li>Summary</li>
        {headings.map(({ key, text }) => (
          <li key={key}>{text}</li>
        ))}
      </ol>
      <p className={styles.mono}>
        Revision <strong>{revisionLabel(state)}</strong>
      </p>
    </aside>
  )
}

export function HaloDesk({ navigation, state }: DesignLabViewProps) {
  const release = scheduledRelease(state)
  return (
    <section aria-label="Halo desk" className={styles.halo}>
      <div aria-hidden="true" className={clsx(styles.orbit, styles.orbitOne)} />
      <div aria-hidden="true" className={clsx(styles.orbit, styles.orbitTwo)} />
      <header className={styles.header}>
        <strong className={styles.brand}>North House</strong>
        <DraftStatus state={state} />
      </header>
      <div className={styles.desk}>
        <div>
          <h2 className={styles.display}>
            One edition.
            <br />
            <em>A clear orbit.</em>
          </h2>
          {release ? (
            <p className={styles.release}>
              Scheduled for {release.day} at {release.time} ({release.place}).
            </p>
          ) : null}
          <Link className={styles.pill} href={navigation.newStoryHref}>
            Start a story
          </Link>
        </div>
        <article className={styles.storyCard}>
          <ReadinessOrbit checks={readinessChecks(state)} state={state} />
          <StoryFrame
            className={styles.deskImage}
            image={leadImage(state.document)}
            sizes="(min-width: 64rem) 55vw, 100vw"
          />
          <div className={styles.cardCopy}>
            <p className={styles.mono}>{storyStatus(state)}</p>
            <h3>{state.title.trim() || 'Untitled story'}</h3>
            <button
              className={styles.pill}
              onClick={() => navigation.showView('write')}
              type="button"
            >
              Continue writing
            </button>
          </div>
        </article>
      </div>
    </section>
  )
}

export function HaloWrite({ actions, navigation, state }: DesignLabViewProps) {
  const publicationId = useId()
  const mediaId = useId()
  const checks = readinessChecks(state)
  const ready = checks.every((check) => check.ready)
  const status = storyStatus(state)

  return (
    <section aria-label="Halo editor" className={styles.halo}>
      <header className={styles.editorHeader}>
        <button className={styles.pill} onClick={() => navigation.showView('desk')} type="button">
          Desk
        </button>
        <div className={styles.headerStory}>
          <strong>{state.title.trim() || 'Untitled story'}</strong>
          <DraftStatus state={state} />
        </div>
        <a className={styles.primary} href={`#${publicationId}`}>
          Publication check
        </a>
      </header>
      <div className={styles.editorGrid}>
        <StoryMap state={state} />
        <article aria-label="Story" className={styles.paper}>
          <p className={styles.mono}>
            {status} · Revision {revisionLabel(state)}
          </p>
          <Manuscript
            actions={actions}
            image={leadImage(state.document)}
            mediaId={mediaId}
            state={state}
          />
        </article>
        <div className={styles.side}>
          <aside
            aria-label="Publication"
            className={styles.publication}
            id={publicationId}
            tabIndex={-1}
          >
            <ReadinessOrbit checks={checks} state={state} />
            <p className={styles.mono}>Publication readiness · {status}</p>
            <h2>
              {state.deleted
                ? 'This story is deleted.'
                : ready
                  ? 'Ready for final review.'
                  : 'A few details still need you.'}
            </h2>
            {state.deleted ? (
              <p>Restore it to edit, preview, or publish it again.</p>
            ) : (
              <PublicationChecklist checks={checks} />
            )}
            <PublicationActions actions={actions} state={state} />
          </aside>
          <StoryMedia actions={actions} id={mediaId} state={state} />
        </div>
      </div>
    </section>
  )
}

export function HaloReader({ navigation, state }: DesignLabViewProps) {
  const titleId = useId()
  const image = leadImage(state.document)

  return (
    <section aria-label="Halo reading layout" className={styles.halo}>
      <div aria-hidden="true" className={clsx(styles.orbit, styles.orbitReader)} />
      <header className={styles.header}>
        <strong className={styles.brand}>North House</strong>
        <button className={styles.pill} onClick={() => navigation.showView('write')} type="button">
          Back to the editor
        </button>
      </header>
      <ReaderStatus state={state} />
      <article aria-labelledby={titleId} className={styles.readerArticle}>
        <header className={styles.readerHead}>
          <p className={styles.mono}>{readingMinutes(state.document)} min read</p>
          <h2 className={styles.display} id={titleId}>
            {state.title.trim() || 'Untitled story'}
          </h2>
          {state.dek.trim() ? <p className={styles.readerSummary}>{state.dek}</p> : null}
        </header>
        <figure className={styles.readerFigure}>
          <StoryFrame className={styles.readerImage} image={image} sizes="100vw" />
          {image?.caption || image?.credit ? (
            <figcaption>{[image.caption, image.credit].filter(Boolean).join(' · ')}</figcaption>
          ) : null}
        </figure>
        <ReaderBody document={state.document} image={image} />
      </article>
    </section>
  )
}
