import type { WorkflowNode } from "@rakazo/contracts";

type SourceNode = Pick<WorkflowNode, "id" | "name" | "type">;

function hasContent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(hasContent);
  if (typeof value === "object") return Object.values(value).some(hasContent);
  return true;
}

/**
 * Adds provenance and complete execution data while retaining the input shape
 * older workflows received from their optional Input Mapping configuration.
 */
export function buildWorkflowAgentInputs(input: {
  runInput: Record<string, unknown>;
  triggerSource: string;
  triggerNode?: SourceNode;
  predecessorOutputs: ReadonlyMap<string, Record<string, unknown>>;
  predecessorNodes?: ReadonlyMap<string, SourceNode>;
  mappedInputs?: Record<string, unknown>;
}): Record<string, unknown> {
  const outputs = [...input.predecessorOutputs.entries()].filter(([, output]) =>
    hasContent(output),
  );
  const mappedInputs = input.mappedInputs ?? {};
  const legacyInputs = Object.keys(mappedInputs).length
    ? mappedInputs
    : {
        inputs: input.runInput,
        predecessorOutputs: Object.fromEntries(outputs),
      };

  return {
    ...legacyInputs,
    workflowContext: {
      trigger: {
        source: input.triggerSource,
        ...(input.triggerNode?.id ? { nodeId: input.triggerNode.id } : {}),
        ...(input.triggerNode?.name ? { nodeName: input.triggerNode.name } : {}),
        ...(input.triggerNode?.type ? { nodeType: input.triggerNode.type } : {}),
        ...(Object.keys(input.runInput).length ? { input: input.runInput } : {}),
      },
      sources: outputs.map(([nodeId, output]) => {
        const source = input.predecessorNodes?.get(nodeId);
        return {
          nodeId,
          ...(source?.name ? { nodeName: source.name } : {}),
          nodeType: source?.type ?? "unknown",
          output,
        };
      }),
    },
  };
}
