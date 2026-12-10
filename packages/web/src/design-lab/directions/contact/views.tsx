'use client'

import type { JSONContent } from '@tiptap/core'
import Link from 'next/link'
import { useId } from 'react'

import type { DesignLabViewProps } from '../../types'
import {
  leadImage,
  readingMinutes,
  readinessChecks,
  revisionLabel,
  storyStatus,
  wordCount,
  type LeadImage,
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
} from './story-controls'

import styles from './contact.module.css'

function documentFrames(document: JSONContent) {
  const frames: { readonly image: LeadImage; readonly key: string }[] = []
  const visit = (node: JSONContent, path: string) => {
    if (node.type === 'mediaImage') {
      const image = leadImage(node)
      if (image) frames.push({ image, key: path })
    }
    if (node.type === 'gallery' && Array.isArray(node.attrs?.items)) {
      const items = node.attrs.items as ReadonlyArray<JSONContent['attrs']>
      items.forEach((attrs, position) => {
        const image = leadImage({ attrs, type: 'mediaImage' })
        if (image) frames.push({ image, key: `${path}/gallery/${position}` })
      })
    }
    node.content?.forEach((child, position) => visit(child, `${path}/${position}`))
  }
  visit(document, 'story')
  return frames
}

function ContactSheet({ document }: { readonly document: JSONContent }) {
  const frames = documentFrames(document)
  return (
    <aside aria-label="Contact sheet" className={styles.sheet}>
      <h2 className={styles.mono}>Contact sheet</h2>
      {frames.length < 2 ? (
        <p>Insert at least two images into the story to see them here.</p>
      ) : (
        <ol className={styles.frames}>
          {frames.map(({ image, key }, position) => (
            <li key={key}>
              <figure className={styles.frame}>
                <StoryFrame
                  className={styles.thumbnail}
                  image={image}
                  sizes="(min-width: 64rem) 9rem, 26vw"
                />
                <figcaption>{`Frame ${position + 1}`}</figcaption>
              </figure>
            </li>
          ))}
        </ol>
      )}
    </aside>
  )
}

export function ContactDesk({ navigation, state }: DesignLabViewProps) {
  const image = leadImage(state.document)
  return (
    <section aria-label="Contact worktable" className={styles.contact}>
      <header className={styles.header}>
        <strong className={styles.brand}>North House</strong>
        <DraftStatus state={state} />
      </header>
      <div className={styles.desk}>
        <div className={styles.intro}>
          <h2 className={styles.display}>
            The edition
            <br />
            as a <em>sequence.</em>
          </h2>
          <Link className={styles.primary} href={navigation.newStoryHref}>
            Start a draft
          </Link>
        </div>
        <div className={styles.collage}>
          <StoryFrame className={styles.leftFrame} decorative image={null} sizes="30vw" />
          <StoryFrame
            className={styles.deskImage}
            image={image}
            sizes="(min-width: 64rem) 45vw, 75vw"
          />
          <StoryFrame className={styles.rightFrame} decorative image={null} sizes="30vw" />
          <article className={styles.storyCard}>
            <p className={styles.mono}>{storyStatus(state)}</p>
            <h3>{state.title.trim() || 'Untitled story'}</h3>
            <p className={styles.mono}>
              {wordCount(state.document)} words · Revision {revisionLabel(state)}
            </p>
            <button
              className={styles.pill}
              onClick={() => navigation.showView('write')}
              type="button"
            >
              Open story
            </button>
          </article>
        </div>
      </div>
    </section>
  )
}

export function ContactWrite({ actions, navigation, state }: DesignLabViewProps) {
  const publicationId = useId()
  const mediaId = useId()
  const checks = readinessChecks(state)
  const ready = checks.every((check) => check.ready)
  const status = storyStatus(state)

  return (
    <section aria-label="Contact editor" className={styles.contact}>
      <header className={styles.editorHeader}>
        <button className={styles.pill} onClick={() => navigation.showView('desk')} type="button">
          Worktable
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
        <ContactSheet document={state.document} />
        <div className={styles.side}>
          <aside aria-label="Publication" className={styles.proof} id={publicationId} tabIndex={-1}>
            <p className={styles.mono}>Proof · {status}</p>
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
              <>
                <p>Publishing saves your latest changes first.</p>
                <PublicationChecklist checks={checks} />
              </>
            )}
            <PublicationActions actions={actions} state={state} />
          </aside>
          <StoryMedia actions={actions} id={mediaId} state={state} />
        </div>
      </div>
    </section>
  )
}

export function ContactReader({ navigation, state }: DesignLabViewProps) {
  const titleId = useId()
  const image = leadImage(state.document)

  return (
    <section aria-label="Contact reading layout" className={styles.reader}>
      <header className={styles.header}>
        <strong className={styles.brand}>North / House</strong>
        <button className={styles.pill} onClick={() => navigation.showView('write')} type="button">
          Back to the editor
        </button>
      </header>
      <ReaderStatus state={state} />
      <article aria-labelledby={titleId} className={styles.readerArticle}>
        <header className={styles.readerHead}>
          <div>
            <p className={styles.mono}>{readingMinutes(state.document)} min read</p>
            <h2 className={styles.display} id={titleId}>
              {state.title.trim() || 'Untitled story'}
            </h2>
          </div>
          {state.dek.trim() ? <p>{state.dek}</p> : null}
        </header>
        <figure className={styles.readerFigure}>
          <StoryFrame
            className={styles.readerImage}
            image={image}
            sizes="(min-width: 64rem) 65vw, 100vw"
          />
          <StoryFrame className={styles.readerSideImage} decorative image={null} sizes="30vw" />
          {image?.caption || image?.credit ? (
            <figcaption>{[image.caption, image.credit].filter(Boolean).join(' · ')}</figcaption>
          ) : null}
        </figure>
        <ReaderBody document={state.document} image={image} />
      </article>
    </section>
  )
}
