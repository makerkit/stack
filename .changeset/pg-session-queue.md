---
"@makerkit/stack-kit": patch
---

Serialize root operations across wrappers of the same PostgreSQL client so a second wrapper cannot observe or commit the first wrapper's uncommitted work.
