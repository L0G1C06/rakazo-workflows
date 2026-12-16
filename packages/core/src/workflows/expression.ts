type WorkflowValueContext = {
  input: Record<string, unknown>;
  variables?: Record<string, unknown>;
  predecessorOutputs: ReadonlyMap<string, Record<string, unknown>>;
};

const REFERENCE = /^\{\{(inputs|variables|nodes\.([\w-]+)\.output)(?:\.([\w.-]+))?\}\}$/;
const REFERENCE_PART = /\{\{(inputs|variables|nodes\.([\w-]+)\.output)(?:\.([\w.-]+))?\}\}/g;
const FORBIDDEN_PATH_PARTS = new Set(["__proto__", "prototype", "constructor"]);

function readPath(value: unknown, path: string): unknown {
  if (!path) return value;
  let current = value;
  for (const part of path.split(".")) {
    if (FORBIDDEN_PATH_PARTS.has(part) || !part) throw new Error("Invalid workflow data path");
    if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function referenceValue(reference: string, context: WorkflowValueContext): unknown {
  const match = REFERENCE.exec(reference);
  if (!match) throw new Error("Invalid workflow data reference");
  const [, root, nodeId, path = ""] = match;
  if (root === "inputs") return readPath(context.input, path);
  if (root === "variables") return readPath(context.variables ?? {}, path);
  const output = nodeId ? context.predecessorOutputs.get(nodeId) : undefined;
  if (!output) throw new Error("Workflow data reference is not available from a predecessor");
  return readPath(output, path);
}

export function resolveWorkflowValue(value: unknown, context: WorkflowValueContext): unknown {
  if (typeof value === "string") {
    const exact = REFERENCE.exec(value);
    if (exact) return referenceValue(value, context);
    return value.replace(REFERENCE_PART, (reference) => {
      const resolved = referenceValue(reference, context);
      if (resolved === undefined || resolved === null) return "";
      if (typeof resolved === "object") return JSON.stringify(resolved);
      return String(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((entry) => resolveWorkflowValue(entry, context));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, resolveWorkflowValue(child, context)]),
    );
  return value;
}

function parseOperand(text: string, context: WorkflowValueContext): unknown {
  const trimmed = text.trim();
  if (REFERENCE.test(trimmed)) return referenceValue(trimmed, context);
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  )
    return trimmed.slice(1, -1);
  throw new Error("Invalid workflow expression");
}

export function evaluateWorkflowCondition(
  expression: string,
  context: WorkflowValueContext,
): boolean {
  const match = expression.match(/^\s*(.*?)\s*(contains|===|!==|==|!=|>=|<=|>|<)\s*(.*?)\s*$/);
  if (!match) {
    const value = parseOperand(expression, context);
    return Boolean(value);
  }
  const [, leftText = "", operator = "", rightText = ""] = match;
  const left = parseOperand(leftText, context);
  const right = parseOperand(rightText, context);
  switch (operator) {
    case "==":
    case "===":
      return left === right;
    case "!=":
    case "!==":
      return left !== right;
    case ">":
      return typeof left === "number" && typeof right === "number" && left > right;
    case ">=":
      return typeof left === "number" && typeof right === "number" && left >= right;
    case "<":
      return typeof left === "number" && typeof right === "number" && left < right;
    case "<=":
      return typeof left === "number" && typeof right === "number" && left <= right;
    case "contains":
      return typeof left === "string"
        ? left.includes(String(right))
        : Array.isArray(left) && left.some((entry) => entry === right);
    default:
      return false;
  }
}
