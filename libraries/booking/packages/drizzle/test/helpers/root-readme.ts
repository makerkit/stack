import { readFileSync } from "node:fs";

const readmeUrl = new URL("../../../../README.md", import.meta.url);

/** The TypeScript examples of the repository's root README, in order. */
export function rootReadmeExamples(): string[] {
  const readme = readFileSync(readmeUrl, "utf8");
  const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)\n```/g)];

  return blocks.map((block) => block[1]!);
}

/** Every imported binding as `module:name`, so merged import lines still match. */
export function importedNames(code: string): string[] {
  const names: string[] = [];

  for (const match of code.matchAll(/^import (type )?\{ (.+) \} from "(.+)";$/gm)) {
    const [, typeOnly = "", bindings = "", module = ""] = match;

    for (const binding of bindings.split(", ")) {
      names.push(`${module}:${typeOnly}${binding}`);
    }
  }

  return names;
}

/**
 * Reduces code to a comparable form. Tests wrap README examples in functions, so
 * module-only syntax (imports, `export`, top-level comments) and formatting are dropped.
 */
export function comparableCode(code: string): string {
  return code
    .replace(/^import .+;$/gm, "")
    .replace(/^export /gm, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,(\s*[)}\]])/g, "$1")
    .replace(/\s+/g, "");
}
