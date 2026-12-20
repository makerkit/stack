---
"@makerkit/public-intake": minor
---

Add `@makerkit/public-intake`, guards for anonymous, cross-site public writes such as embedded forms, guest pages, contact widgets and waitlists. It caps the body size while it streams, bounds and validates the JSON payload, checks `Origin` and `Referer`, issues and verifies short-lived HMAC request tokens with secret rotation, applies a rate-limit port that fails open at the perimeter and closed for writes, and classifies spam. Every refusal gets one generic response, and guard logs carry ids only. `createTestPublicIntake` from `@makerkit/public-intake/testing` supplies a fake clock, a scriptable limiter and a captured log.
