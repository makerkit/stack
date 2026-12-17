import { useEffect, useRef } from "react";
import type { ComponentType, ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Answers, AnswerValue, Issue, RepeatItem } from "@makerkit/forms";
import { mapFormIssues, resolveFormFieldName } from "@makerkit/forms-client";
import type {
  FormAnswerPath,
  FormArrayNotation,
  FormRenderNode,
  FormRenderField,
  FormSessionHydration,
  RepeatEdit,
} from "@makerkit/forms-client";
import { ApplicantInput } from "./applicant-inputs.tsx";
import { controlId } from "./fields.ts";

export interface ApplicantWidgetCallbacks {
  readonly lookupLabels: Map<string, string>;
  submit(this: void): Promise<void>;
  edit(this: void, path: FormAnswerPath, value: AnswerValue | undefined): void;
  editRepeat(this: void, path: FormAnswerPath, edit: RepeatEdit): void;
  rowsChanged(this: void, focusId: string): void;
  upload(this: void, file: File, complete: (id: string) => void): void;
  filename(this: void, id: string): string;
}

interface View {
  readonly title: string;
  readonly nodes: readonly FormRenderNode[];
  readonly hydration: FormSessionHydration;
  readonly answers: Answers;
}

export interface WidgetIssue {
  readonly name: string;
  readonly message: string;
  readonly repeat: boolean;
}

interface WidgetApi {
  submit(): Promise<void>;
  setIssues(issues: readonly WidgetIssue[]): void;
}

export interface ApplicantProps {
  readonly view: View;
  readonly callbacks: ApplicantWidgetCallbacks;
  register(this: void, api: WidgetApi): void;
}

export interface FieldBinding {
  readonly value: AnswerValue | undefined;
  readonly message: string | undefined;
  blur(this: void): void;
  change(this: void, value: AnswerValue | undefined): void;
}

export interface RepeatBinding {
  readonly rows: readonly { readonly id: string; readonly key: string }[];
  readonly message: string | undefined;
  append(item: RepeatItem): void;
  remove(index: number): void;
  move(from: number, to: number): void;
}

export interface ControlProps<Binding> {
  readonly name: string;
  children(this: void, binding: Binding): ReactNode;
}

interface Controls {
  readonly notation: FormArrayNotation;
  readonly Field: ComponentType<ControlProps<FieldBinding>>;
  readonly Repeat: ComponentType<ControlProps<RepeatBinding>>;
}

export function useWidgetHydration(
  hydration: FormSessionHydration,
  reset: (answers: Answers) => void,
): void {
  const previous = useRef(hydration);
  useEffect(() => {
    if (previous.current === hydration) return;
    previous.current = hydration;
    reset(hydration.answers);
  }, [hydration, reset]);
}

interface FieldProps {
  readonly node: FormRenderField;
  readonly answers: Answers;
  readonly controls: Controls;
  readonly callbacks: ApplicantWidgetCallbacks;
  readonly rowNumber?: number;
}

function IssueMessage({
  id,
  message,
}: {
  readonly id: string;
  readonly message: string | undefined;
}) {
  if (!message) return null;
  return (
    <span className="field-error" id={`${id}-error`}>
      {message}
    </span>
  );
}

function RepeatControl({
  node,
  answers,
  controls,
  callbacks,
  label,
  name,
}: FieldProps & {
  readonly label: string;
  readonly name: string;
}) {
  const { field } = node;
  if (field.type !== "repeat") return null;

  const id = controlId(node.path);
  const firstChild = field.fields.find((child) => !child.visibleWhen);
  const projected = new Map(node.rows?.map((row) => [row.id, row.fields]));
  let rowLabel = "row";
  if (field.id === "contacts") rowLabel = "contact";
  if (field.id === "sites") rowLabel = "service location";

  return (
    <controls.Repeat name={name}>
      {(binding) => {
        const { rows, message } = binding;
        const atLimit = rows.length >= field.maxItems;

        function append(): void {
          const item = { id: crypto.randomUUID(), values: {} };
          callbacks.editRepeat(node.path, { op: "append", item });
          binding.append(item);
          const focus = firstChild ? controlId([...node.path, item.id, firstChild.id]) : id;
          callbacks.rowsChanged(focus);
        }

        function remove(index: number): void {
          const row = rows[index];
          if (!row) return;
          callbacks.editRepeat(node.path, { op: "remove", itemId: row.id });
          binding.remove(index);
          callbacks.rowsChanged(id);
        }

        function move(from: number, to: number): void {
          const ids = rows.map((row) => row.id);
          const [moved] = ids.splice(from, 1);
          if (!moved) return;
          ids.splice(to, 0, moved);
          callbacks.editRepeat(node.path, { op: "reorder", itemIds: ids });
          binding.move(from, to);
          callbacks.rowsChanged(id);
        }

        return (
          <fieldset>
            <legend>{label}</legend>
            {rows.map((row, index) => (
              <div className="repeat-row" key={row.key}>
                {(projected.get(row.id) ?? []).map((child) => (
                  <RegisteredField
                    key={child.field.id}
                    node={child}
                    answers={answers}
                    controls={controls}
                    callbacks={callbacks}
                    rowNumber={index + 1}
                  />
                ))}
                <div className="repeat-actions">
                  <button type="button" className="secondary remove" onClick={() => remove(index)}>
                    {`Remove ${rowLabel} ${index + 1}`}
                  </button>
                  {index > 0 ? (
                    <button
                      type="button"
                      className="secondary remove"
                      onClick={() => move(index, index - 1)}
                    >
                      Move {rowLabel} {index + 1} up
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
            <button
              type="button"
              id={id}
              data-repeat=""
              className="secondary"
              disabled={atLimit}
              data-at-limit={atLimit ? "" : undefined}
              aria-invalid={message ? true : undefined}
              aria-describedby={message ? `${id}-error` : undefined}
              onClick={append}
            >
              {`Add ${rowLabel}`}
            </button>
            <IssueMessage id={id} message={message} />
          </fieldset>
        );
      }}
    </controls.Repeat>
  );
}

function RegisteredField({ node, answers, callbacks, controls, rowNumber }: FieldProps) {
  const name = resolveFormFieldName(answers, node.path, controls.notation);
  if (!name) return null;

  const id = controlId(node.path);
  const label = rowNumber === undefined ? node.field.label : `${node.field.label} ${rowNumber}`;
  if (node.field.type === "repeat") {
    return (
      <RepeatControl
        node={node}
        answers={answers}
        callbacks={callbacks}
        controls={controls}
        label={label}
        name={name}
      />
    );
  }

  return (
    <controls.Field name={name}>
      {({ value, message, blur, change }) => (
        <div className="field">
          <label htmlFor={id}>{label}</label>
          <ApplicantInput
            view={node}
            input={{
              id,
              required: node.required,
              "aria-invalid": message ? true : undefined,
              "aria-describedby": message ? `${id}-error` : undefined,
              onBlur: blur,
            }}
            fieldLabel={label}
            value={value}
            lookupLabels={callbacks.lookupLabels}
            upload={callbacks.upload}
            filename={callbacks.filename}
            changed={(next) => {
              callbacks.edit(node.path, next);
              change(next);
            }}
          />
          <IssueMessage id={id} message={message} />
        </div>
      )}
    </controls.Field>
  );
}

export function ApplicantFields({
  view,
  callbacks,
  controls,
}: Omit<ApplicantProps, "register"> & {
  readonly controls: Controls;
}) {
  const headingIndex = view.nodes.findIndex((node) => node.type === "heading");
  return (
    <>
      {headingIndex < 0 ? <h2 tabIndex={-1}>{view.title}</h2> : null}
      {view.nodes.map((node, index) => {
        if (node.type === "field") {
          return (
            <RegisteredField
              key={node.field.id}
              node={node}
              answers={view.answers}
              controls={controls}
              callbacks={callbacks}
            />
          );
        }
        if (index === headingIndex)
          return (
            <h2 key={index} tabIndex={-1}>
              {view.title}
            </h2>
          );
        if (node.type === "heading") return <h3 key={index}>{node.text}</h3>;
        return <p key={index}>{node.text}</p>;
      })}
    </>
  );
}

function issueMessage(issue: Issue): string {
  if (issue.code === "invalid_format") return "Enter a value in the expected format.";
  if (issue.code === "invalid_lookup") return "Choose an available value.";
  if (issue.code === "too_few_items") return "Add at least one company contact.";
  if (issue.code === "required") return "This field is required.";
  return "Check this value and try again.";
}

export function createApplicantWidgets(
  Applicant: ComponentType<ApplicantProps>,
  notation: FormArrayNotation,
  callbacks: ApplicantWidgetCallbacks,
) {
  const host = document.createElement("div");
  const root = createRoot(host);
  let api: WidgetApi | undefined;

  function register(next: WidgetApi): void {
    api = next;
  }

  return {
    host,
    render(view: View) {
      flushSync(() =>
        root.render(<Applicant view={view} callbacks={callbacks} register={register} />),
      );
    },
    applyIssues(issues: readonly Issue[], answers: Answers) {
      let focusId: string | undefined;
      const repeatNames = new Set<string>();
      const mapped = mapFormIssues(answers, issues, {
        arrayNotation: notation,
        isField(name, issue) {
          const id = controlId(issue.path);
          const control = document.getElementById(id);
          if (!control || !host.contains(control)) return false;

          focusId ??= id;
          if (control.hasAttribute("data-repeat")) repeatNames.add(name);
          return true;
        },
      });
      const fields = Object.entries(mapped.fields).map(([name, found]) => ({
        name,
        message: found.map(issueMessage).join(" "),
        repeat: repeatNames.has(name),
      }));
      flushSync(() => api?.setIssues(fields));
      return { focusId, form: mapped.form };
    },
    submit() {
      return api?.submit();
    },
  };
}
