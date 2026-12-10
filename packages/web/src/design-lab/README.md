# Owner Design Lab

The design lab compares owner-publishing layouts ("directions") over one real owner workflow. A
direction is presentation only. One shared editor controller, `useStoryEditor` in
`src/components/owner/use-story-editor.ts`, owns the story: saving, autosave, the local recovery
copy, conflicts, media, preview, and publication. Directions render its typed state and call its
typed actions. They never fetch, store, authenticate, or invent publication state.

## Routes

- `/owner/design-lab` lists the directions and the owner's stories. `?direction=<id>` chooses the
  direction the stories open in; it defaults to the control.
- `/owner/design-lab/<direction>/stories/new` and `/owner/design-lab/<direction>/stories/<id>` open
  one story in one direction.

Every lab page needs an owner session (the workspace layout and each page check it). Like every
`/owner` route, it is sent with `Cache-Control: private, no-store` and
`X-Robots-Tag: noindex, nofollow, noarchive` (`next.config.ts`), and it also declares `noindex`
robots metadata. An unknown direction is a 404.

## One controller per page

`studio.tsx` mounts the page's single editor controller and renders exactly one direction view
over it. Switching direction swaps the view and rewrites the URL in place with
`history.replaceState`, which Next.js turns into a router update without reloading the page. The
controller stays mounted, so the unsaved draft, its local recovery copy, and any pending autosave
carry over: switching sends no request, nothing is saved twice, and a second controller never
mounts. The first save of a new story opens it at its lab URL in the direction on screen, through
the controller's `openCreatedStory` option.

## Add a direction

1. Create `directions/<id>/`:
   - `views.tsx`, a `'use client'` module with the views as function components that take
     `DesignLabViewProps`. `write`, the editor, is required. `desk` (the story at a glance) and
     `reader` (the story in the direction's reading layout) are optional; the lab bar offers the
     views a direction draws.
   - `index.ts`, a plain module exporting the `DesignLabDirectionDefinition`: `id`, `metadata`, and
     `views`. Keep it free of `'use client'`: the server pages read the registry for ids and
     metadata, and a client module's exports cannot be read on the server.
   - `<id>.module.css` for the direction's look. A CSS module loads only with the lab, never on
     reader routes or the normal owner pages, so do not add global CSS or Tailwind arbitrary values
     for it.
   - Images go in `public/design-lab/`.
2. Render only `state`, and change the story only through `actions`. Use `navigation` to switch the
   direction's views or start a new story. Views may use the shared owner widgets (`StructuredEditor`
   for the body, `MediaLibrary` for uploads with `actions.addMedia`, `ContentRenderer` for reading)
   and the read-only helpers in `view-helpers.ts`. A view never renders an `h1`: the studio names
   the page.
3. Register the direction once in `registry.ts`, in lab order.
4. Add a view test beside it (`folio/folio.test.tsx` is the pattern) and run the contract test.

The registry builds the picker and the lab bar from the registered directions. A new direction needs
no new route, API, persistence, or publication logic.

## The contract

`contract.ts` fails closed when the registry loads. It rejects:

- an id that is not short lowercase kebab-case;
- metadata with a missing, empty, multi-line, too long, or unknown field (`character`,
  `collection`, `name`, `order`, `ownerFit`, `risk`, `signature`, and `thesis` are all required);
- a missing `write` view, an unknown view, or a view that is not a function component;
- an unknown direction field;
- a direction, metadata, or views object that is not a plain record (an object literal or a
  null-prototype object), and a required field the record only inherits: an inherited field counts
  as missing;
- an empty registry, a duplicate id or name, or a control that is not registered.

`contract.test.ts` also scans every direction for data access (`fetch`, storage, sockets),
routing, and server imports, and checks that nothing outside the lab imports it.

## Directions

- **Current workspace** (`current-workspace`), the control: today's owner editor, unchanged.
- **Folio** (`folio`), Round 4 finalist D1: desk, write, and reader views, ported from the August
  lab (`f8d9f62`).
- **Contact** (`contact`), Round 4 finalist D2. Its desk, write, and reader views pair an
  image-led worktable with a contact sheet from the story document.
- **Halo** (`halo`), Round 4 finalist D3. Its desk, write, and reader views use a midnight indigo
  palette, with publication readiness shown in the orbit on the desk and in the editor.

## Verification

Run the Vitest files one at a time:

```bash
pnpm exec vitest run packages/web/src/components/owner/use-story-editor.test.ts
pnpm exec vitest run packages/web/src/components/owner/story-editor.test.tsx
pnpm exec vitest run packages/web/src/design-lab/contract.test.ts
pnpm exec vitest run packages/web/src/design-lab/view-helpers.test.ts
pnpm exec vitest run packages/web/src/design-lab/studio.test.tsx
pnpm exec vitest run packages/web/src/design-lab/directions/folio/folio.test.tsx
pnpm exec vitest run packages/web/src/design-lab/directions/contact/contact.test.tsx
pnpm exec vitest run packages/web/src/design-lab/directions/halo/halo.test.tsx
pnpm exec playwright test tests/e2e/owner-design-lab.spec.ts tests/e2e/owner-workspace.spec.ts
```
