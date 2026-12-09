'use client'

import { clsx } from 'clsx'
import Image from 'next/image'
import Link from 'next/link'
import { useId } from 'react'

import { ContentRenderer } from '@/components/owner/content-renderer'
import { MediaLibrary } from '@/components/owner/media-library'
import { StructuredEditor } from '@/components/owner/structured-editor'
import type { StoryEditorActions, StoryEditorState } from '@/components/owner/use-story-editor'
import type { ContentNode } from '@/server/content/document'

import type { DesignLabView, DesignLabViewNavigation, DesignLabViewProps } from '../../types'
import {
  headingOutline,
  leadImage,
  readingMinutes,
  readinessChecks,
  revisionLabel,
  scheduledRelease,
  statusMessage,
  storyStatus,
  withoutNode,
  wordCount,
  type LeadImage,
} from '../../view-helpers'

import styles from './folio.module.css'

/*
 * Folio's views, ported from f8d9f62:packages/web/src/design-lab/directions/folio.tsx. The
 * composition is the original's: a porcelain desk, a paper manuscript with a cobalt folio edge, and
 * a calm reading layout. Everything they show comes from the shared editor controller, and every
 * change goes through the controller's actions.
 */

const viewLabels: Readonly<Record<DesignLabView, string>> = {
  desk: 'Desk',
  reader: 'Reader',
  write: 'Write',
}

const placeholderImage = '/design-lab/winter-room.svg'

function untitled(state: StoryEditorState): string {
  return state.title.trim() || 'Untitled story'
}

/** Section headings with keys that stay unique when two headings read the same. */
function outlineEntries(headings: readonly string[]) {
  const seen = new Map<string, number>()
  return headings.map((label) => {
    const occurrence = (seen.get(label) ?? 0) + 1
    seen.set(label, occurrence)
    return { key: `${label}#${occurrence}`, label }
  })
}

function FolioViewNav({ navigation }: { readonly navigation: DesignLabViewNavigation }) {
  return (
    <nav aria-label="Folio views" className={styles.viewNav}>
      {navigation.views.map((view) => (
        <button
          aria-current={view === navigation.view ? 'page' : undefined}
          key={view}
          onClick={() => navigation.showView(view)}
          type="button"
        >
          {viewLabels[view]}
        </button>
      ))}
    </nav>
  )
}

function FolioImage({
  className,
  image,
  sizes,
}: {
  readonly className: string | undefined
  readonly image: LeadImage | null
  readonly sizes: string
}) {
  return (
    <div className={className}>
      {image ? (
        <Image
          alt={image.alt}
          className={styles.coverImage}
          fill
          sizes={sizes}
          src={image.src}
          unoptimized
        />
      ) : (
        <>
          <Image
            alt=""
            className={styles.coverImage}
            fill
            sizes={sizes}
            src={placeholderImage}
            unoptimized
          />
          <span className={styles.placeholderNote}>Placeholder · this story has no image yet</span>
        </>
      )}
    </div>
  )
}

function releaseNote(state: StoryEditorState): string {
  if (state.deleted) return 'This story is in deleted stories. Restore it to publish it again.'
  switch (state.article?.status) {
    case 'published':
      return 'This story is live. Publishing again replaces what readers see.'
    case 'scheduled':
      return 'This story will publish on its own at the scheduled time.'
    case 'unpublished':
      return 'This story is unpublished. Readers cannot see it.'
    case 'draft':
      return 'This story is a private draft. Nothing is scheduled.'
    default:
      return 'This story is not saved yet. Give it a title to begin.'
  }
}

export function FolioDesk({ navigation, state }: DesignLabViewProps) {
  const titleId = useId()
  const release = scheduledRelease(state)
  const words = wordCount(state.document)
  const revision = revisionLabel(state)
  const status = storyStatus(state)

  return (
    <section aria-label="Folio desk" className={styles.folio}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <strong>Magazine workspace</strong>
          <span className={styles.muted}>The owner’s folio</span>
        </div>
        <FolioViewNav navigation={navigation} />
        <span
          aria-live="polite"
          className={clsx(styles.headerStatus, styles.muted)}
          data-save-state={state.saveState}
          role="status"
        >
          {statusMessage(state)}
        </span>
      </header>
      <div className={styles.deskGrid}>
        <div className={styles.intro}>
          <div>
            <p className={styles.mono}>The owner’s folio · {status}</p>
            <h2 className={styles.deskTitle}>
              Shape the
              <br />
              <em>next edition.</em>
            </h2>
          </div>
          <Link className={clsx(styles.pill, styles.fit)} href={navigation.newStoryHref}>
            Begin a story <span aria-hidden="true">+</span>
          </Link>
        </div>
        <article aria-labelledby={titleId} className={styles.deskCard}>
          <div aria-hidden="true" className={styles.strip}>
            <span>STORY {revision}</span>
            <b>{status.toUpperCase()}</b>
            <span>{words} WORDS</span>
          </div>
          <FolioImage
            className={styles.cardImage}
            image={leadImage(state.document)}
            sizes="(min-width: 64rem) 30vw, 100vw"
          />
          <div className={styles.cardCopy}>
            <p className={clsx(styles.mono, styles.muted)}>{statusMessage(state)}</p>
            <h3 className={styles.cardTitle} id={titleId}>
              {untitled(state)}
            </h3>
            <div className={clsx(styles.cardMeta, styles.muted)}>
              <span>{words} words</span>
              <span>Revision {revision}</span>
            </div>
            <button
              className={styles.pill}
              onClick={() => navigation.showView('write')}
              type="button"
            >
              Continue writing <span aria-hidden="true">↗</span>
            </button>
          </div>
        </article>
        <aside aria-label="Next release" className={styles.release}>
          <p className={styles.mono}>Next release</p>
          <strong className={styles.releaseTime}>{release?.time ?? '—'}</strong>
          <span className={clsx(styles.releaseDay, styles.muted)}>
            {release ? `${release.day} · ${release.place}` : 'Nothing scheduled'}
          </span>
          <p className={styles.releaseNote}>{releaseNote(state)}</p>
        </aside>
      </div>
    </section>
  )
}

function FolioNotices({
  actions,
  state,
}: {
  readonly actions: StoryEditorActions
  readonly state: StoryEditorState
}) {
  const disabled = state.ownerControlsDisabled
  return (
    <>
      {state.recovery ? (
        <section className={styles.notice} role="alert">
          <h2>A newer recovery copy is available</h2>
          <p className={styles.hint}>
            It was saved on this device at {new Date(state.recovery.savedAt).toLocaleString()}.
          </p>
          <div className={styles.noticeActions}>
            <button
              className={styles.primary}
              disabled={disabled}
              onClick={actions.openRecovery}
              type="button"
            >
              Open recovery copy
            </button>
            <button
              className={styles.pill}
              disabled={disabled}
              onClick={actions.discardRecovery}
              type="button"
            >
              Keep server copy
            </button>
          </div>
        </section>
      ) : null}
      {state.saveState === 'conflict' ? (
        <section aria-label="Choose a copy" className={styles.notice}>
          <p className={styles.hint}>
            This story changed in another window. Keep your copy and save it on top, or open the
            newest saved copy.
          </p>
          <div className={styles.noticeActions}>
            <button
              className={styles.primary}
              disabled={disabled}
              onClick={() => void actions.resolveConflict(true)}
              type="button"
            >
              Keep my copy and save again
            </button>
            <button
              className={styles.pill}
              disabled={disabled}
              onClick={() => void actions.resolveConflict(false)}
              type="button"
            >
              Open the newest server copy
            </button>
          </div>
        </section>
      ) : null}
    </>
  )
}

function FolioPublication({
  actions,
  state,
}: {
  readonly actions: StoryEditorActions
  readonly state: StoryEditorState
}) {
  const scheduleId = useId()
  const reasonId = useId()
  const deleteId = useId()
  const unpublishTitleId = useId()
  const { article, deleted } = state
  const disabled = state.ownerControlsDisabled
  const checks = readinessChecks(state)
  const ready = checks.every((check) => check.ready)
  const live = article?.status === 'published' || article?.status === 'scheduled'

  return (
    <aside
      aria-labelledby="folio-publication-title"
      className={styles.publication}
      id="folio-publication"
    >
      <div className={styles.panelHead}>
        <span className={styles.mono}>Publication</span>
        <b className={styles.mono}>{storyStatus(state)}</b>
      </div>
      <h2 className={styles.panelTitle} id="folio-publication-title">
        {deleted
          ? 'This story is in deleted stories.'
          : ready
            ? 'Your story is ready for final review.'
            : 'A few details still need you.'}
      </h2>
      <p className={clsx(styles.panelText, styles.muted)}>
        {deleted
          ? 'Restore it to edit, preview, or publish it again.'
          : 'Preview, schedule, or publish it. Publishing saves your latest changes first.'}
      </p>
      {deleted ? null : (
        <ul aria-label="Before you publish" className={styles.readiness}>
          {checks.map((check) => (
            <li key={check.id}>
              <span
                aria-hidden="true"
                className={clsx(styles.dot, check.ready ? styles.dotReady : styles.dotPending)}
              />
              <span>{check.label}</span>
              <strong className={styles.checkState}>{check.ready ? 'Done' : 'Needs you'}</strong>
            </li>
          ))}
        </ul>
      )}
      <div className={styles.panelActions}>
        {deleted ? (
          <button
            className={styles.primary}
            disabled={disabled}
            onClick={() => void actions.lifecycle('restore')}
            type="button"
          >
            Restore story
          </button>
        ) : (
          <>
            <button
              className={styles.pill}
              disabled={disabled}
              onClick={() => void actions.saveNow()}
              type="button"
            >
              Save now
            </button>
            {article ? (
              <>
                <button
                  className={styles.pill}
                  disabled={disabled}
                  onClick={() => void actions.openPreview()}
                  type="button"
                >
                  {state.isPreviewPending ? 'Preparing preview…' : 'Open private preview'}
                </button>
                <button
                  className={styles.primary}
                  disabled={disabled}
                  onClick={() => void actions.lifecycle('publish')}
                  type="button"
                >
                  {article.status === 'published' ? 'Publish latest changes' : 'Publish now'}
                </button>
                <label className={styles.field} htmlFor={scheduleId}>
                  Schedule for
                  <input
                    disabled={disabled}
                    id={scheduleId}
                    onChange={(event) => actions.changeScheduleAt(event.target.value)}
                    type="datetime-local"
                    value={state.scheduleAt}
                  />
                </label>
                <p className={clsx(styles.hint, styles.muted)}>Time zone: {state.timeZone}</p>
                <button
                  className={styles.pill}
                  disabled={disabled || !state.scheduleAt}
                  onClick={() => void actions.lifecycle('schedule')}
                  type="button"
                >
                  Schedule publication
                </button>
                {live ? (
                  state.confirmingUnpublish ? (
                    <div aria-labelledby={unpublishTitleId} className={styles.confirm} role="group">
                      <p id={unpublishTitleId}>
                        <strong>Unpublish this story?</strong>
                      </p>
                      <p className={clsx(styles.hint, styles.muted)}>
                        Readers will lose access immediately, and any scheduled publication will be
                        cancelled. The story and its revision history stay safe here.
                      </p>
                      <label className={styles.field} htmlFor={reasonId}>
                        Reason for the editorial record
                        <textarea
                          disabled={disabled}
                          id={reasonId}
                          maxLength={1_000}
                          onChange={(event) => actions.changeUnpublishReason(event.target.value)}
                          placeholder="For example: Needs a factual correction"
                          value={state.unpublishReason}
                        />
                      </label>
                      <button
                        className={styles.danger}
                        disabled={disabled || !state.unpublishReason.trim()}
                        onClick={() => void actions.lifecycle('unpublish')}
                        type="button"
                      >
                        Unpublish story
                      </button>
                      <button
                        className={styles.pill}
                        disabled={disabled}
                        onClick={actions.cancelUnpublish}
                        type="button"
                      >
                        Keep current status
                      </button>
                    </div>
                  ) : (
                    <button
                      className={styles.pill}
                      disabled={disabled}
                      onClick={actions.requestUnpublish}
                      type="button"
                    >
                      Unpublish
                    </button>
                  )
                ) : null}
                {article.status === 'scheduled' ? (
                  <button
                    className={styles.pill}
                    disabled={disabled}
                    onClick={() => void actions.lifecycle('cancel-schedule')}
                    type="button"
                  >
                    Cancel scheduled publication
                  </button>
                ) : null}
              </>
            ) : (
              <p className={clsx(styles.hint, styles.muted)}>
                Give the story a title. It saves on its own, and then you can preview and publish
                it.
              </p>
            )}
          </>
        )}
      </div>
      {article && !deleted ? (
        <details className={styles.drawer}>
          <summary>History and deletion</summary>
          <div className={styles.drawerBody}>
            {state.revisions.length > 0 ? (
              <ol aria-label="Revision history" className={styles.revisions}>
                {state.revisions.slice(0, 12).map((revision) => (
                  <li key={revision.id}>
                    <span>Revision {revision.revisionNumber}</span>
                    {revision.title ? <strong>{revision.title}</strong> : null}
                    <span className={styles.muted}>
                      {new Date(revision.createdAt).toLocaleString()}
                    </span>
                    {revision.id !== state.currentRevisionId ? (
                      <button
                        className={styles.pill}
                        disabled={disabled}
                        onClick={() => void actions.restoreRevision(revision.id)}
                        type="button"
                      >
                        Restore as draft
                      </button>
                    ) : (
                      <strong>Current draft</strong>
                    )}
                  </li>
                ))}
              </ol>
            ) : null}
            <label className={styles.field} htmlFor={deleteId}>
              To delete, type the story title
              <input
                disabled={disabled}
                id={deleteId}
                onChange={(event) => actions.changeDeleteConfirmation(event.target.value)}
                value={state.deleteConfirmation}
              />
            </label>
            <button
              className={styles.danger}
              disabled={disabled || state.deleteConfirmation !== article.title}
              onClick={() => void actions.lifecycle('delete')}
              type="button"
            >
              Move to deleted stories
            </button>
          </div>
        </details>
      ) : null}
    </aside>
  )
}

export function FolioWrite({ actions, navigation, state }: DesignLabViewProps) {
  const titleId = useId()
  const summaryId = useId()
  const disabled = state.ownerControlsDisabled
  const image = leadImage(state.document)
  const outline = outlineEntries(headingOutline(state.document))
  const revision = revisionLabel(state)
  const status = storyStatus(state)
  const canPreview = state.article !== null && !state.deleted

  return (
    <section aria-label="Folio editor" className={styles.folio}>
      <header className={styles.writeHeader}>
        {navigation.views.includes('desk') ? (
          <button className={styles.pill} onClick={() => navigation.showView('desk')} type="button">
            <span aria-hidden="true">←&nbsp;</span>Desk
          </button>
        ) : (
          <span />
        )}
        <div className={styles.headerText}>
          <span className={styles.mono}>
            {status} / Revision {revision}
          </span>
          <strong className={styles.headerTitle}>{untitled(state)}</strong>
          <span
            aria-live="polite"
            className={clsx(styles.saveState, styles.muted)}
            data-save-state={state.saveState}
            role="status"
          >
            {statusMessage(state)}
          </span>
        </div>
        <div className={styles.headerActions}>
          {canPreview ? (
            <button
              className={clsx(styles.pill, styles.headerPreview)}
              disabled={disabled}
              onClick={() => void actions.openPreview()}
              type="button"
            >
              {state.isPreviewPending ? 'Preparing preview…' : 'Private preview'}
            </button>
          ) : null}
          <a className={styles.primary} href="#folio-publication">
            Publication check
          </a>
        </div>
      </header>
      <div className={styles.writeGrid}>
        <aside aria-label="Story folio" className={styles.outline}>
          <p className={styles.mono}>Story folio</p>
          <ol className={styles.outlineList}>
            <li className={styles.outlineCurrent}>01 · Headline</li>
            <li>02 · Summary</li>
            {outline.length > 0 ? (
              outline.map(({ key, label }, index) => (
                <li key={key}>
                  {String(index + 3).padStart(2, '0')} · {label}
                </li>
              ))
            ) : (
              <li>03 · Story</li>
            )}
          </ol>
          <div className={styles.revisionBlock}>
            <span className={styles.mono}>Revision</span>
            <strong className={styles.revisionNumber}>{revision}</strong>
          </div>
        </aside>
        <article aria-label="Story" className={styles.paper}>
          <FolioNotices actions={actions} state={state} />
          <div className={clsx(styles.paperMeta, styles.muted)}>
            <span>{status}</span>
            <span>Revision {revision}</span>
          </div>
          <label className="sr-only" htmlFor={titleId}>
            Story title
          </label>
          <textarea
            className={styles.titleField}
            disabled={disabled}
            id={titleId}
            maxLength={300}
            onChange={(event) => actions.changeTitle(event.target.value.replace(/[\r\n]+/g, ' '))}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault()
            }}
            placeholder="A clear, inviting headline"
            rows={2}
            value={state.title}
          />
          <label className="sr-only" htmlFor={summaryId}>
            Short summary
          </label>
          <textarea
            className={styles.summaryField}
            disabled={disabled}
            id={summaryId}
            maxLength={2_000}
            onChange={(event) => actions.changeDek(event.target.value)}
            placeholder="Tell readers what this story is about."
            rows={2}
            value={state.dek}
          />
          <FolioImage
            className={styles.leadImage}
            image={image}
            sizes="(min-width: 64rem) 50vw, 100vw"
          />
          <div className={clsx(styles.imageNote, styles.muted)}>
            <span>
              {image
                ? [image.caption, image.credit].filter(Boolean).join(' · ') || 'Lead image'
                : 'Add an image to the media library, then insert it into the story.'}
            </span>
            <a href="#folio-media">Media library</a>
          </div>
          <div className={styles.body}>
            <StructuredEditor
              disabled={disabled}
              media={state.media}
              onChange={actions.changeDocument}
              value={state.document}
            />
          </div>
        </article>
        <div className={styles.side}>
          <FolioPublication actions={actions} state={state} />
          <div className={styles.media} id="folio-media">
            <MediaLibrary disabled={disabled} media={state.media} onAdded={actions.addMedia} />
          </div>
        </div>
      </div>
    </section>
  )
}

function readerState(state: StoryEditorState) {
  const release = scheduledRelease(state)
  if (state.deleted) {
    return {
      detail: 'Readers cannot see it. Restore it from the editor to publish it again.',
      dot: styles.dotPrivate,
      label: 'In deleted stories',
    }
  }
  if (state.article?.status === 'published') {
    return {
      detail: 'Readers see the version you last published. This page shows your latest edits.',
      dot: styles.dotLive,
      label: 'Live on the site',
    }
  }
  if (release?.replacesPublished) {
    // Readers keep the published version until the update only if the story was live when it was
    // scheduled. The editor cannot know that, so the owner is told when it does not hold.
    return {
      detail: `Readers get the scheduled update on ${release.day} at ${release.time}. Until then, the published version stays live, unless you took the story down. This page shows your latest edits.`,
      dot: styles.dotScheduled,
      label: 'Update scheduled',
    }
  }
  if (release) {
    return {
      detail: `Readers see it from ${release.day} at ${release.time}. Until then, only you can see it. This page shows your latest edits.`,
      dot: styles.dotScheduled,
      label: 'Scheduled',
    }
  }
  return {
    detail: 'Only you can see this story. This page shows your latest edits.',
    dot: styles.dotPrivate,
    label: 'Private draft',
  }
}

export function FolioReader({ navigation, state }: DesignLabViewProps) {
  const titleId = useId()
  const image = leadImage(state.document)
  const body = image ? withoutNode(state.document, image.node) : state.document
  const minutes = readingMinutes(state.document)
  const reading = readerState(state)

  return (
    <section aria-label="Folio reading layout" className={clsx(styles.folio, styles.reader)}>
      <header className={styles.readerHeader}>
        <strong>Your magazine</strong>
        <span className={styles.mono}>Folio reading layout</span>
      </header>
      <p className={styles.readerState}>
        <span aria-hidden="true" className={clsx(styles.dot, reading.dot)} />
        <strong>{reading.label}</strong>
        <span className={styles.muted}>{reading.detail}</span>
      </p>
      <article aria-labelledby={titleId} className={styles.readerArticle}>
        <header className={styles.readerHead}>
          <p className={styles.mono}>{minutes} min read</p>
          <h2 className={styles.readerTitle} id={titleId}>
            {untitled(state)}
          </h2>
          {state.dek.trim() ? <p className={styles.readerDek}>{state.dek}</p> : null}
        </header>
        {image ? (
          <figure>
            <FolioImage className={styles.readerImage} image={image} sizes="100vw" />
            {image.caption || image.credit ? (
              <figcaption className={clsx(styles.readerCaption, styles.muted)}>
                {[image.caption, image.credit].filter(Boolean).join(' · ')}
              </figcaption>
            ) : null}
          </figure>
        ) : null}
        <div className={styles.readerCopy}>
          <ContentRenderer document={body as unknown as ContentNode} />
        </div>
      </article>
      <button
        className={styles.floating}
        onClick={() => navigation.showView('write')}
        type="button"
      >
        <span aria-hidden="true">←&nbsp;</span>Back to the editor
      </button>
    </section>
  )
}
