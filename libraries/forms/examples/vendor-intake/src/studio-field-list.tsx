import type { DragEvent } from "react";
import type { FlowField } from "@makerkit/forms";
import type {
  StudioFieldAddress,
  StudioFieldScope,
  StudioPlacement,
} from "@makerkit/forms-client/authoring";

interface FieldListProps {
  readonly fields: readonly FlowField[];
  readonly scope: StudioFieldScope;
  readonly selected: StudioFieldAddress | null;
  readonly dragging: boolean;
  choose(this: void, node: StudioFieldAddress): void;
  beginDrag(this: void, event: DragEvent, node: StudioFieldAddress): void;
  finishDrag(this: void): void;
  drop(this: void, event: DragEvent, destination: StudioPlacement): void;
}

export function StudioFieldList({ fields, scope, ...interaction }: FieldListProps) {
  const { dragging, selected, choose, beginDrag, finishDrag, drop } = interaction;
  return (
    <ul className="studio-field-list">
      {fields.map((field) => {
        const target = { ...scope, fieldId: field.id };
        return (
          <li key={field.id}>
            <button
              className="studio-field-card"
              type="button"
              aria-pressed={JSON.stringify(target) === JSON.stringify(selected)}
              onClick={() => choose(target)}
              draggable
              onDragStart={(event) => beginDrag(event, target)}
              onDragEnd={finishDrag}
              onDragOver={(event) => {
                if (dragging) event.preventDefault();
              }}
              onDrop={(event) => drop(event, { ...scope, before: field.id })}
            >
              <span>{field.label}</span>
              <small>
                {field.type.replaceAll("_", " ")}
                {"required" in field && field.required ? " · Required" : ""}
                {field.visibleWhen ? " · Conditional" : ""}
              </small>
            </button>
            {field.type === "repeat" ? (
              <StudioFieldList
                fields={field.fields}
                scope={{
                  stepId: scope.stepId,
                  groups: [...(scope.groups ?? []), field.id],
                }}
                {...interaction}
              />
            ) : null}
          </li>
        );
      })}
      <li
        className={dragging ? "studio-drop-target active" : "studio-drop-target"}
        aria-hidden="true"
        data-drop-scope={scope.groups?.join("/") ?? scope.stepId}
        onDragOver={(event) => {
          if (dragging) event.preventDefault();
        }}
        onDrop={(event) => drop(event, scope)}
      >
        Add field here
      </li>
    </ul>
  );
}
