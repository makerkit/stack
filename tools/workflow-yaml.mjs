// Reads GitHub Actions workflows for tools/ci-coverage.mjs. It uses the `yaml` package (a root
// devDependency) rather than a hand-written reader, which misread folded scalars, nested
// sequences, complex keys and other valid YAML.
import { parseDocument } from "yaml";

/**
 * Parses one workflow into plain objects, arrays and strings. The failsafe schema keeps every
 * scalar a string (`if: false` reads as `"false"`), and an empty value reads as `""`.
 * Throws on any parse error or warning: invalid YAML, duplicate keys, tabs used as indentation,
 * multi-document files, and tags it cannot resolve (an unquoted `if: !cancelled()`).
 * @param {string} text
 * @returns {unknown}
 */
export function parseWorkflow(text) {
  const document = parseDocument(text, { schema: "failsafe", uniqueKeys: true });
  const [problem] = [...document.errors, ...document.warnings];
  if (problem !== undefined) throw problem;
  return document.toJS();
}
