import { defineForm } from "@makerkit/forms";
import type { Answers } from "@makerkit/forms";
import { evaluateProgress } from "@makerkit/forms-core";
import { describe, expect, it } from "vite-plus/test";
import { createFormSession, inspectFormAnswers } from "../src/index.ts";

const definition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "setup",
      fields: [
        { id: "includeTravel", type: "boolean", label: "Include travel" },
        {
          id: "location",
          type: "text",
          label: "Location",
          visibleWhen: { field: "includeTravel", equals: true },
        },
        {
          id: "teams",
          type: "repeat",
          label: "Teams",
          maxItems: 2,
          fields: [
            { id: "onsite", type: "boolean", label: "On site" },
            {
              id: "visits",
              type: "repeat",
              label: "Visits",
              maxItems: 2,
              fields: [
                { id: "overnight", type: "boolean", label: "Staying overnight" },
                {
                  id: "hotel",
                  type: "text",
                  label: "Hotel",
                  visibleWhen: {
                    op: "all",
                    conditions: [
                      { field: "overnight", equals: true },
                      { field: "onsite", source: "parent", equals: true },
                    ],
                  },
                },
                {
                  id: "rooms",
                  type: "repeat",
                  label: "Rooms",
                  maxItems: 2,
                  visibleWhen: { field: "overnight", equals: true },
                  fields: [{ id: "guest", type: "text", label: "Guest" }],
                },
              ],
            },
          ],
        },
      ],
      branches: [{ when: { field: "includeTravel", equals: false }, to: null }],
    },
    {
      id: "confirmation",
      fields: [{ id: "note", type: "text", label: "Travel notes" }],
    },
  ],
});

function team(id: string, onsite: boolean, overnight: boolean) {
  return {
    id,
    values: {
      onsite,
      visits: [
        {
          id: "visit",
          values: {
            overnight,
            hotel: "River House",
            rooms: [{ id: "room", values: { guest: "Ada" } }],
          },
        },
      ],
    },
  };
}

describe("inspectFormAnswers", () => {
  it("projects only active fields and reports transitions by stable path after reordering", () => {
    const previousAnswers = {
      includeTravel: true,
      location: "Denver",
      note: "Rail instead of flights",
      teams: [team("north", true, true), team("south", true, true)],
    };
    const answers = {
      ...previousAnswers,
      includeTravel: false,
      teams: [team("south", true, false), team("north", false, true)],
    };
    const previousProgress = evaluateProgress(definition, previousAnswers);
    const progress = evaluateProgress(definition, answers);

    const result = inspectFormAnswers({ definition, answers, progress, previousProgress });

    expect(result.activeAnswers).toEqual({
      includeTravel: false,
      teams: [
        {
          id: "south",
          values: { onsite: true, visits: [{ id: "visit", values: { overnight: false } }] },
        },
        {
          id: "north",
          values: {
            onsite: false,
            visits: [
              {
                id: "visit",
                values: { overnight: true, rooms: [{ id: "room", values: { guest: "Ada" } }] },
              },
            ],
          },
        },
      ],
    });
    expect(result.inactivePaths).toEqual([
      ["location"],
      ["teams", "south", "visits", "visit", "hotel"],
      ["teams", "south", "visits", "visit", "rooms"],
      ["teams", "north", "visits", "visit", "hotel"],
      ["note"],
    ]);
    expect(result.newlyInactivePaths).toEqual(result.inactivePaths);
    expect(result.unresolvedPaths).toEqual([]);
    expect(answers.teams[0]?.values.visits[0]?.values.hotel).toBe("River House");

    const session = createFormSession({
      initial: { form: { id: "form", revisionId: "revision" }, answers },
      transport: {
        async submit() {
          throw new Error("The test only edits local answers.");
        },
      },
    });
    for (const path of result.inactivePaths) {
      session.setAnswerAt(path, undefined);
    }
    expect(session.getSnapshot().answers).toEqual(result.activeAnswers);

    const unchanged = inspectFormAnswers({
      definition,
      answers,
      progress,
      previousProgress: progress,
    });
    expect(unchanged.newlyInactivePaths).toEqual([]);
  });

  it("keeps unevaluated rows out of both the projection and clearable paths", () => {
    const answers = {
      includeTravel: true,
      teams: [team("north", true, true), team("south", true, true)],
    };
    const progress = evaluateProgress(definition, answers);

    const newerAnswers = {
      ...answers,
      teams: [team("new", true, false), ...answers.teams],
    };
    const result = inspectFormAnswers({ definition, answers: newerAnswers, progress });

    expect(result.activeAnswers).toEqual({ includeTravel: true });
    expect(result.inactivePaths).toEqual([]);
    expect(result.unresolvedPaths).toEqual([["teams"]]);

    const validNewerAnswers = {
      ...answers,
      teams: [team("new", true, false), team("north", true, true)],
    };
    const partial = inspectFormAnswers({ definition, answers: validNewerAnswers, progress });
    expect(partial.activeAnswers.teams).toEqual([team("north", true, true)]);
    expect(partial.inactivePaths).toEqual([]);
    expect(partial.unresolvedPaths).toEqual([["teams", "new"]]);
  });

  it("preserves draft selection order inside an active repeat row", () => {
    const plan = defineForm({
      formatVersion: 2,
      steps: [
        {
          id: "registration",
          fields: [
            {
              id: "attendees",
              type: "repeat",
              label: "Attendees",
              maxItems: 3,
              fields: [
                {
                  id: "sessions",
                  type: "multi_choice",
                  label: "Sessions",
                  options: [
                    { id: "alpha", label: "Alpha" },
                    { id: "zulu", label: "Zulu" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const answers: Answers = {
      attendees: [{ id: "guest", values: { sessions: ["zulu", "alpha"] } }],
    };

    const progress = evaluateProgress(plan, answers);
    const result = inspectFormAnswers({ definition: plan, answers, progress });
    expect(result.activeAnswers).toEqual(answers);
  });

  it("supports flat definitions and keeps validation separate from field activity", () => {
    const flat = defineForm({
      formatVersion: 1,
      fields: [{ id: "email", type: "email", label: "Email", required: true }],
    });
    const answers: Answers = { email: "unfinished@", extra: "unknown" };
    const progress = evaluateProgress(flat, answers);
    expect(progress.complete).toBe(false);

    const result = inspectFormAnswers({ definition: flat, answers, progress });
    expect(result.activeAnswers).toEqual({ email: "unfinished@" });
    expect(result.inactivePaths).toEqual([]);
    expect(result.newlyInactivePaths).toEqual([]);
  });
});
