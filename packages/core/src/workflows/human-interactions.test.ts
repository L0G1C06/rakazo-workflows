import type { WorkflowHumanInteraction } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { validateWorkflowHumanInput } from "./human-interactions.js";

const fields: WorkflowHumanInteraction["fields"] = [
  { id: "name", label: "Name", type: "short_text", description: "", required: true, options: [] },
  {
    id: "region",
    label: "Region",
    type: "single_select",
    description: "",
    required: true,
    options: ["east", "west"],
  },
  {
    id: "services",
    label: "Services",
    type: "multi_select",
    description: "",
    required: false,
    options: ["cache", "queue"],
  },
  {
    id: "approved",
    label: "Confirmed",
    type: "confirmation",
    description: "",
    required: true,
    options: [],
  },
];

describe("validateWorkflowHumanInput", () => {
  it("accepts typed values and rejects invalid or missing fields", () => {
    expect(
      validateWorkflowHumanInput(fields, {
        name: "Redis",
        region: "east",
        services: ["cache"],
        approved: true,
      }),
    ).toEqual({
      valid: true,
      values: { name: "Redis", region: "east", services: ["cache"], approved: true },
    });
    expect(validateWorkflowHumanInput(fields, { region: "east", approved: true })).toEqual({
      valid: false,
      message: "Name is required.",
    });
    expect(
      validateWorkflowHumanInput(fields, {
        name: "Redis",
        region: "north",
        approved: true,
      }),
    ).toEqual({
      valid: false,
      message: "Region must use one of the listed options.",
    });
    expect(
      validateWorkflowHumanInput(fields, {
        name: "Redis",
        region: "east",
        extra: "ignored?",
        approved: true,
      }),
    ).toEqual({ valid: false, message: "The response contains an unknown field." });
  });

  it("validates numeric, date, structured, multi-select, and default values", () => {
    expect(
      validateWorkflowHumanInput(
        [
          {
            id: "count",
            label: "Count",
            type: "number",
            description: "",
            required: true,
            options: [],
            min: 1,
            max: 5,
          },
          {
            id: "date",
            label: "Date",
            type: "date",
            description: "",
            required: true,
            options: [],
          },
          {
            id: "settings",
            label: "Settings",
            type: "structured",
            description: "",
            required: true,
            options: [],
          },
          {
            id: "services",
            label: "Services",
            type: "multi_select",
            description: "",
            required: true,
            options: ["cache", "queue"],
          },
          {
            id: "region",
            label: "Region",
            type: "short_text",
            description: "",
            required: true,
            options: [],
            defaultValue: "east",
          },
        ],
        {
          count: 3,
          date: "2026-12-18",
          settings: { replicas: 2 },
          services: ["cache", "queue"],
        },
      ),
    ).toEqual({
      valid: true,
      values: {
        count: 3,
        date: "2026-12-18",
        settings: { replicas: 2 },
        services: ["cache", "queue"],
        region: "east",
      },
    });
    expect(
      validateWorkflowHumanInput(
        [
          {
            id: "count",
            label: "Count",
            type: "number",
            description: "",
            required: true,
            options: [],
            min: 1,
            max: 5,
          },
        ],
        { count: 6 },
      ),
    ).toEqual({ valid: false, message: "Count must be a valid number." });
  });
});
