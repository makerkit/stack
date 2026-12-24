# @makerkit/conversations

## 1.1.0

### Minor Changes

- Staff can use `patchMessageMetadata` to merge top-level keys without changing the conversation revision. Apply `messageMetadataMigrations` after the base migrations, set `messageMetadata: true` on the PostgreSQL store and authorize `patch_metadata` for staff writers. Participant reads and `publicContext` omit metadata.

### Patch Changes

- Updated dependencies
  - @makerkit/stack-kit@1.1.0
