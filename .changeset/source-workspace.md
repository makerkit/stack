---
"@makerkit/approvals": patch
"@makerkit/booking": patch
"@makerkit/booking-core": patch
"@makerkit/booking-drizzle": patch
"@makerkit/booking-postgres": patch
"@makerkit/booking-testing": patch
"@makerkit/booking-webhooks": patch
"@makerkit/bulk-operations": patch
"@makerkit/change-history": patch
"@makerkit/conversations": patch
"@makerkit/data-exports": patch
"@makerkit/entitlements": patch
"@makerkit/files": patch
"@makerkit/forms": patch
"@makerkit/forms-client": patch
"@makerkit/forms-core": patch
"@makerkit/forms-drizzle": patch
"@makerkit/forms-postgres": patch
"@makerkit/forms-testing": patch
"@makerkit/forms-yjs": patch
"@makerkit/forms-yjs-cloudflare": patch
"@makerkit/imports": patch
"@makerkit/integrations": patch
"@makerkit/limits": patch
"@makerkit/messaging": patch
"@makerkit/notifications": patch
"@makerkit/public-intake": patch
"@makerkit/shared-inbox": patch
"@makerkit/stack-kit": patch
"@makerkit/usage-metering": patch
"@makerkit/workflows": patch
"@makerkit/workflows-cloudflare": patch
"@makerkit/workflows-core": patch
"@makerkit/workflows-drizzle": patch
"@makerkit/workflows-postgres": patch
"@makerkit/workflows-testing": patch
---

Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
