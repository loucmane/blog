# Deploy the magazine on Node or in a container

The fallback runs Next.js on Node 24.18.0 with standard PostgreSQL and S3-compatible storage. Use the [central environment table](reader-lab-preview.md#complete-environment-table) to configure the app, database and media store. Supply runtime secrets through the host's secret manager. Keep any runtime environment file outside the checkout and restrict who can read it. Use the canonical HTTPS origin for owner authentication and public links.

## Build the image

From a clean checkout of the reviewed commit, build with Docker BuildKit. The build uses the workspace-pinned pnpm through Corepack and a frozen lockfile. The `REVISION` build argument contains the full source commit. The image records it as the OCI revision label and serves it at `/build-revision.txt`.

```sh
revision=$(git rev-parse HEAD)
image="magazine:$revision"
docker build --build-arg REVISION="$revision" --tag "$image" .
```

The build checks the filtered context for local configuration, credential filenames, symlinks and generated worktree files. It takes no application secrets. Keep the approved tag immutable and record the image digest when one is available. Retain the last known-good image for rollback.

## Migrate and start

Use an approved deployment environment with a reachable PostgreSQL database and S3 bucket. Create or verify the backup and review the migration and schema compatibility first. See the [backup and restore procedure](backup-restore.md). Use the same image for the database migration and the application. In the examples, replace the network and environment-file paths with the values provisioned on the host.

Run the existing migration command in a one-off container. Inject the migration role's connection via the migration environment file. First inspect the pending migration IDs, then apply the reviewed set and repeat the dry run to verify zero pending migrations.

```sh
docker run --rm --read-only --network magazine \
  --env-file /secure/path/migration.env "$image" node scripts/migrate.mjs

docker run --rm --read-only --network magazine \
  --env-file /secure/path/migration.env "$image" \
  node scripts/migrate.mjs --apply --environment production
```

The image uses a production Node runtime, so its migration command requires the explicit `--environment production` flag on apply. The same guard applies when rehearsing this image with an isolated database. Confirm the database target before applying.

Start the application separately. The image starts Next.js as the `node` user. Use a read-only container filesystem and mount `/tmp` as writable tmpfs for Next's disposable cache. Terminate HTTPS at the host proxy and bind the app port to loopback if the proxy runs on that host. When the proxy runs on another host, the application's port must accept connections only from that proxy, for example with a firewall rule or a private network that nothing else can reach: a client that reaches the application directly can name any address in the headers below. The proxy must [set the client address headers](#set-the-client-address-at-the-proxy) on every request.

```sh
docker run --detach --name magazine --read-only --network magazine \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777 \
  --publish 127.0.0.1:3000:3000 \
  --env-file /secure/path/application.env "$image"
```

The image health check calls `/api/health`. Before directing traffic, check the same endpoint through the proxy, verify the revision file against the release, and verify published content, RSS, sitemap, owner access and the scheduler using the settings for that environment.

### Set the client address at the proxy

The application's abuse limits count requests per client network: subscription requests, rejected preview requests and rejected internal credentials ([authorization and rate limits](../security/authorization-and-rate-limits.md)). They read that network from `X-Real-IP`, or else from the first `X-Forwarded-For` entry, and trust whatever arrives. Vercel sets both headers itself. In front of this container or Node server, the proxy must set them; otherwise a client can name any address in them, and so start a fresh allowance with every request or spend another network's.

So on every request, the proxy must replace both headers, so that nothing the client sent in them reaches the application: `X-Real-IP` becomes the address of the client connected to the proxy, and `X-Forwarded-For` that same address alone. Never append to the client's `X-Forwarded-For`.

In nginx, `proxy_set_header` replaces the client's header of the same name. Put both lines in every block that holds a `proxy_pass`: a block with any `proxy_set_header` of its own inherits none from the blocks around it.

```nginx
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $remote_addr;
```

Do not use `$proxy_add_x_forwarded_for`: it appends to the client's value, and the application reads the first entry. Other proxies need the same effect: replace, never append. Caddy, for example, replaces `X-Forwarded-For` by default but passes the client's `X-Real-IP` through, so its `reverse_proxy` needs `header_up X-Real-IP {remote_host}`. If a CDN or load balancer sits in front of the proxy, the connected client is that hop: take the client address from the header it sets, and only on requests that come from its own addresses.

**Check the proxy's configuration** whenever it changes, including each switch of its upstream. This check is the gate:

- the effective configuration sets `X-Real-IP` and `X-Forwarded-For` to the connected client's address, replacing any client value, on **every** route that reaches the application;
- when the proxy runs on another host, the application's port accepts connections only from it (see above);
- every serving proxy instance has loaded that configuration. A configuration file that passes inspection proves nothing while an earlier one is still running.

Read the effective configuration, not only the file you edited. For nginx, start from the serving master, inside the proxy's container if it runs in one: find its PID (from the PID file its service unit names, or the `nginx: master process` line of procps `ps -o pid=,args= -C nginx`), its binary (`/proc/<pid>/exe`) and its arguments. Take the exact arguments from the service's launch definition (the unit's `ExecStart` or the container's command), and use the `ps` line only to check that the master runs with them: nginx writes its `nginx: master process` title over its own command line, so neither `ps` nor `/proc/<pid>/cmdline` keeps the boundaries of a multi-word `-g` value. A service can start the master with `-c`, `-p` or `-g` options, and a plain `nginx -T` then reads the default configuration instead. So run that binary with the same arguments plus `-T` in the master's root, mount namespace and working directory (`/proc/<pid>/cwd`), for example with util-linux `nsenter --target <pid> --root --mount --wd` or inside its container, and run each nginx command below the same way: from another directory, a relative `-p` or `-c` can name other files, unless you first make it absolute as the master resolved it. The `-T` run prints every configuration file it reads: find each `proxy_pass` to the application and its two `proxy_set_header` lines. For Caddy, `caddy adapt` prints its `reverse_proxy` handlers with their `header_up`.

Then confirm that it is the configuration in service. For nginx, run the same binary and arguments with `-t`, and reload that master only after it passes: send `SIGHUP` to its PID (`kill -HUP <pid>`), or use the service manager's reload once you have checked that the unit's `MainPID` is that master and that the reload signals it. Check that the master's error log (at `notice` level, not the default `error`) shows a `reconfiguring` notice from that PID after the signal and no failed reload after it, that a second run of the same `-T` command prints what you inspected, and that every worker process is a child of that master's PID and started after the signal (procps `ps -o ppid=,lstart=,args= -C nginx`). Workers older than the reload still run the previous configuration. Two matching `-T` dumps prove nothing if a writer could change the files between them, so keep the configuration and its includes unchanged from the first `-T` until these checks pass: hold off other deploys and configuration writers for that window. For Caddy, read the live configuration from its admin interface on the proxy host (by default `curl --silent http://localhost:2019/config/`) and find the same `header_up`. `caddy reload` itself uses that interface, so where the interface is off, the gate stays closed until you verify, through an available management path, that Caddy loaded exactly the inspected configuration and that nothing has changed it since. For example, restart Caddy through the service manager after checking that the unit's command line loads exactly the file you adapted and has no `--resume` (which loads the last autosaved configuration instead of the `--config` file), or enable the admin interface on localhost for the check. For a restart, the service must render what you inspected: a Caddyfile's environment variables (`{$NAME}`) can adapt differently in your shell, so adapt it with the service's own environment or have the service load the adapted JSON you inspected, and keep the service's files and environment unchanged until the check is done. Do the same on every proxy instance that serves the canonical name. If you cannot establish the configuration in service, do not promote. Record the result with the release.

**A probe through the proxy** can support that reading, but it cannot prove it. A request alone cannot see which component answered, or whether the application counted it. Send eleven subscription requests through the proxy, each naming a different forged address, from a network that has not used the form in the last ten minutes, while the proxy sends to a single application process. The form allows ten requests per network in ten minutes and counts each request before it reads the body. It refuses the empty body below with `400`, so nothing is written and no email is sent. A counted-out network gets `429` with the body `{"error":"Too many requests. Wait a few minutes, then try again."}`. Set `site` to the canonical HTTPS origin, which is the application's `MAGAZINE_RUNTIME_SITE_URL`; the form refuses any other `Origin`. Each line prints the response body, then the status:

```sh
site='https://<canonical-host>'
for n in 1 2 3 4 5 6 7 8 9 10 11; do
  curl --silent --write-out ' %{http_code}\n' --request POST \
    --header "Origin: $site" --header 'Content-Type: application/json' \
    --header "X-Real-IP: 198.51.100.$n" --header "X-Forwarded-For: 198.51.100.$n" \
    --data '{}' "$site/api/subscriptions"
done
```

Read it as follows:

- **Ten `400` lines, then a `429` line with the application's body above:** consistent with the configuration check. It is not proof that every route behaves the same.
- **Eleven `400` lines, each with the application's body `{"error":"The subscription request is not valid."}`, all within ten minutes:** a definite failure. The application took each forged address for the client's, or it received no usable address and counted nothing. Correct the proxy and check again. Eleven `400`s with any other body are inconclusive.
- **A `429` with any other body, or a `429` before the eleventh line:** inconclusive. Another component answered, or your network had already used the form. Rely on the configuration check, or wait ten minutes and probe again.
- **`403`:** `site` is not the application's origin.
- **`503`:** subscriptions have no database.

A probe never overrides the configuration check. A configuration that does not replace both headers on every route fails, whatever the probe prints. A request from a second network cannot settle whether the proxy uses one bucket for everyone either: that bucket may already have expired (the `Retry-After` value is rounded up), and a route that drops the headers also answers `400`. Only the configuration settles it.

## Run the local portability smoke

Use Docker on the local host with the repository's disposable Compose fixtures. Run this separately from content integration because the fixtures use the same loopback service ports. Use a fresh `blog-container-smoke` Compose project with synthetic data. The smoke applies migrations, prepares the S3 fixture bucket, starts the image read-only, and seeds North House through the local app. It removes its own containers and reports each check without printing Docker subprocess logs or configured values.

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-container-smoke up --detach --wait postgres s3-primary

node packages/web/scripts/container-smoke.mjs "$image" "$revision"

docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-container-smoke down --volumes
```

The last command removes the disposable database and S3 volumes. Run it even if the smoke exits with a failure. Keep the image ID, source commit and smoke summary with the acceptance evidence.

## Run directly on Node

On a separate host using the pinned Node version, use a clean release checkout with Corepack available. Build before injecting runtime secrets, run the separate migration command with the reviewed database target, and start Next.js under the service manager with runtime configuration from the central table.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
node packages/web/scripts/migrate.mjs
node packages/web/scripts/migrate.mjs --apply --environment production
corepack pnpm --filter web start --hostname 127.0.0.1 --port 3000
```

## Roll back an image

Confirm the previous release is compatible with the current schema. Start the last known-good image by its retained immutable tag or digest with the same runtime configuration and read-only settings. Verify its health and revision and rerun the reader, owner and scheduler checks before shifting traffic. A database recovery uses the verified restore or forward-repair procedure in the [backup and restore runbook](backup-restore.md); the [migration rollback runbook](runbooks/migration-rollback.md) gives each migration's decision.

## Remaining managed-host checks

The local smoke covers the Node/container entry point with synthetic PostgreSQL and S3 services. The [target platform acceptance](target-platform.md#acceptance-evidence) also calls for the protected managed preview and a production-like deployment, isolated environment and media verification, scheduler timing and failure evidence, the cost envelope and a rollback rehearsal. Record managed-host smoke and recovery evidence against the exact reviewed revision before promotion.
