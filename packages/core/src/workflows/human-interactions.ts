import type { WorkflowHumanInteraction } from "@rakazo/contracts";

type InteractionField = WorkflowHumanInteraction["fields"][number];

export function validateWorkflowHumanInput(
  fields: readonly InteractionField[],
  submitted: Record<string, unknown>,
): { valid: true; values: Record<string, unknown> } | { valid: false; message: string } {
  const allowed = new Set(fields.map((field) => field.id));
  if (Object.keys(submitted).some((key) => !allowed.has(key)))
    return { valid: false, message: "The response contains an unknown field." };

  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const value = Object.hasOwn(submitted, field.id) ? submitted[field.id] : field.defaultValue;
    const missing =
      value === undefined ||
      value === null ||
      value === "" ||
      (typeof value === "string" && value.trim() === "") ||
      (Array.isArray(value) && value.length === 0);
    if (missing && field.required) return { valid: false, message: `${field.label} is required.` };
    if (missing) continue;

    switch (field.type) {
      case "short_text":
      case "long_text":
        if (typeof value !== "string")
          return { valid: false, message: `${field.label} must be text.` };
        if (
          (field.min !== undefined && value.length < field.min) ||
          (field.max !== undefined && value.length > field.max)
        )
          return { valid: false, message: `${field.label} has an invalid length.` };
        break;
      case "number":
        if (
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          (field.min !== undefined && value < field.min) ||
          (field.max !== undefined && value > field.max)
        )
          return { valid: false, message: `${field.label} must be a valid number.` };
        break;
      case "single_select":
        if (typeof value !== "string" || !field.options.includes(value))
          return { valid: false, message: `${field.label} must use one of the listed options.` };
        break;
      case "multi_select":
        if (
          !Array.isArray(value) ||
          value.some((option) => typeof option !== "string" || !field.options.includes(option))
        )
          return { valid: false, message: `${field.label} contains an invalid option.` };
        break;
      case "confirmation":
        if (typeof value !== "boolean")
          return { valid: false, message: `${field.label} must be confirmed or declined.` };
        break;
      case "date":
        if (
          typeof value !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) ||
          new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value
        )
          return { valid: false, message: `${field.label} must be a valid date.` };
        break;
      case "structured":
        if (!value || typeof value !== "object" || Array.isArray(value))
          return { valid: false, message: `${field.label} must be a JSON object.` };
        break;
    }
    values[field.id] = value;
  }
  return { valid: true, values };
}
