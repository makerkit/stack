import { defineConfig } from "vite-plus";

// Package-boundary rules (AGENTS.md §1-§2, ARCHITECTURE.md §2.4). Oxlint replaces (not merges)
// a rule's options when several overrides match, so each override lists its full ban set.
const deepImportPatterns = [
  {
    group: ["@makerkit/*/src", "@makerkit/*/src/**", "@makerkit/*/dist", "@makerkit/*/dist/**"],
    message: "No deep imports: import only through a package's `exports` (AGENTS.md §2).",
  },
];
const toolImportPatterns = [
  {
    group: ["@makerkit/booking-tool-*", "@makerkit/booking-tool-*/**"],
    message: "packages/* must never import tools/* (AGENTS.md §1).",
  },
];
const formsToolImportPatterns = [
  {
    group: ["@makerkit/forms-tool-*", "@makerkit/forms-tool-*/**"],
    message: "packages/* must never import tools/* (AGENTS.md §1).",
  },
];
const formsCoreMsg = "forms-core must stay dependency-free and runtime-agnostic (AGENTS.md §1).";
const nodeBuiltins = [
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "sys",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
];
const coreMsg = "booking-core must stay dependency-free and runtime-agnostic (AGENTS.md §1).";
type Pattern = { group: string[]; message: string };
const restrictImports = (
  paths: string[],
  patterns: Pattern[],
  message: string,
): ["error", { paths: { name: string; message: string }[]; patterns: Pattern[] }] => [
  "error",
  { paths: paths.map((name) => ({ name, message })), patterns },
];

export default defineConfig({
  staged: {
    "*": "vp check",
  },
  fmt: { ignorePatterns: ["**/.claude/**", "**/.prds/**", "**/coverage/**", "**/docs/api/**"] },
  lint: {
    plugins: ["oxc", "typescript", "unicorn", "import", "promise"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "array-callback-return": "error",
      "import/no-cycle": "error",
      "no-async-promise-executor": "error",
      "no-nested-ternary": "error",
      "no-unsafe-optional-chaining": "error",
      "no-unused-vars": [
        "error",
        {
          args: "none",
          fix: { imports: "safe-fix", variables: "off" },
          varsIgnorePattern: "^_",
        },
      ],
      "no-useless-assignment": "error",
      "prefer-const": "error",
      "promise/no-multiple-resolved": "error",
      "promise/no-return-in-finally": "error",
      "typescript/await-thenable": ["error", { allowMixedPromiseArrays: true }],
      "typescript/ban-ts-comment": "error",
      "typescript/no-base-to-string": "error",
      "typescript/no-duplicate-type-constituents": "error",
      "typescript/no-empty-object-type": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-for-in-array": "error",
      "typescript/no-misused-promises": ["error", { checksVoidReturn: false }],
      "typescript/no-non-null-asserted-nullish-coalescing": "error",
      "typescript/no-non-null-asserted-optional-chain": "error",
      "typescript/no-unnecessary-type-constraint": "error",
      "typescript/require-array-sort-compare": "error",
      "typescript/restrict-template-expressions": "error",
      "typescript/return-await": ["error", "error-handling-correctness-only"],
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      {
        files: ["libraries/booking/packages/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
        rules: {
          "no-restricted-imports": restrictImports(
            [],
            [...deepImportPatterns, ...toolImportPatterns],
            "",
          ),
        },
      },
      {
        files: ["libraries/booking/tools/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
        rules: { "no-restricted-imports": restrictImports([], deepImportPatterns, "") },
      },
      {
        files: ["libraries/booking/packages/booking/src/**"],
        rules: {
          "no-restricted-imports": restrictImports(
            [
              "@makerkit/booking-postgres",
              "@makerkit/booking-drizzle",
              "@makerkit/booking-testing",
              "drizzle-orm",
              "pg",
              "kysely",
              "postgres",
            ],
            [
              ...deepImportPatterns,
              ...toolImportPatterns,
              {
                group: [
                  "pg/**",
                  "kysely/**",
                  "drizzle-orm/**",
                  "@makerkit/booking-postgres/**",
                  "@makerkit/booking-drizzle/**",
                  "@makerkit/booking-testing/**",
                ],
                message: "booking must not import adapters, testing or DB drivers (AGENTS.md §1).",
              },
            ],
            "booking must not import adapters, testing or DB drivers; dependencies flow core <- booking <- adapters (AGENTS.md §1-§2).",
          ),
        },
      },
      {
        files: ["libraries/booking/packages/core/src/**"],
        rules: {
          "no-restricted-imports": restrictImports(
            ["@makerkit/booking", "drizzle-orm", "pg", "kysely", "react", ...nodeBuiltins],
            [
              ...deepImportPatterns,
              ...toolImportPatterns,
              {
                group: ["@makerkit/booking-*", "@makerkit/booking*/**"],
                message: coreMsg,
              },
              {
                group: [
                  "drizzle-orm/**",
                  "pg/**",
                  "kysely/**",
                  "react/**",
                  "react-dom",
                  "react-dom/**",
                ],
                message: coreMsg,
              },
              { group: ["node:*"], message: coreMsg },
              { group: nodeBuiltins.map((n) => `${n}/**`), message: coreMsg },
            ],
            coreMsg,
          ),
          "no-restricted-properties": [
            "error",
            { object: "Date", property: "now", message: "Pass now as a parameter (AGENTS.md §3)." },
            {
              object: "Temporal",
              property: "Now",
              message: "Pass now as a parameter (AGENTS.md §3).",
            },
            { object: "globalThis", property: "process", message: coreMsg },
            { object: "globalThis", property: "Buffer", message: coreMsg },
            {
              property: "resolvedOptions",
              message:
                "Pass locale and timezone explicitly; do not read host defaults (AGENTS.md §3).",
            },
          ],
          "no-restricted-globals": [
            "error",
            {
              name: "process",
              message:
                "booking-core must not use `process` (AGENTS.md §1); pass values in as parameters.",
            },
            {
              name: "Buffer",
              message: "booking-core must not use `Buffer` (AGENTS.md §1); use Uint8Array.",
            },
          ],
        },
      },
      {
        files: ["libraries/forms/packages/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
        rules: {
          "no-restricted-imports": restrictImports(
            [],
            [...deepImportPatterns, ...formsToolImportPatterns],
            "",
          ),
        },
      },
      {
        files: ["libraries/forms/tools/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
        rules: { "no-restricted-imports": restrictImports([], deepImportPatterns, "") },
      },
      {
        files: ["libraries/forms/packages/forms/src/**"],
        rules: {
          "no-restricted-imports": restrictImports(
            [
              "@makerkit/forms-postgres",
              "@makerkit/forms-drizzle",
              "@makerkit/forms-testing",
              "drizzle-orm",
              "pg",
              "kysely",
              "postgres",
            ],
            [
              ...deepImportPatterns,
              ...formsToolImportPatterns,
              {
                group: [
                  "pg/**",
                  "kysely/**",
                  "drizzle-orm/**",
                  "@makerkit/forms-postgres/**",
                  "@makerkit/forms-drizzle/**",
                  "@makerkit/forms-testing/**",
                ],
                message: "forms must not import adapters, testing or DB drivers (AGENTS.md §1).",
              },
            ],
            "forms must not import adapters, testing or DB drivers; dependencies flow core <- forms <- adapters (AGENTS.md §1-§2).",
          ),
        },
      },
      {
        files: ["libraries/forms/packages/core/src/**"],
        rules: {
          "no-restricted-imports": restrictImports(
            ["@makerkit/forms", "drizzle-orm", "pg", "kysely", "react", ...nodeBuiltins],
            [
              ...deepImportPatterns,
              ...formsToolImportPatterns,
              {
                group: ["@makerkit/forms-*", "@makerkit/forms*/**"],
                message: formsCoreMsg,
              },
              {
                group: [
                  "drizzle-orm/**",
                  "pg/**",
                  "kysely/**",
                  "react/**",
                  "react-dom",
                  "react-dom/**",
                ],
                message: formsCoreMsg,
              },
              { group: ["node:*"], message: formsCoreMsg },
              { group: nodeBuiltins.map((n) => `${n}/**`), message: formsCoreMsg },
            ],
            formsCoreMsg,
          ),
          "no-restricted-properties": [
            "error",
            { object: "Date", property: "now", message: "Pass now as a parameter (AGENTS.md §3)." },
            { object: "globalThis", property: "process", message: formsCoreMsg },
            { object: "globalThis", property: "Buffer", message: formsCoreMsg },
            {
              property: "resolvedOptions",
              message:
                "Pass locale and timezone explicitly; do not read host defaults (AGENTS.md §3).",
            },
          ],
          "no-restricted-globals": [
            "error",
            {
              name: "process",
              message:
                "forms-core must not use `process` (AGENTS.md §1); pass values in as parameters.",
            },
            {
              name: "Buffer",
              message: "forms-core must not use `Buffer` (AGENTS.md §1); use Uint8Array.",
            },
          ],
        },
      },
      {
        files: ["libraries/{files,imports,bulk-operations,limits}/packages/**/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["**/packages/*/src/**", "@*/*/src/**", "@*/*/dist/**"],
                  message: "Import through the package's public exports.",
                },
                {
                  group: ["**/tools/**", "**/test/**"],
                  message: "Keep production packages independent of test and developer tools.",
                },
              ],
            },
          ],
        },
      },
    ],
    options: { typeAware: true, typeCheck: true },
  },
  run: {
    cache: true,
  },
});
