---
classification: internal
bead: blog-ej4b
---

# Proxy gate binding worklog

## 2026-12-06 — why and route

- Source: the last blog-ewmr review, blog-zyzd (`/home/loucmane/scratch/blog-ewmr/review-r4.md`). On 2026-12-05 the operator shipped blog-ewmr as is and filed the rest here.
  - P2: an unqualified `nginx -T` or `nginx -t` reads the default configuration, while the service may start the serving master with `-c`, `-p` or `-g`. A service-manager reload then reloads that other configuration, with a clean log and fresh workers. So the gate could inspect and test one configuration while another serves.
  - Follow-up: `caddy reload` uses the admin API, so "confirm that `caddy reload` of exactly the inspected file exited 0" cannot work where the admin interface is off.
- Lane: Claude implementation worker, branch `codex/blog-ej4b-proxy-gate-bind-the-nginx-and-caddy-checks-to-the-serving-in`, base main `7f5b8c2`. Docs only. Nothing is committed or pushed.

## 2026-12-06 — change (done, uncommitted)

`docs/deployment/container.md`, "Check the proxy's configuration". Only the two paragraphs at `:66` and `:68` changed. The gate list (`:60-64`) and the probe text (`:70-90`) are unchanged; nothing in them contradicts the change.

### `:66`, reading the configuration

- "Read the effective configuration, not only the file you edited." This sentence is unchanged; only its colon became a full stop.
- "For nginx, start from the serving master, inside the proxy's container if it runs in one: find its PID …, its binary (`/proc/<pid>/exe`) and its arguments."
  - This names the instance whose configuration counts.
  - nginx titles its master `nginx: master process <command line>`, so the `ps -o pid=,args= -C nginx` line shows the arguments it started with. The PID file the unit names is the other way in.
  - `/proc/<pid>/exe` names the binary actually running, even when the master line shows a bare `nginx` resolved through `PATH`. Another binary has its own compiled default configuration path.
  - The container clause closes the same gap from another side. Seen from the host, a containerised master's arguments name paths inside its container, so a host-side run would read the host's files.
- "A service can start the master with `-c`, `-p` or `-g` options, and a plain `nginx -T` then reads the default configuration instead." This states the gap, so the operator knows why the plain command is not enough.
- "So run that binary with the same arguments plus `-T`." This is the binding: the same binary and the same options resolve the same configuration file and include tree that the master re-reads on reload. It says "the same arguments" rather than listing `-c`, `-p` and `-g`, so that anything else on the master's command line, such as `-e`, is carried too.
- The `proxy_pass` and `proxy_set_header` instruction and the `caddy adapt` sentence are unchanged.

### `:68`, confirming it is in service

- "For nginx, run the same binary and arguments with `-t`, and reload that master only after it passes, through its service manager or with the same binary and arguments plus `-s reload`."
  - This binds the test to the master, as the brief asks.
  - It also replaces the old unqualified `nginx -s reload`. `-s` finds the master through the `pid` path of the configuration it parses, so an unqualified one can signal a different master, or fail to find one.
- "Check that the master's error log shows no failed reload after that moment, that a second run of the same `-T` command prints what you inspected, and that every worker process is a child of that master's PID and started after the reload (`ps -o ppid=,lstart=,args= -C nginx`)."
  - "The master's error log": the log that master writes, which its own configuration or `-e` names. That is not always the default path.
  - "A second run of the same `-T` command": the reload reads the files as they are at that moment. The same dump before and after it shows that the master loaded the files that were inspected. This answers r4's "verify the same files were loaded by that master". Without it, an edit between the dump and the reload would go unseen.
  - "A child of that master's PID": this ties the fresh workers to the inspected master, as the brief asks. Fresh workers of another master no longer count, whether that master is another instance or the target of a service reload that went elsewhere. If the reload failed, the master keeps its old workers, and the `lstart` part fails.
- "`caddy reload` itself uses that interface, so where the interface is off, the gate stays closed until you verify, through an available management path, that Caddy loaded exactly the inspected configuration and that nothing has changed it since."
  - This replaces the fallback that could not work.
  - Caddy's documentation for `caddy reload` says it works through the admin API, so the admin endpoint must not be disabled.
  - As the brief asks, the sentence states the requirement, not a command.
- "For example, restart Caddy through the service manager after checking that the unit's command line loads exactly the file you adapted, or enable the admin interface on localhost for the check."
  - These are the brief's two examples.
  - The restart example ties the file passed to `caddy adapt` to the serving instance through its unit's command line. That is the binding the nginx text gets from the master's arguments.
- The live-configuration sentence, "Do the same on every proxy instance…", "If you cannot establish…, do not promote" and "Record the result with the release" are unchanged.

### `docs/deployment/runbooks/deployment.md`

Unchanged. Step 8 (`:236`) links to the requirement and its check and says to run the check after the switch. It does not restate the nginx or Caddy steps, so there is no wording to match.

## Choices for the reviewer

- `-t` is kept, although `-T` also tests. The brief and the old text both name it, and it is the test right before the reload.
- These go slightly past the brief's letter, but each closes the same "inspect one, serve another" gap. Drop any of them if unwanted:
  - the container clause;
  - the second `-T` run;
  - the bound `-s reload`;
  - `/proc/<pid>/exe`.
- Proxy behaviour relied on, from the proxies' documentation; neither proxy was run in this sandbox:
  - nginx: `-T` is `-t` plus a dump of the configuration files. `-c`, `-p` and `-g` select the configuration file, prefix and global directives. The master's process title carries its command line. `-s` signals the PID from the `pid` file its parsed configuration names. Workers are children of the master.
  - Caddy: `caddy reload` uses the admin API.

## Check results

| Check                                                                                                     | Result |
| --------------------------------------------------------------------------------------------------------- | ------ |
| `prettier --check docs/deployment/container.md docs/worklog/blog-ej4b.md` (Node 24.18.0 by absolute path) | pass   |
| `git diff --check`                                                                                        | clean  |

- Not run: the docs test suite (the brief asks only for prettier), and any live nginx or Caddy instance. No proxy is provisioned, and the sandbox has none.

## Sandbox notes

- The untracked dotfiles at the worktree root and the untracked `.claude/*` entries were there before this lane. They are sandbox artifacts, not lane changes, and must not be committed.

## Fix round 1 — 2026-12-06

Source: Codex review blog-bs18 (`/home/loucmane/scratch/blog-ej4b/review-r1.md`), HOLD on `238c431`. Only the two paragraphs at `docs/deployment/container.md:66` and `:68` changed, by one sentence per finding. Uncommitted.

- Finding 1, relative paths and the master's context (`docs/deployment/container.md:66`): the `-T` command, and each nginx command after it, runs inside the master's container or mount namespace and from its working directory (`/proc/<pid>/cwd`), or with a relative `-p` or `-c` first made absolute as the master resolved it. A new sentence takes the exact arguments from the launch definition (the unit's `ExecStart` or the container's command), not from the flattened `ps` line.
- Finding 2, configuration changing during the check (`docs/deployment/container.md:68`): two matching `-T` dumps prove nothing if a writer could change the files between them, so the configuration and its includes stay unchanged from the first `-T` until the checks pass, with other deploys and configuration writers held off.
- Finding 3, Caddy rendering context (`docs/deployment/container.md:68`): for a restart, the service must render what was inspected. Adapt with the service's own environment, or have the service load the adapted JSON that was inspected, and keep its files and environment unchanged until the check is done.
- Follow-ups (`docs/deployment/container.md:66` and `:68`): both `ps` examples name procps, and `-T` is described as printing every configuration file it reads. The launch-definition sentence covers the argument-boundary follow-up.
- Deviation from the brief, for the reviewer: the brief offered `/proc/<pid>/cmdline` as a source that keeps argument boundaries. On Linux, nginx writes its `nginx: master process …` title over its own argv memory, and that memory is what `/proc/<pid>/cmdline` returns and `ps -o args` prints, so it loses the same boundaries. The text says so. Instead, the launch-definition arguments are checked against the `ps` line, so they still bind to the running master; a unit edited without a restart would otherwise go unseen. Drop that check if unwanted.
- Behaviour relied on, from the proxies' documentation and source; neither proxy was run: nginx resolves a relative `-c` against its prefix and a relative prefix against its working directory. Caddy substitutes `{$NAME}` environment variables when it adapts a Caddyfile.
- Checks: `prettier --check docs/deployment/container.md docs/worklog/blog-ej4b.md` (Node 24.18.0 by absolute path) passes; `git diff --check` is clean. `docs/deployment/runbooks/deployment.md` is unchanged.

## Fix round 2 — 2026-12-06

Source: Codex review blog-ewxi (`/home/loucmane/scratch/blog-ej4b/review-r2.md`), HOLD on `0031ce2`. Only the two paragraphs at `docs/deployment/container.md:66` and `:68` changed, by a few words or one sentence per point. Uncommitted.

- Finding 1, the master's root (`docs/deployment/container.md:66`): the nginx commands run in the master's root, mount namespace and working directory, for example with util-linux `nsenter --target <pid> --root --mount --wd` or inside its container. A unit with systemd's `RootDirectory=` or `RootImage=` gives the master its own root, so after joining only its mount namespace and working directory, both `-T` dumps could agree on files the master does not read.
- Finding 2, the reload target (`docs/deployment/container.md:68`): the reload sends `SIGHUP` to the identified master's PID (`kill -HUP <pid>`), or uses the service manager's reload once the unit's `MainPID` is that master and the reload signals it. `-s reload` is no longer offered: it signals the PID in the `pid` file that the new configuration names, which can be another master's.
- Finding 2, evidence that the reload applied (`docs/deployment/container.md:68`): the master's error log must show a `reconfiguring` notice from that PID after the signal and no failed reload after it, and every worker must be a child of that PID started after the signal. A worker respawned with the old configuration no longer passes on its own: a respawn logs no `reconfiguring` notice.
- Caddy follow-up (`docs/deployment/container.md:68`): the restart example also checks that the unit's command line has no `--resume`, which loads the last autosaved configuration instead of the `--config` file.
- Choices for the reviewer, each a few words past the brief; drop any if unwanted:
  - "and that the reload signals it": a unit's reload command can itself run `nginx -s reload` or read a PID file, so a matching `MainPID` does not settle the target. The `reconfiguring` check would still catch a reload that went elsewhere.
  - "from that PID": several masters can write one error log, and nginx starts each line with the writing process's `PID#TID`.
  - "at `notice` level, not the default `error`": nginx logs `reconfiguring` at `notice`, which the default `error` level drops. The notice goes to the error log of the configuration running before the signal. If that log drops notices, the check fails closed, and a later reload is needed once it records them.
  - The reason for dropping `-s reload` is recorded here, not in the doc, to keep the reload change to the brief's two sentences.
- Behaviour relied on, and how it was checked:
  - nsenter, from the installed util-linux 2.39.3 man page (`/usr/share/man/man1/nsenter.1.gz`) and its bash completion: `--target <pid>` supplies `/proc/<pid>/root` and `/proc/<pid>/cwd`. `--root[=directory]` and `--wd[=directory]` take an optional argument and, without one, use the target's root and working directory; a bare `--mount` enters the target's mount namespace. A directory argument would have to be attached with `=`. `nsenter` itself is outside this worker's command allowlist and was not run.
  - nginx, from its source as known. It was not run, and the sandbox refused the download of its source (`raw.githubusercontent.com`), so the source was not re-read. On `SIGHUP` the master logs `reconfiguring` at `notice`, then re-reads the configuration. If that fails, it logs the error and keeps its old workers; otherwise it starts new workers and shuts the old ones down gracefully. A worker that dies is respawned with the master's current configuration. `-s` takes its target from the `pid` file of the configuration it parses.
  - Caddy, from its command-line documentation, which the review cites (not re-read here): `caddy run --resume` uses the last autosaved configuration, overriding `--config`.
- Checks: `prettier --check docs/deployment/container.md docs/worklog/blog-ej4b.md` (Prettier 3.9.5 from this worktree, Node 24.18.0 by absolute path) passes; `git diff --check` is clean. `docs/deployment/runbooks/deployment.md` is unchanged.
