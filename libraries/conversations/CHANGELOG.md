# @makerkit/conversations

## 1.1.3

### Patch Changes

- 3843385: Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
- Updated dependencies [f578df4]
- Updated dependencies [3843385]
  - @makerkit/stack-kit@1.1.3

## 1.1.1

### Patch Changes

- Re-release the four 1.1.0 packages with resolved workspace and catalog dependency specifiers. No runtime or schema changes.
- Updated dependencies
  - @makerkit/stack-kit@1.1.1

## 1.1.0

### Minor Changes

- Staff can use `patchMessageMetadata` to merge top-level keys without changing the conversation revision. Apply `messageMetadataMigrations` after the base migrations, set `messageMetadata: true` on the PostgreSQL store and authorize `patch_metadata` for staff writers. Participant reads and `publicContext` omit metadata.

### Patch Changes

- Updated dependencies
  - @makerkit/stack-kit@1.1.0
