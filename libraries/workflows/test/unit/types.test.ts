import { it, expect } from "vite-plus/test";
import { mapping, deal } from "../../examples/typed.ts";
import type { Mapping } from "@makerkit/workflows-core";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

it("uses the published type surface and rejects invalid bindings", () => {
  const invalid: Mapping = {
    // @ts-expect-error A field reference requires a source.
    company: { value: { kind: "variable", field: "company" } },
  };
  expect(invalid).not.toEqual(mapping);
  expect(deal.type).toBe("crm.deal");
});
it("runs the README quick start and simulation as a consumer", async () => {
  const source = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const code = Array.from(source.matchAll(/`{3}ts\n([\s\S]+?)`{3}/g), (m) => m[1]).join("\n");
  const compiled = stripTypeScriptTypes(code).replaceAll(
    /from "(@makerkit\/[^"]+)"/g,
    (_all, name: string) => 'from "' + import.meta.resolve(name) + '"',
  );
  const result = await import(
    "data:text/javascript," +
      encodeURIComponent(
        compiled +
          "\nexport const outcome=[attempts.items.at(-1)?.output,preview.results.at(-1)?.result.output.queue]",
      )
  );
  expect(result.outcome).toEqual(["sales", "review"]);
});
