---
"@makerkit/conversations": minor
---

Staff can patch message metadata without changing the conversation revision. Apply `messageMetadataMigrations` after the base migrations, set `messageMetadata: true` on the PostgreSQL store and authorize `patch_metadata` for staff writers.
