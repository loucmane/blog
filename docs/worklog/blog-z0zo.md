---
classification: internal
bead: blog-z0zo
---

# Owner editor recovery after the first save

## 2026-12-10

The lane worktree at `/home/loucmane/dev/blog-worktrees/blog-z0zo` matched the assigned branch at base `bb575927511e577b0f906814a2e18890d0330cd9`.

- `packages/web/src/components/owner/use-story-editor.ts:301` writes any newer edits under the created story ID before removing the `new-story` key and opening the story. It uses the created version and a timestamp strictly newer than the server's `updatedAt` so a reload offers the copy even when creation and the storage write happen in the same millisecond. If the storage write fails, the original copy is still available. A failed POST leaves the new-story copy available, and a successful matching PATCH clears the story copy.
- `packages/web/src/components/owner/use-story-editor.ts:133` and `:373` use the same recovery writer for ordinary edits and the first-save handoff. The creating editor skips offering the copy of edits it already has at `:224`. The debounce, request order, idempotency keys, and navigation are preserved.
- `packages/web/src/components/owner/use-story-editor.test.ts:176` checks that POST followed by a successful PATCH leaves both keys clear. The cases at `:222` cover an HTTP 500 on PATCH and going offline before PATCH, checking the title, summary, and body at navigation and after reload. The failed POST case at `:282` checks that a later New story visit still offers its copy.

## Verification

The checks used Node 24.18.0 at `/home/loucmane/.local/share/fnm/node-versions/v24.18.0/installation/bin/node` from the lane worktree.

| Check                                                                   | Result                                                                                                                                               |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Controller tests with the base controller and the new assertions        | 6 passed, 3 failed as expected. The successful PATCH, failed PATCH and offline cases all found the stale new-story key. The failed POST case passed. |
| `use-story-editor.test.ts` with the fix                                 | 9 passed                                                                                                                                             |
| `story-editor.test.tsx`                                                 | 4 passed                                                                                                                                             |
| `tsc --noEmit --incremental false --project packages/web/tsconfig.json` | Passed                                                                                                                                               |
| `tsc --noEmit --project tsconfig.test.json`                             | Passed, including both owner Playwright specs.                                                                                                       |
| ESLint `--max-warnings 0`                                               | Passed on both changed TypeScript files.                                                                                                             |
| Prettier `--check`                                                      | Passed on the changed files.                                                                                                                         |

Vitest ran one file per invocation with a 300-second timeout, `run --configLoader native --no-cache --pool threads`. Playwright execution and staging are assigned to the coordinator. The full Vitest suite was outside the lane scope.

## Browser checks for the coordinator

Run both specs on the host in the configured desktop and mobile Chromium projects with `pnpm exec playwright test tests/e2e/owner-workspace.spec.ts tests/e2e/owner-design-lab.spec.ts`. Watch these assertions in particular.

- `tests/e2e/owner-workspace.spec.ts:27` and `:96` check that the first POST returns 200, opens `/owner/stories/article-…` as a draft, and that editing offline shows the offline status before reconnect returns to Saved.
- `tests/e2e/owner-workspace.spec.ts:198` checks that publishing while an older PATCH is pending disables the summary and image controls, then publishes the newest summary and current revision after that save is released.
- `tests/e2e/owner-workspace.spec.ts:393` checks that reloading an existing story offers its recovery copy. Opening it restores the recovered title, announces that the copy opened, and passes the serious accessibility check.
- `tests/e2e/owner-design-lab.spec.ts:75` and `:146` check that the first POST returns 200, opens the Folio story URL with the title intact, and that a subsequent successful PATCH shows Saved and leaves the title and summary intact on reload. The same test checks private preview, publish, and unpublish.
- `tests/e2e/owner-design-lab.spec.ts:194` checks that switching from Folio to Current workspace preserves the unsaved summary and body, sends exactly one PATCH with both fields, and retains both values after reload.
