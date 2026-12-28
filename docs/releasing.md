# Release Stack

Booking and Forms each have a [fixed release group](../.changeset/config.json).
The six Booking packages move together. The eight Forms packages move together.
Every other public package has its own version. The workspace root, examples and
maintenance tools stay private.

## Prepare versions

1. Review the feature branch’s changesets with `pnpm exec changeset status --since=origin/main --verbose`.
   Record the change under **Unreleased** in the [Stack changelog](../CHANGELOG.md).
   Pending changesets on main can raise the final bump for the same package.
2. On the release branch, run `pnpm exec changeset version` and `pnpm install`. Review the
   manifest changes, lockfile and changelogs. If the repository enables
   `STACK_CHANGESETS_REQUIRED`, add an empty changeset with `pnpm exec changeset --empty`
   on the version-only branch.
3. List the packages whose versions changed as space-separated `@makerkit/package@version`
   entries. One member selects its entire fixed group. Include any newly versioned
   dependencies. The publisher orders the selection by dependency and checks each
   version against the checkout.

Stack runtime and peer dependencies use `workspace:^`. A compatible dependency update
alone leaves the consumer's version unchanged. When a new release falls outside that
range, Changesets also versions the affected dependents. If code starts using a newly
added API, include a changeset for that consumer. When packed, its dependency range
starts at the workspace version it was built against.

## Verify the selection

Use the Node version in `.node-version`, the pinned pnpm version and npm 11.20.0.
From a clean checkout of the reviewed commit, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm ready
pnpm test:consumer
pnpm --filter @makerkit/entitlements run test:consumer
```

For example, selecting the service previews all six Booking archives at the
versions in the current checkout.

```sh
node tools/publish-release.mjs --dry-run @makerkit/booking
```

Check the printed release order before uploading. A preview without package
arguments or `STACK_RELEASE` packs every public package. Live staging and publication require an explicit selection or `--unpublished`.
Use `pnpm release:pack` to build just the selected archives in `dist/release`.

Workspace manifests put `source` first in each library export. Keep the compiled
`types` and `default` targets in `publishConfig.exports` and the compiled Booking
command in `publishConfig.bin`. pnpm applies those overrides when packing.
`pnpm check:pack` verifies the archives and rejects entry points into `src/`.

The pack checks reject unresolved workspace and catalog specifiers. Before a live
upload, the publisher installs the exact selected archives together in a fresh npm
project. Dependencies outside the selection must resolve from public npm.
Use the release script for uploads. Running `npm publish` or `npm stage publish`
from a library directory can leave workspace and catalog references unresolved.

## Publish locally

After preparing the versions and running `pnpm ready`, run the command from the
workspace root. Bare package names resolve to their current manifest versions:

```sh
pnpm release:publish @makerkit/stack-kit --dry-run
pnpm release:publish @makerkit/stack-kit
```

An explicit version, such as `@makerkit/stack-kit@1.1.2`, is optional and must
match the manifest. Pass multiple names separated by spaces to release a batch.
Each direct publish can prompt separately for 2FA. For interactive batches,
prefer staging and then approving the batch on npmjs.com (where available):

```sh
pnpm release:stage @makerkit/stack-kit @makerkit/change-history @makerkit/public-intake
```

To stage everything that changed, let the script build the selection:

```sh
pnpm release:stage --unpublished --dry-run
pnpm release:stage --unpublished
```

`--unpublished` selects every public package whose manifest version is not on npm,
including new packages. It reads the public registry, even in a dry run, and stops
if changesets are still pending or a lookup fails.

Staging does not require a 2FA challenge; approval does. Review the exact
versions before approving. Unset `STACK_RELEASE` when passing package arguments.
Both commands pack with pnpm, reject unresolved dependency specifiers, and
install the selected archives in a fresh npm project before live upload.
Never run bare `npm publish` from a library directory.

## Publish through GitHub Actions

Merge the reviewed release to main and wait for CI, including the database tests.
Run **Release Stack** on main in the public `makerkit/stack` repository. Paste the
value of `STACK_RELEASE` into **packages**, without quotes or the variable name.
The workflow uses npm trusted publishing without a stored npm token.

If publication stops partway through, retry from the same commit with the same
selection. The publisher accepts an existing version only when its SHA-512 integrity
matches the local tarball. If the contents differ, stop and prepare a new version.
Verify the public versions and install the released packages from npm in a fresh app.

## Stage new package names

Verify the package inventory, license, repository URL, scope permissions and 2FA.
Check `npm config get @makerkit:registry` and remove any legacy GitHub Packages mapping
from the release environment. Set `STACK_RELEASE` to the reviewed selection first.

```sh
node tools/publish-release.mjs --stage --dry-run
```

The preview runs offline. npm may print “staged” during a dry run.
**Staging a new name makes it public.** npm creates a public `0.0.0-stage` placeholder
for each new package. The release contents stay private until approval.
See [npm staged publishing](https://docs.npmjs.com/staged-publishing/).

```sh
npm login --registry=https://registry.npmjs.org/
node tools/publish-release.mjs --stage
```

The script never approves a release. If an upload stops before approval, rerun from
the same build. The script skips matching staged versions and stops before uploading
if it finds a conflicting checksum, tag or duplicate entry.

1. Open **Account settings → Staged Packages** on npmjs.com. Wait for validation and
   match the names, versions, `latest` tags and SHASUMs against the preview.
   Run `npm stage list` to see pending versions from the terminal.
2. If **Add to batch** is available, select the reviewed packages and approve with one
   2FA challenge. Otherwise approve each package in dependency order.
3. Verify each result. Retry failed approvals on npm before announcing the release.

Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for
each new package when its next release is ready. Review the scope and workflow
before accepting the prompts. For example, replace the package name below with the
newly published name.

```sh
npm trust github @makerkit/public-intake --repo makerkit/stack --file release.yml --allow-publish --registry=https://registry.npmjs.org/
```
