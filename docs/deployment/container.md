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

Start the application separately. The image starts Next.js as the `node` user. Use a read-only container filesystem and mount `/tmp` as writable tmpfs for Next's disposable cache. Terminate HTTPS at the host proxy and bind the app port to loopback if the proxy runs on that host. The proxy must [set the client address headers](#set-the-client-address-at-the-proxy) on every request.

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

**Check the proxy** whenever its configuration changes, including each switch of its upstream. Send eleven subscription requests through it, each naming a different forged address. The form allows ten requests per network in ten minutes and counts each request before it reads the body. It refuses the empty body below with `400`, so nothing is written and no email is sent. Each application process counts on its own, so check while the proxy sends to a single one. Set `site` to the canonical HTTPS origin, which is the application's `MAGAZINE_RUNTIME_SITE_URL`; the form refuses any other `Origin`.

```sh
site='https://<canonical-host>'
for n in 1 2 3 4 5 6 7 8 9 10 11; do
  curl --silent --output /dev/null --write-out '%{http_code}\n' --request POST \
    --header "Origin: $site" --header 'Content-Type: application/json' \
    --header "X-Real-IP: 198.51.100.$n" --header "X-Forwarded-For: 198.51.100.$n" \
    --data '{}' "$site/api/subscriptions"
done
```

**Pass:** the last line is `429`: the application counted all eleven requests against one network, not against the forged addresses. The lines before it are `400`, the answer to an empty body, unless your network had already spent part of its allowance. Your network then cannot use the form for up to ten minutes. To confirm that the network counted is yours and not one the proxy names for every client, run the same commands within those ten minutes from another network, such as a laptop on a phone's mobile data. Its first line must be `400` again; a `429` there means every client shares one allowance.

**Fail:** eleven `400` lines mean the application took each forged address for the client's. Correct the proxy and check again. `403` means `site` is not the application's origin, and `503` means subscriptions have no database.

The check cannot show whether the proxy also replaced `X-Forwarded-For`: the application reads that header only when `X-Real-IP` names no address. Confirm that line in the proxy's configuration.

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
