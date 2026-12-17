import { defineForm } from "@makerkit/forms";

export const fundingDefinition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "activity",
      layout: [
        { type: "heading", text: "Tell us about the activity" },
        { type: "field", field: "title" },
        { type: "field", field: "format" },
        { type: "field", field: "destination" },
        { type: "field", field: "startDate" },
      ],
      fields: [
        { id: "title", type: "text", label: "Activity name", required: true },
        {
          id: "format",
          type: "choice",
          label: "Attendance format",
          required: true,
          options: [
            { id: "remote", label: "Online" },
            { id: "travel", label: "In person" },
          ],
        },
        {
          id: "destination",
          type: "text",
          label: "Destination",
          visibleWhen: { field: "format", equals: "travel" },
          requiredWhen: { field: "format", equals: "travel" },
        },
        { id: "startDate", type: "date", label: "Start date", required: true },
      ],
    },
    {
      id: "budget",
      layout: [
        { type: "heading", text: "Build your budget" },
        { type: "field", field: "expenses" },
        { type: "field", field: "total" },
        { type: "field", field: "justification" },
      ],
      fields: [
        {
          id: "expenses",
          type: "repeat",
          label: "Expense",
          minItems: 1,
          maxItems: 8,
          fields: [
            { id: "item", type: "text", label: "Description", required: true },
            {
              id: "cents",
              type: "number",
              label: "Amount in cents",
              required: true,
              constraints: { min: 1, max: 1000000, integer: true },
            },
          ],
        },
        {
          id: "total",
          type: "calculated",
          label: "Requested total",
          formula: { op: "sum", group: "expenses", field: "cents" },
        },
        {
          id: "justification",
          type: "text",
          label: "Budget justification",
          visibleWhen: { field: "total", op: "gte", value: 150000 },
          requiredWhen: { field: "total", op: "gte", value: 150000 },
        },
      ],
    },
  ],
});
