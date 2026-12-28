# @makerkit/public-intake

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

- fabed11: Add `@makerkit/public-intake`, guards for anonymous, cross-site public writes such as embedded forms, guest pages, contact widgets and waitlists. `guard.accept(request, …)` runs every guard a submit route needs and returns the parsed body and verified token claims, and `guard.issue(request, …)` mints a token for a form's configuration route. Together they cap the body size while it streams, bound and validate the JSON payload, check `Origin` and `Referer`, verify short-lived HMAC request tokens with secret rotation, and apply a rate-limit port that fails open at the perimeter and closed for writes. `corsHeaders` and `preflightResponse` answer cross-origin requests, `workersRateLimiter` adapts Cloudflare Workers rate-limit bindings to the port, and `guard.spamVerdict` classifies spam. Every refusal gets one generic response, and guard logs carry ids only. `createTestPublicIntake` from `@makerkit/public-intake/testing` supplies a fake clock, a scriptable limiter, a captured log, test tokens and browser-like requests.

### Patch Changes

- Fix public distribution of Change History and Public Intake: publish verified pnpm-packed archives with resolved dependency versions, and reject unresolved workspace or catalog references and failing clean npm consumer installs before upload.
- Updated dependencies [fabed11]
  - @makerkit/stack-kit@1.1.0
