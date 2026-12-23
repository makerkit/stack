# Release Stack

All library packages in the [Changesets group](../.changeset/config.json) share one version. The workspace root, examples and maintenance tools stay private. Customers install the MIT libraries from public npm.

## Check a release locally

Use the Node version in `.node-version`, the pinned pnpm version and npm 11.20.0. From a clean checkout, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm ready
pnpm test:consumer
pnpm --filter @makerkit/entitlements run test:consumer
node tools/publish-release.mjs
```

The pack checks reject unresolved workspace and catalog dependency specifiers and install the candidate archives in a fresh npm project without workspace overrides. The live publisher repeats this check against the exact archives it will upload.

The last command packs the current build into `dist/release` and runs an offline npm dry run for every package in dependency order. To build just the archives, use `pnpm build && pnpm release:pack`. Use [the installation guide](https://makerkit.dev/docs/stack/getting-started/installation#run-from-a-stack-checkout) to try the archives in a fresh app.

## First publication

The initial release commit already sets all public package versions to `1.0.0`
and incorporates the preview changesets in the [changelog](../CHANGELOG.md).
Skip `changeset version` for this release.

Use a reviewed checkout of `makerkit/stack`. Verify the license, repository URL,
package inventory, and npm scope permissions. Wait for CI, including the database
tests. Run the local checks above and preview the upload from the same revision.

```sh
STACK_VERSION=1.0.0 node tools/publish-release.mjs --stage --dry-run
```

This preview is offline. npm may print “staged” during the dry run.

### Stage the first release

Enable 2FA on your npm account. Check `npm config get @makerkit:registry` and remove any legacy GitHub Packages mapping from the release environment. Sign in with the account that can publish under `@makerkit`.

**Staging a new name makes it public.** npm creates a public `0.0.0-stage` placeholder for each new package. The release contents stay private until approval. See [npm staged publishing](https://docs.npmjs.com/staged-publishing/).

```sh
npm login --registry=https://registry.npmjs.org/
STACK_VERSION=1.0.0 node tools/publish-release.mjs --stage
```

Never run `npm publish` or `npm stage publish` directly from a library directory: npm does not resolve pnpm workspace or catalog dependency specifiers when it packs that directory. Use the reviewed release script, which publishes the verified `pnpm pack` archives.

The script checks and packs all libraries before staging them in dependency order. It never approves a release. If an upload stops **before approval**, rerun the same command from the same build. The script skips matching staged versions and stops before uploading if it finds a conflicting checksum, tag or duplicate entry. Inspect the staged versions on npm before resolving a conflict.

### Approve the batch

1. Open **Account settings → Staged Packages** on npmjs.com. Wait for validation to finish. Match the package names, versions, `latest` tags and SHASUMs against the preview. Run `npm stage list` to see pending versions from the terminal.
2. If **Add to batch** is available, select all 29 Stack packages, review the selection and approve with one 2FA challenge. Otherwise approve each package in dependency order.
3. Check each result. A batch can partially succeed. Retry failed approvals on npm and verify the complete set before announcing the release. Install from npm in a fresh app and run the [Forms guide](https://makerkit.dev/docs/stack/intake/forms).

### Connect GitHub Actions

Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for each published package when the next release is ready. A new configuration expires unless the workflow successfully publishes within two days. Review the scope and workflow before accepting the prompts. The [npm trust command](https://docs.npmjs.com/cli/v11/commands/npm-trust/) runs under your npm account.

```sh
for package in $(node -p 'require("./.changeset/config.json").fixed[0].join(" ")'); do
  npm trust github "$package" --repo makerkit/stack --file release.yml --allow-publish --registry=https://registry.npmjs.org/ || break
done
```

## Subsequent releases

Review pending changesets, run `pnpm exec changeset version`, then refresh the lockfile
with `pnpm install`. Check the versions and changelogs. If the repository enables
`STACK_CHANGESETS_REQUIRED`, add an empty changeset with `pnpm exec changeset --empty`
on the version-only branch. Merge the reviewed release to main.

After CI passes, run **Release Stack** from the Actions tab on main with the exact version, without a leading v. The workflow only runs in the public `makerkit/stack` repository. It uses npm trusted publishing without a stored npm token.

If publication stops partway through, rerun from the same commit. The publisher accepts an existing version only when its SHA-512 integrity matches the local tarball. If the contents differ, stop and prepare a new version. After the full set succeeds, install from npm in a fresh app and run the [Forms guide](https://makerkit.dev/docs/stack/intake/forms).
