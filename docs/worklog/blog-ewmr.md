---
classification: internal
bead: blog-ewmr
---

# Proxy client address requirement worklog

## 2026-12-05 — why and route

- Source: Codex audit blog-n93l, non-blocking follow-up 1. `packages/web/src/server/security/rate-limit.ts:119` (`requestNetwork`) trusts `x-real-ip`, else the first `x-forwarded-for` entry. The auditor got a fresh preview allowance by changing `x-real-ip`. The trust is stated in the code comment (`rate-limit.ts:112-118`) and in `docs/security/authorization-and-rate-limits.md:96-99`, but the deployment runbooks did not require it.
- Lane: Claude implementation worker, branch `codex/blog-ewmr-container-runbook-require-the-proxy-to-overwrite-forwarded-i`, base main `dd4fa16`. Docs only. Nothing is committed or pushed.

## 2026-12-05 — change (done, uncommitted)

- `docs/deployment/container.md:34`: after "Terminate HTTPS at the host proxy…", one sentence says the proxy must set the client address headers, and links to the new subsection.
- `docs/deployment/container.md:45-76`: new `### Set the client address at the proxy` at the end of "Migrate and start". It covers:
  - `:47`: why. The subscription, rejected-preview and rejected-internal-credential limits count per network, read from these headers. A client that sets them itself could take a fresh allowance on every request, or spend another network's.
  - `:49`: the requirement. On every request the proxy replaces both headers, so nothing the client sent in them reaches the app. `X-Real-IP` becomes the connected client's address and `X-Forwarded-For` that address alone. Never append.
  - `:51-56`: the nginx example in an `nginx` fence: `proxy_set_header X-Real-IP $remote_addr;` and `proxy_set_header X-Forwarded-For $remote_addr;`. Plus nginx's inheritance rule: a block with any `proxy_set_header` of its own inherits none.
  - `:58`: no `$proxy_add_x_forwarded_for`; other proxies must replace, not append. Caddy passes the client's `X-Real-IP` through, so it needs `header_up X-Real-IP {remote_host}`. Also a CDN/load balancer caveat.
  - `:60-70`: the check. Eleven `POST /api/subscriptions` requests through the proxy, each forging a different `198.51.100.n` in both headers, with the site's `Origin` and an empty JSON body.
  - `:72`: pass. The last line is `429`. Then repeat from a second network within ten minutes: its first line must be `400`.
  - `:74`: fail. Eleven `400`s. `403` means a wrong `site`, `503` means no database.
  - `:76`: the honest limit. The check cannot see whether `X-Forwarded-For` was replaced, because the app reads it only when `X-Real-IP` names no address. Inspect the configuration for it.
- `docs/deployment/runbooks/deployment.md:236`: step 8, "Container or Node" bullet. A one-sentence pointer to the requirement and its check, and an instruction to run the check after the switch.
- `docs/deployment/runbooks/deployment.md:5`: `Updated` bumped to 2026-12-05, as earlier runbook changes did.

## Why this check

- No existing log line or header shows the client network. `server/observability/request.ts` records no address, and the security doc says the limits log none. The limiter's `429` is the only signal the operator can see without new code.
- The check uses the subscription intake's per-network limit rather than preview-enable:
  - The subscription limit is 10 per 10 minutes (`server/subscriptions/rate-limit.ts:14`); preview-enable is 120 (`server/security/rate-limit.ts:133`). That is 11 requests instead of 121, with no credential.
  - Both use the same `requestNetwork` (re-exported at `subscriptions/rate-limit.ts:7`).
  - In `server/subscriptions/requests.ts`, the network is counted at `:111-113`. That is after the `Origin` check (`:97-105`) and the content type check (`:106-109`), and before the body is read (`:115`).
  - `{}` fails the strict schema (`:27-33`) and gets `400` at `:124`, before the address limit (`:133`) and the service. Nothing is written and no email is sent.
  - The existing unit test `requests.test.ts:278` ("counts every request against its network before reading it") covers that order. It was not run here, because the brief allows only the docs suite.
- Why the second network: Next.js sets `x-forwarded-for` from the socket address when the header is missing (`packages/web/node_modules/next/dist/server/base-server.js:604`, `??=`).
  - A proxy that strips both headers but sets neither would therefore pass the forged-address part, with every client counted as the proxy's own address. So would a proxy that sets a constant.
  - In both cases a second network's first request answers `429` instead of `400`.
- Side effect, stated in the doc: after a pass, the operator's own network cannot use the subscription form for up to ten minutes. The limiter is per process (`authorization-and-rate-limits.md:89-94`), so the doc says to check while the proxy sends to a single process.

## Reading of the brief

- "No `$` inside double quotes in shell blocks": I took this to mean no literal `$` meant for nginx inside a shell block. The nginx lines are in an `nginx` fence. The new `sh` block uses `"$site"` and `"…$n"` only for shell expansion, as existing runbook blocks do (`"$revision"`, `"$host$route"`).
- "Near line 34": the requirement is a subsection at line 45, linked from line 34. That keeps the `docker run` block next to the paragraph that introduces it.
- The nginx and Caddy statements come from those proxies' documented behavior:
  - nginx: `proxy_set_header` replaces the client's header of the same name; the inheritance rule; `$proxy_add_x_forwarded_for` appends.
  - Caddy v2 `reverse_proxy` by default passes incoming headers through, except that it sets `X-Forwarded-For/-Proto/-Host` and ignores incoming `X-Forwarded-*` from untrusted peers.
  - Neither proxy was run in this sandbox. The reviewer should confirm the Caddy sentence, or drop it if unwanted.

## Check results

| Check | Result |
| --- | --- |
| `node node_modules/vitest/vitest.mjs run --maxWorkers=2 packages/web/tests/docs` (Node 24.18.0 by absolute path) | passed: 2 files, 29 tests |
| New `sh` block from `container.md:63-69`, copied to a scratch file: `sh -n`, `bash -n`, `zsh -n` | all exit 0 |

- `container.md` is outside the runbook shell-block scan, which reads only `docs/deployment/runbooks/*.md`. By inspection the new block follows its rules anyway:
  - the placeholder is inside single quotes;
  - there is no `!`;
  - no variable name is one zsh reserves;
  - it uses POSIX syntax only.
- Not run: the check itself, against a live proxy and application. No ingress is provisioned, and the sandbox has none.

## Sandbox notes

- The untracked dotfiles at the worktree root and the untracked `.claude/*` entries were present before this lane. They are sandbox artifacts, not lane changes, and must not be committed.

## 2026-12-05 — coordinator review

- **Claims checked against main:**
  - the subscription network limit is 10 per 10 minutes (`subscriptions/rate-limit.ts:14`);
  - a request is counted after the Origin and content-type checks and before the body is read (`requests.ts:110-113`);
  - an empty `{}` body fails the schema with `400` (`requests.ts:121-123`).

  So the eleven-request check shows `429` on the last line exactly when the proxy replaces `X-Real-IP`.
- **Tests:** docs tests passed 29 on one worker. Docs only, so no other gate applies.

## 2026-12-05 — review round 1 fix (coordinator)

The Codex review of `398f3f3` (blog-mcnj) said HOLD on two P2s, both fixed in `container.md`:

- **A shared bucket could pass the check.** The second-network test could run after a shared bucket expired, and an earlier-used bucket was accepted. Eleven `400`s also happen when the proxy sends no usable address.
  - Pass is now exactly ten `400`s, then the application's `429` with a `Retry-After` value.
  - Part two sends one request from a different public network while that window is still running, and must get `400`.
  - The page lists the failing and inconclusive outcomes, including a `429` without `Retry-After`, which comes from something other than the application.
- **Remote proxy:** when the proxy runs on another host, the application's port must accept connections only from that proxy, because a direct client can name any address.
- **Tests:** the docs tests passed 29, and the shell blocks parse under bash.

## 2026-12-05 — review round 2 fix (coordinator)

The delta review of `0a269f9` (blog-7a6c) said HOLD on two P2s. A probe made only of requests cannot attribute counting:
- a CDN can answer its own `429` with `Retry-After`;
- a second network's `400` can come from an expired bucket (`Retry-After` is rounded up) or from a route that drops the headers.

**The change:** the check no longer presents the probe as proof.
- **The gate is the effective proxy configuration:** `nginx -T` or `caddy adapt` must show both headers replaced on every route to the application, plus the backend restriction for a remote proxy.
- **The probe is supporting evidence:**
  - ten `400`s, then a `429` with the application's own body, is "consistent with" the configuration check;
  - eleven `400`s is a definite failure;
  - any other `429` is inconclusive;
  - the second-network step is replaced by a note on why it cannot settle a shared bucket.

**Tests:** the docs tests passed 29, and the shell block parses.

## 2026-12-05 — review round 3 fix (coordinator; last review by operator decision)

The delta review of `5936e6c` (blog-9hpj) said HOLD: `nginx -T` and `caddy adapt` read the files on disk, not the configuration the serving proxy loaded. After a failed reload, old workers could still pass forged headers. The operator chose "small fix, last review"; if it holds again, it ships as is with a follow-up.

- **The change:** the gate has a third item, every serving proxy instance has loaded that configuration.
  - For nginx: `nginx -t`, then a reload; the error log shows no failed reload after it, and every worker started after it (`ps -o lstart=,args= -C nginx`).
  - For Caddy: the live configuration from the admin interface, or `caddy reload` of exactly the inspected file with no change since.
  - The same on every instance serving the canonical name. If the configuration in service cannot be established, do not promote.
- **Probe follow-up applied:** eleven `400`s count as a definite failure only with the application's own `400` body, all within ten minutes. Any other body is inconclusive.
- **Tests:** the docs tests passed 29.
