---
classification: internal
bead: blog-nwnd
---

# Optional skill audience metadata

## 2026-12-10 — Implementation

Verified the assigned worktree and lane branch at base `bb57592`. This lane prepares the test readers for the optional `metadata.audience` block in companion bead `blog-ofup`.

- `tests/agent-skills/frontend-editorial-contract.mjs:14` validates the optional block while reading the header. It accepts a single audience line indented by two spaces with the value `coordinator`, `worker`, or `both`. The two readers at lines 37 and 47 retain their respective flat-field and ordered-field checks.
- `tests/agent-skills/content-platform-backend.test.mjs:94` and `tests/agent-skills/quality-reliability-observability.test.mjs:101` share the flat-field reader and continue to require precisely the name and description fields after the optional block is validated.
- `tests/agent-skills/security-identity-privacy.test.mjs:61` and the four contracts registered through `tests/agent-skills/frontend-editorial-contract.mjs:135` share the ordered reader and keep their original name and description assertions.
- The in-memory cases at `tests/agent-skills/frontend-editorial-contract.mjs:54` run from each affected contract. They cover absence, all three valid values, inline or empty metadata, unsupported keys and values, deeper indentation, extra or duplicate children, duplicate blocks, and stray indentation.
- Direct Prettier checks failed at baseline in all four JavaScript files. The diff includes repository-standard formatting for those files. Two existing UI metadata regexes use explicit two-space quantifiers to satisfy ESLint with equivalent matching.

## 2026-12-10 — Verification

Used Node 24.18.0 by absolute path. Ran the seven files individually with `timeout 300`, `node --test`, and `--test-isolation=none` to report individual test counts.

| Test file                                    | Passed |
| -------------------------------------------- | -----: |
| `content-platform-backend.test.mjs`          |     10 |
| `quality-reliability-observability.test.mjs` |     10 |
| `security-identity-privacy.test.mjs`         |      8 |
| `editorial-blocks.test.mjs`                  |      8 |
| `reader-frontend.test.mjs`                   |      8 |
| `release-witness.test.mjs`                   |      8 |
| `seo-distribution.test.mjs`                  |      8 |

- ESLint with `--max-warnings 0` and Prettier `--check` passed on the four JavaScript files.
- Both TypeScript projects passed `tsc --noEmit`. The web invocation disabled incremental output. The root test project includes the e2e files.
- Playwright and broader suites were outside the lane run. There are no browser assertions for skill frontmatter. For the combined change, the coordinator can verify the seven named Node files against the actual companion skill headers.
