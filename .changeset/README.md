# Changesets

Add one Markdown file per release-visible change with `pnpm exec changeset`. Name each affected package and choose `patch` for fixes, `minor` for compatible features or `major` for breaking changes. Booking and Forms have separate fixed groups. Name the changed packages and Changesets will bump their family together. Other packages version independently. Use `workspace:^` for Stack runtime and peer dependencies so compatible updates leave dependents alone. For breaking changes, include upgrade steps in the library’s README or link to the migration guide from there.

The command writes a file like this one. The text below the front matter becomes the changelog entry, so say what changed for a consumer and what they must do.

```md
---
"@makerkit/limits": major
---

Limits now handles numeric caps. Remove the `features` option and check feature access with
`@makerkit/entitlements`.
```

`pnpm check-changeset` compares your branch with `origin/main` and fails when a published Booking or Forms package changed without a new changeset. For a change that needs no release note, add an empty one with `pnpm exec changeset --empty`.
