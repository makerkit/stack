# Packed consumer proofs

These demos install the packed `@makerkit/files` tarball in a directory outside the workspace
and exercise it against PostgreSQL, an S3-compatible store and a browser.

Run these commands on a local machine with Node 24, the Stack workspace version of pnpm, and Docker.
The PostgreSQL URL must point to a disposable database.

| File                 | Script              | What it does                                                             |
| -------------------- | ------------------- | ------------------------------------------------------------------------ |
| `database.mjs`       | none                | Builds the service, the demo tables and the claim and download helpers   |
| `lifecycle.test.mjs` | `pnpm test`         | Lifecycle suite on real PostgreSQL with a controllable storage stand-in  |
| `bootstrap-s3.mjs`   | none                | Creates the local bucket and its CORS rule                               |
| `server.mjs`         | `pnpm start`        | Upload endpoints, the verification worker and record-authorized download |
| `upload.mjs`         | `pnpm build`        | Browser client, bundled by Vite with `index.html`                        |
| `browser-check.mjs`  | `pnpm test:browser` | Playwright check of an interrupted and resumed upload                    |
| `import-check.mjs`   | `pnpm test:import`  | CSV upload fed to Imports. It does not run today, see below              |

## Build and install

From `libraries/files` in the Stack checkout:

```sh
pnpm install --frozen-lockfile
pnpm build:library
pack_dir=$(mktemp -d)
demo_dir=$(mktemp -d)
pnpm --filter @makerkit/files pack --pack-destination "$pack_dir"
pnpm --filter @makerkit/stack-kit pack --pack-destination "$pack_dir"
cp demos/standalone/* "$demo_dir/"
cd "$demo_dir"
pnpm add --ignore-scripts "$pack_dir"/makerkit-stack-kit-*.tgz "$pack_dir"/makerkit-files-*.tgz
```

For the CSV proof, build and pack the local Makerkit Imports checkout, then
install its resulting tarball in the same demo directory.

```sh
# Return to libraries/files in the same shell, so $pack_dir and $demo_dir are still set.
pnpm --filter @makerkit/imports-workspace run build:library
pnpm --filter @makerkit/imports pack --pack-destination "$pack_dir"
cd "$demo_dir"
pnpm add --ignore-scripts "$pack_dir"/makerkit-imports-*.tgz
```

## Disposable PostgreSQL and S3

```sh
docker run --rm -d --name files-pg -p 127.0.0.1:55464:5432 \
  -e POSTGRES_PASSWORD=files_local_only postgres:17-alpine
docker run --rm -d --name files-s3 -p 127.0.0.1:55465:9000 \
  -e RUSTFS_REGION=auto -e RUSTFS_ACCESS_KEY=fileslocal \
  -e RUSTFS_SECRET_KEY=files_local_only \
  rustfs/rustfs@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c

export DATABASE_URL=postgres://postgres:files_local_only@127.0.0.1:55464/postgres
export STACK_TEST_DATABASE_URL=$DATABASE_URL
export S3_ENDPOINT=http://127.0.0.1:55465 S3_BUCKET=files-private
export S3_ACCESS_KEY_ID=fileslocal S3_SECRET_ACCESS_KEY=files_local_only
node bootstrap-s3.mjs
pnpm test
```

`pnpm test` uses the packed SDK, real PostgreSQL from `STACK_TEST_DATABASE_URL`,
independent connections, and a controllable storage substitute for lost responses,
deletion faults and stalled verification. It does not need the S3 container.

## Standalone browser and real Imports

```sh
pnpm exec playwright install chromium
pnpm build
pnpm start
```

Open `http://127.0.0.1:4175` with the local demo login `alice` /
`alice-local`. Upload a file over 10 MiB to exercise at least three parts
through the pinned Uppy 5 S3 plugin. Copy the value of **Resume ID** while it
uploads and close the tab. In a new tab, paste it into **Resume ID** and
select the same file. For an independent
client choose **Files browser API**. The resulting attachment has a
record-authorized download link.

From another terminal with the same environment:

```sh
pnpm test:browser
pnpm test:import
```

The browser check interrupts after part 1, uses a fresh browser context,
refuses changed bytes, uploads only parts 2 and 3, and compares downloaded
bytes. It also checks that a user of another tenant gets 404 for the file.

`pnpm test:import` does not run against the current `@makerkit/imports`.
`import-check.mjs` imports `createImportEngine` and `@makerkit/imports/migration.sql`
from the preview API, which the package no longer exports, so it stops at its
first import. The rest of this section describes what the script was written
to check.

The Imports check uploads a synthetic CSV of about 12.5 MiB, completes
the multipart resume, claims the source while inserting the host's run
reference, and streams it into the actual Imports package. It restarts the
worker after a committed batch, runs cleanup during the pause, exercises a
mismatched source, reconciles all 1,600 rows, and releases the claim.

Imports creates its internal run ledger during `stage`, in the package's
own transaction. The host's run reference and Files claim commit together
before staging. The Imports batch worker reopens the exact identity before
resuming. Imports already has staged rows at that point and advances its own
checkpoint from those rows.

To repeat the storage journeys against hosted R2, substitute an authorized
private test bucket and server credentials. Set `S3_PREFIX` to an exclusive
test prefix. For browser PUT requests, allow `http://127.0.0.1:4175`, allow
the request headers, and expose `ETag`. Use the bucket's incomplete
multipart lifecycle. The bootstrap script is for the local endpoint only.
