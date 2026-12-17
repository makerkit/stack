// The package's default entry returns the runtime's native Temporal when one exists
// (Node 26), which would make results depend on the Node version (I5). The
// `implementation` entry always uses the polyfill, so every runtime behaves the same.
export { Temporal } from "temporal-polyfill/implementation";
