// Compile-time contracts. `pnpm check` typechecks this file; the runtime assertions are no-ops
// except where a test calls `defineImport`.
import { expect, expectTypeOf, test } from "vite-plus/test";
import {
  defineImport,
  type BatchResult,
  type BatchDiagnostic,
  type Diagnostic,
  type DiagnosticCode,
  type ImportActor,
  type ImportHost,
  type ImportsClient,
  type Link,
} from "../src/index.ts";

const dispatch = defineImport({
  revision: "dispatch-v1",
  entities: {
    customer: { externalKey: "Customer", columns: { label: "Company" } },
    site: {
      externalKey: "Location",
      columns: { label: "Address", notes: "Notes" },
      links: { parent: { entity: "customer", column: "Customer" } },
    },
  },
});

test("runBatch failed results always carry a diagnostic", () => {
  // Regression: `diagnostic` was optional on every status, so narrowing on "failed" left it
  // possibly undefined (TS18048).
  const read = (result: BatchResult) => {
    if (result.status === "failed") {
      expectTypeOf(result.diagnostic).toEqualTypeOf<BatchDiagnostic>();
      return result.diagnostic.code;
    }
    if (result.status === "stale") {
      expectTypeOf(result.current).toEqualTypeOf<number>();
      // @ts-expect-error a stale result has no checkpoint of its own
      return result.checkpoint;
    }
    // @ts-expect-error only failed results have a diagnostic
    return result.diagnostic;
  };
  expect(
    read({
      status: "failed",
      checkpoint: 0,
      diagnostic: { code: "BATCH_ROLLED_BACK", source: null },
    }),
  ).toBe("BATCH_ROLLED_BACK");
  expectTypeOf<ImportsClient["runBatch"]>().returns.resolves.toEqualTypeOf<BatchResult>();
});

test("Diagnostic.code is the DiagnosticCode union", () => {
  expectTypeOf<Diagnostic["code"]>().toEqualTypeOf<DiagnosticCode>();
  // @ts-expect-error a misspelled code fails to compile
  const typo: Diagnostic = { code: "PARENT_REJECTD" };
  // @ts-expect-error a host rejection needs the host's reason
  const bare: Diagnostic = { code: "HOST_REJECTED" };
  expect([typo, bare]).toHaveLength(2);
});

test("defineImport flows column and link names to host callbacks", () => {
  const host: ImportHost<typeof dispatch> = {
    async authorize({ actor, operation }) {
      expectTypeOf(actor).toEqualTypeOf<ImportActor>();
      expectTypeOf(operation).toEqualTypeOf<"stage" | "preview" | "commit" | "read">();
      return true;
    },
    async lookup({ identity }) {
      expectTypeOf(identity.entity).toEqualTypeOf<"customer" | "site">();
      return null;
    },
    async inspect(context) {
      if (context.entity === "site") {
        expectTypeOf(context.values).toEqualTypeOf<{
          readonly label: string;
          readonly notes: string;
        }>();
        expectTypeOf(context.links.parent).toEqualTypeOf<Link>();
        // @ts-expect-error sites declare no `phone` column
        expectTypeOf(context.values.phone).toBeString();
      } else {
        expectTypeOf(context.values).toEqualTypeOf<{ readonly label: string }>();
        // @ts-expect-error customers declare no links
        expectTypeOf(context.links.parent).toEqualTypeOf<Link>();
      }
      return { action: "create" };
    },
    async write({ values }) {
      expectTypeOf(values.label).toEqualTypeOf<string>();
      return { id: "1", revision: "1" };
    },
  };
  expect(host).toBeDefined();
});

test("a link to an undeclared entity fails to compile and to validate", () => {
  expect(() =>
    defineImport({
      revision: "v1",
      entities: {
        site: {
          externalKey: "Location",
          columns: {},
          // @ts-expect-error "custmer" is not an entity of this definition
          links: { parent: { entity: "custmer", column: "Customer" } },
        },
      },
    }),
  ).toThrow(expect.objectContaining({ code: "DEFINITION_INVALID" }));
});
