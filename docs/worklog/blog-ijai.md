---
classification: internal
bead: blog-ijai
---

# Better Auth, parse5 and postcss-selector-parser hotfix

## 2026-12-24 — Summary

Three npm advisories fail CI's dependency policy on every PR. This lane makes the version and override edits, and reads what better-auth 1.7.16 changes for owner sign-in. It started at `4f1ce94`. Nothing is committed.

- **State:** the edits are done. The dependency policy and the runtime contract cannot pass until the coordinator regenerates the lockfile and refreshes the digests (step 6).
- **Auth result:** I expect no change for the owner. (The reviews found one small change; see "Reviews" at the end.) Two of the four behavior changes reach code the blog runs, the passkey session check and the `hooks.before` fix, and neither should be visible.
- **Main risk:** no automated test signs in through the real library with our plugins. The browser suite uses fixture sessions, so it stays green even if sign-in breaks. Do the manual sign-in check under step 7 before merging.

I had the release-note summary from the brief, not the 1.7.15 or 1.7.16 source. Results marked "1.7.14" were measured on the installed version, with our real `ownerAuthOptions` in production mode and an in-memory store. Those probe files are not in the repository.

## Changes

- `packages/web/package.json:8,9,20`: `@better-auth/drizzle-adapter`, `@better-auth/passkey` and `better-auth` move from 1.7.14 to 1.7.16 (1254469, GHSA-q747-mqgr-4gh7). The blog has no phone plugin, so the flaw itself was not reachable.
- `pnpm-workspace.yaml:60` and `config/runtime.json:79`: new override `parse5@>=8.0.0 <8.1.1` to 8.1.1 (1253787, GHSA-wp8c-jm64-5g84). The only copy, 8.0.1, is under jsdom, which requests `^8.0.1`.
- `pnpm-workspace.yaml:65` and `config/runtime.json:84`: the `postcss-selector-parser` override moves from `<7.1.6` to 7.1.6, to `<7.1.8` to 7.1.8 (1254466, GHSA-67xj-gfww-g738). The only copy is under `@tailwindcss/typography`, which requests exactly 6.0.10.
- `tests/ci/security-hotfix.test.mjs:397-400,418-424`: the three better-auth pins and both overrides. The brief named the better-auth and passkey pins; the drizzle-adapter pin beside them had to move too.

Apart from the lockfile, no other tracked file pins these versions. The only other mentions are historical text in `docs/`.

## What the four changes mean for the owner

Paths starting with `better-auth/` or `passkey/` are in the installed packages' `dist` folders.

### 1. Revoked sessions, and the session check on passkey registration

- **Secondary storage and cookie cache: not used.** `auth.ts:45-77` sets neither. Better Auth only turns the cache on by itself when there is no database (`better-auth/context/create-context.mjs:48-54`). Every session check therefore reads `owner_sessions`. On 1.7.14, deleting the row, signing out or resetting the password already ends the session at once.
- **Passkey registration: used**, by "Add a passkey" (`account-actions.tsx:14`). `auth.ts:62-66` sets no `registration` option, so a session is required, and `freshAge` (`auth.ts:73`) limits it to 24 hours old. 1.7.14 already checks this on both steps (`passkey/index.mjs:89,325`).
- **For the owner:** no change expected. If the new check were stricter than today's, "Add a passkey" would show "The passkey was not added. Try again." Signing in would still work.
- **Existing test:** none. `owner-setup-integration.ts:98-101` shows that a new session works, but never that an ended one stops working, and its instance has `plugins: []` (line 49). See gaps A and B.

### 2. Wildcard trusted origins

- **Not used.** `auth.ts:76` trusts one exact origin. Patterns without `*` or `?` take the exact comparison (`better-auth/auth/trusted-origins.mjs:96-97`), not the wildcard branch.
- **One thing to check:** Better Auth also reads `BETTER_AUTH_TRUSTED_ORIGINS` from the environment (`better-auth/context/helpers.mjs:83`). No tracked file sets it, but I cannot see the hosting settings. If it is set there with a wildcard, this change applies.
- **For the owner:** no change expected. The same function checks password and passkey sign-in, sign-out, passkey registration and the recovery form's `/owner/reset-password` redirect (`recovery-form.tsx:14`), so a mistake in it would lock the owner out with a 403.
- **Existing test:** `auth-framework-route.test.ts:50-69` catches an unrelated site being accepted. Nothing catches our own origin being refused, because the same-origin case (`:26-48`) sends no cookie and the check is skipped. See gaps C, D and E.

### 3. Email verification and change-email links

- **Not used.** `auth.ts:45-77` has no `emailVerification` and no `user.changeEmail`, so no such link is ever created. The endpoints are still reachable through `api/auth/[...all]/route.ts:15`. On 1.7.14, a signed-in owner gets 400 `CHANGE_EMAIL_DISABLED` and 400 `VERIFICATION_EMAIL_NOT_ENABLED`.
- **For the owner:** no change. The owner's `email_verified` stays false, and nothing in the blog reads it.
- **Related:** the one link the owner is emailed is the recovery link (`auth.ts:59`). The brief's release-note summary does not mention it, and 1.7.14 already ties it to the user id (`better-auth/api/routes/password.mjs:75-79`).
- **Existing test:** none for the disabled endpoints, and none for the recovery link. See gaps F and G.

### 4. A `hooks.before` that returns nothing (1.7.15)

- **Used indirectly.** We set no `hooks`, but `nextCookies()` (`auth.ts:67`) adds a before-hook to `/get-session` that returns nothing (`better-auth/integrations/next-js.mjs:39-71`). It runs on every `resolveOwnerSession` call (`session.ts:71`).
- **For the owner:** no change expected. That hook sets no header or cookie, so there is nothing to keep. It only sets a flag that skips the session refresh during client-side navigation.
- **Existing test:** none. The integration suite has no plugins, and the route tests mock `getOwnerAuth` (`owner-route-authorization.test.ts:5-7`). See gap H.

## Test gaps

These are not written, because neither file is in the write set. The expected results are what 1.7.14 does; a different result on 1.7.16 is a behavior change to look at.

`packages/web/tests/security/auth-framework-route.test.ts`. I ran these inputs in a scratch copy of this file's setup:

| Gap | Input                                                                                                                                                     | Expected                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| C   | The request at `:51-65`, cookie included, but with `origin` set to the configured origin                                                                  | 401, not 403; no query                         |
| D   | The same request from `https://magazine.example.evil.test`, `https://sub.magazine.example`, `https://magazine.example:8443` and `http://magazine.example` | 403 `INVALID_ORIGIN`; no query                 |
| E1  | POST `request-password-reset` with an email and `redirectTo: '/owner/reset-password'`, no cookie; `mocks.query` resolves to `{ rows: [] }`                | 200                                            |
| E2  | The same with `redirectTo` set to `https://other.example/owner/reset-password`, then `//other.example/owner/reset-password`                               | 403 `INVALID_REDIRECT_URL`; no query           |
| F1  | POST `send-verification-email` with an email, no session                                                                                                  | 400 `VERIFICATION_EMAIL_NOT_ENABLED`; no query |
| F2  | GET `verify-email?token=junk`                                                                                                                             | 401 `INVALID_TOKEN`; no query                  |

`packages/web/src/server/database/owner-setup-integration.ts`. This needs PostgreSQL, so I measured the results with an in-memory store instead. B and H need an instance built from the full `options`, not the suite's `plugins: []` one:

| Gap | Input                                                                                                                                      | Expected                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| A   | Create the owner, delete the `owner_sessions` row, then call `getSession` with the same cookie; repeat with sign-out instead of the delete | `null` both times                                                                                                            |
| B1  | GET `passkey/generate-register-options` with a live session, with the row deleted, and with `created_at` 25 hours ago                      | 200, 401 `UNAUTHORIZED`, 403 `SESSION_NOT_FRESH`                                                                             |
| B2  | Get the options, delete the session row, then POST `passkey/verify-registration`                                                           | 401 `UNAUTHORIZED`; `owner_passkeys` stays empty                                                                             |
| G   | Stub the webhook environment and `fetch`, request a reset, open the captured link, set a new password, then reuse the token                | 302 to `/owner/reset-password` with a token; 200; no session rows left, and the old cookie gives `null`; 400 `INVALID_TOKEN` |
| H   | `getSession` with `returnHeaders: true` on a new session, then with `expires_at` set to 13 days from now                                   | No `Set-Cookie`; then exactly one, for the session token, and that session's `expires_at` moves to 14 days from now          |

If only one is added, C is the cheapest and guards the worst outcome, the owner being locked out.

## Checks run here (Node 24.18.0, old packages still installed)

- `tests/ci/security-hotfix.test.mjs`: 19 of 19 passed.
- Both TypeScript projects (`packages/web/tsconfig.json` and `tsconfig.test.json`, which includes `tests/e2e`) passed. They used the 1.7.14 types, so repeat them after the install.
- ESLint on the changed test and Prettier on all changed files passed.
- `check-runtime-contract.mjs` failed with five errors, all expected before step 6: the workspace, dependency-declaration, manifest-semantics and `security-hotfix.test.mjs` digests, and the lockfile's override map. It did not report the workspace override map, so `pnpm-workspace.yaml` and `config/runtime.json` agree.
- **Not run:** the dependency policy, the install, PostgreSQL, the full suites and Playwright. I also tried to hash the generated `.prose` CSS as a baseline, but this session's permissions refused the command, so that comparison is under step 7.

## Coordinator steps

**Step 6: lockfile, digests, install**

1. Regenerate `pnpm-lock.yaml`. Expect `better-auth` and the eight `@better-auth/*` packages now at 1.7.14 to be at 1.7.16, with no 1.7.14 copy left, plus only parse5 8.1.1 and postcss-selector-parser 7.1.8. Record here any change to `better-call`, `@better-auth/utils`, `@better-fetch/fetch`, `jose` or `kysely`, because sign-in depends on them.
2. Refresh **five** digests in `config/runtime.json`. The two template commits refreshed at most four; this change also edits a trusted test file:
   - `:109`, the `tests/ci/security-hotfix.test.mjs` entry under `trustedFileSha256`
   - `:297` `dependencyDeclarationsSha256`
   - `:298` `packageManifestSemanticsSha256`
   - `:299` `lockfileSha256`
   - `:300` `workspaceFileSha256`

**Step 7: gates and manual checks**

1. Run the dependency policy (expect zero advisories), the runtime contract with its test, both typechecks and the host gates. The unit suite covers parse5 through its jsdom tests.
2. In `pnpm test:content:integration`, watch `owner-setup-integration.ts:76-122`. It is the only test that creates an owner and reads the session back through the real library.
3. **Sign in by hand.** `node packages/web/scripts/lab-trial.mjs start` runs real Better Auth with PostgreSQL at `http://localhost:3200`. Set up the owner, sign out, sign in with the password, add a passkey, sign out, then sign in with the passkey. If a trial already holds data, sign in with its account rather than resetting it.
4. The trial does not cover two things. It blanks the recovery webhook (`lab-trial.mjs:211-212`), so recovery needs gap G or a preview deployment. It also runs with `NODE_ENV=test` (`:196`), where Better Auth can skip origin checks, so it does not replace gap C.
5. Confirm that the hosting environment does not set `BETTER_AUTH_TRUSTED_ORIGINS`.
6. Compare the `.prose` rules in the built CSS from main and from this branch. They should be identical, and no test asserts them. `@tailwindcss/typography` builds those selectors with postcss-selector-parser.

Playwright assertions to watch:

- `tests/e2e/owner-workspace.spec.ts:50-55` and `tests/e2e/reader-lab-tour.spec.ts:19-20`: the sign-in page loads with the new auth client and shows "Welcome back" and "Use a passkey". They do not sign in through Better Auth.
- `tests/e2e/reader-lab-tour.spec.ts:228-239`: with fixture mode off, the page still loads and local sign-in is refused with a 404 and no fixture cookie.
- `tests/e2e/reader.spec.ts:128-134`: reader pages do not overflow sideways and have no axe violations at 390 and 1440 pixels. This would show broken article styles.

## Observation (no change made)

"Add a passkey" says "Try again" for every failure (`account-actions.tsx:15-17`). When the owner signed in more than 24 hours ago, trying again never works; only signing in again does. This is already the case on 1.7.14.

## Coordinator: steps 6 and 7 (2026-12-24)

**Lockfile.** Regenerated with `pnpm install --lockfile-only`. The better-auth packages moved from 1.7.14 to 1.7.16 with no 1.7.14 copy left, parse5 to 8.1.1 and postcss-selector-parser to 7.1.8. Transitive: better-call 1.4.4 to 1.4.5, entities 8.0.0 to 9.0.0 (only parse5 uses it), and cssesc 3.0.0 is gone (only postcss-selector-parser used it). `@better-auth/utils`, `@better-fetch/fetch`, `jose` and `kysely` did not move. All five digests are refreshed.

**Real sign-in.** The hand check in step 7 was replaced by a script on a throwaway stack: its own PostgreSQL container, `next start` with `NODE_ENV=production` over local TLS, a Chromium virtual authenticator and a local recovery webhook. It does not touch the reader-lab trial.

| Run                                                                                  | Result                                                      |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Main (1.7.14)                                                                        | 34 of 34                                                    |
| This branch (1.7.16)                                                                 | 34 of 34, with the same status and error code at every step |
| Upgrade in place: setup and passkey on 1.7.14, then this branch on the same database | 36 of 36; the old session, password and passkey still work  |

It covers owner setup, password and passkey sign-in, adding a passkey, sign-out with the old cookie replayed, a deleted session, a 25-hour-old session (403 `SESSION_NOT_FRESH`), our own origin accepted, five foreign or look-alike origins refused, a foreign reset redirect refused, the whole recovery link including single use and session revocation, and sign-up staying closed. That answers gaps A, B1, C, D, E, G and part of H once, by hand. blog-zfei makes it permanent.

**Built CSS.** Identical bytes on main and on this branch, including all 126 `.prose` rules.

**Still open:** `BETTER_AUTH_TRUSTED_ORIGINS` must not be set on the host when the site is deployed. The passkey message for an old sign-in is blog-f1gc.

The first run had 28 and 30 checks. After the first review the script was tightened (it now requires a 200 from `get-session` and exact codes) and gained session renewal after 12 hours, saving a passkey with an old and with a revoked session, and the sign-in rate limit. All of B1, B2 and H are now covered by hand.

**Host gates on `1424398`** (Node 24.18.0): frozen install, security tests, dependency policy (0 advisories), typecheck, lint, format, runtime contract with its test, quality contract, unit 3275 of 3275, PostgreSQL integration 145 of 145, build, and browser 94 of 94.

## Reviews

Two independent reviews of `1424398`, neither by the author: Opus 5.6 in its own lane (blog-8qaz, 372 steps run on each version) and Mythos 5.2 reading both library versions. Both say PASS. Each finding and its answer:

| Finding                                                                                                                                                     | Answer                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reproduced: when "Add a passkey" is refused because the sign-in is over 24 hours old, 1.7.16 extends the session row but no longer sends the renewed cookie | Accepted. At worst the owner is asked to sign in again up to 14 days earlier than before, which works at once. Nothing is loosened. It needs that click to be the first request after renewal falls due. |
| Reproduced: a passkey registration that fails verification returns 400, was 500                                                                             | Accepted. Same code and message, nothing stored.                                                                                                                                                         |
| Reproduced: auth routes accept only the exact `application/json` content type                                                                               | Accepted. Every request from our interface sends it.                                                                                                                                                     |
| The parse5 override starts at 8.0.0, the advisory at 7.0.0                                                                                                  | Accepted. No 7.x copy exists, an override should not pull 7.x across a major, and the audit gate would fail visibly if one appeared.                                                                     |
| Digests and gate results were not recorded here                                                                                                             | Fixed above. The Opus review also matched all five digests to the committed bytes.                                                                                                                       |

Older weaknesses the Opus review found, on both versions, now filed: a shared sign-in limit when the client address is missing (blog-0046.14, before deployment), sign-out that reports success when the delete fails (blog-hmwv), the sign-in button that stays disabled after a network drop (blog-tjq7), and the cookie that is not renewed by page loads (blog-u7s4).
