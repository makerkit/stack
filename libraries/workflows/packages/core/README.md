# @makerkit/workflows-core

Use this package in the browser or server to parse schema 1, validate registered capabilities and resolve typed variables. It depends on Stack Kit for portable identifiers and errors. Keep executable handlers on the server.

```ts
import { mapFields, type Mapping } from "@makerkit/workflows-core";

const mapping: Mapping = {
  organization: { value: { kind: "variable", source: "form-0", field: "company" } },
};
const mapped = mapFields([{ id: "organization", type: "text", required: true }], mapping, [], {
  "form-0": { company: "Juniper" },
});
console.log(mapped.organization);
```

Use stable IDs when renaming nodes. `parseWorkflow` accepts JSON or a data object. `validateWorkflow` checks paths and fields against versioned specs. See [authoring](https://github.com/makerkit/stack/blob/main/libraries/workflows/docs/application.md) for mapping types, state transitions and publication.
