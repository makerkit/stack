import { useEffect, useState } from "react";
import type { LookupField, MultiLookupField, AnswerValue, ChoiceOption } from "@makerkit/forms";
import { createLookupSearch } from "@makerkit/forms-client";
import type { FormRenderField, LookupSearchPage } from "@makerkit/forms-client";

export interface WidgetInput {
  readonly id: string;
  readonly required: boolean;
  readonly "aria-invalid": boolean | undefined;
  readonly "aria-describedby": string | undefined;
  onBlur(): void;
}

interface InputOptions {
  readonly view: FormRenderField;
  readonly input: WidgetInput;
  readonly value: AnswerValue | undefined;
  readonly fieldLabel: string;
  readonly lookupLabels: Map<string, string>;
  changed(this: void, value: AnswerValue | undefined): void;
  upload(this: void, file: File, complete: (id: string) => void): void;
  filename(this: void, id: string): string;
}

function stringIds(value: AnswerValue | undefined): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function CatalogInput({
  field,
  input,
  value,
  fieldLabel,
  lookupLabels,
  changed,
}: Pick<InputOptions, "input" | "value" | "fieldLabel" | "lookupLabels" | "changed"> & {
  readonly field: LookupField | MultiLookupField;
}) {
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<readonly ChoiceOption[]>([]);
  const [status, setStatus] = useState("");
  const [search] = useState(() =>
    createLookupSearch(async ({ source, query, signal }) => {
      const params = new URLSearchParams({
        source: source.id,
        version: String(source.version),
        q: query,
      });
      const response = await fetch(`/api/catalog?${params}`, { signal });
      if (!response.ok) throw new Error("The catalog is unavailable.");
      return (await response.json()) as LookupSearchPage;
    }),
  );
  useEffect(() => () => search.cancel(), [search]);

  const multi = field.type === "multi_lookup";
  let selected: readonly string[];
  if (multi) {
    selected = stringIds(value);
  } else {
    selected = typeof value === "string" ? [value] : [];
  }

  const choices = new Map(options.map(({ id, label }) => [id, label]));
  for (const id of selected) {
    if (!choices.has(id)) choices.set(id, lookupLabels.get(id) ?? id);
  }

  async function run(next: string): Promise<void> {
    setQuery(next);
    const term = next.trim();
    setOptions([]);
    if (!term) {
      search.cancel();
      setStatus("");
      return;
    }
    setStatus("Searching…");
    const result = await search.search({ source: field.source, query: term });
    if (result.kind === "obsolete") return;
    if (result.kind === "unavailable") {
      setStatus("Search is unavailable.");
      return;
    }
    setOptions(result.page.options);
    setStatus(result.page.options.length ? "" : "No partners found.");
  }

  return (
    <div>
      <input
        type="search"
        maxLength={80}
        aria-label={`Search ${fieldLabel.toLowerCase()}`}
        value={query}
        onChange={(event) => void run(event.currentTarget.value)}
      />
      <select
        {...input}
        multiple={multi}
        value={multi ? selected : (selected[0] ?? "")}
        onChange={(event) => {
          const chosen = Array.from(event.currentTarget.selectedOptions).filter(
            (option) => option.value !== "",
          );
          for (const option of chosen) lookupLabels.set(option.value, option.text);
          changed(multi ? chosen.map((option) => option.value) : chosen[0]?.value);
        }}
      >
        {multi ? null : <option value="">Choose a partner</option>}
        {Array.from(choices, ([id, label]) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
      <p aria-live="polite">{status}</p>
    </div>
  );
}

export function ApplicantInput(options: InputOptions) {
  const { view, input, value, fieldLabel, changed, upload, filename, lookupLabels } = options;
  const { field } = view;
  if (field.type === "lookup" || field.type === "multi_lookup") {
    return (
      <CatalogInput
        field={field}
        input={input}
        value={value}
        fieldLabel={fieldLabel}
        lookupLabels={lookupLabels}
        changed={changed}
      />
    );
  }
  if (field.type === "attachment") {
    const fileId = stringIds(value)[0];
    return (
      <>
        <input
          {...input}
          type="file"
          accept="application/pdf,text/plain"
          onChange={(event) => {
            const file = event.currentTarget.files?.item(0);
            if (file) upload(file, (id) => changed([id]));
            event.currentTarget.value = "";
          }}
        />
        {fileId ? (
          <>
            <p className="file-name">{filename(fileId)}</p>
            <button type="button" className="secondary remove" onClick={() => changed(undefined)}>
              Remove file
            </button>
          </>
        ) : null}
      </>
    );
  }
  if (field.type === "choice" || field.type === "boolean" || field.type === "multi_choice") {
    const multi = field.type === "multi_choice";
    const choices =
      field.type === "boolean"
        ? [
            { id: "true", label: "Yes" },
            { id: "false", label: "No" },
          ]
        : (view.options ?? []);
    const singleValue =
      typeof value === "string" || typeof value === "boolean" ? String(value) : "";
    return (
      <select
        {...input}
        multiple={multi}
        value={multi ? stringIds(value) : singleValue}
        onChange={(event) => {
          const selected = event.currentTarget.value;
          if (multi)
            changed(Array.from(event.currentTarget.selectedOptions, (option) => option.value));
          else if (selected === "") changed(undefined);
          else changed(field.type === "boolean" ? selected === "true" : selected);
        }}
      >
        {multi ? null : <option value="">Choose an option</option>}
        {choices.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
    );
  }
  if (field.type === "calculated" || field.type === "calculated_decimal") {
    return (
      <output id={input.id}>
        {typeof view.value === "number" || typeof view.value === "string" ? view.value : "—"}
      </output>
    );
  }
  if (field.type === "custom" || field.type === "repeat") {
    return <p>This example cannot render “{field.label}”.</p>;
  }
  const numeric = field.type === "number" || field.type === "rating";
  let type: string = field.type;
  if (numeric) {
    type = "number";
  } else if (field.type === "decimal") {
    type = "text";
  }
  return (
    <input
      {...input}
      type={type}
      value={typeof value === "string" || typeof value === "number" ? value : ""}
      inputMode={field.type === "decimal" ? "decimal" : undefined}
      onChange={(event) => {
        const next = event.currentTarget.value;
        if (next === "") {
          changed(undefined);
          return;
        }
        changed(numeric ? Number(next) : next);
      }}
    />
  );
}
