import { TechnologyTree } from "../Core/TechnologyTree";
import { Tool } from "../Core/Tool";

/**
 * Fields that only exist at runtime. They are derived from the editable tool
 * data (e.g. the oriented collision masks are built from collisionMask/offset
 * in the Tool constructor) and must never be written back into an export.
 */
export const DERIVED_TOOL_FIELDS = [
  "orientedColMasks",
  "costFunc",
  "powerFunc",
] as const;

/**
 * Serialize a single tool into the plain JSON shape used by tools.json.
 *
 * - Only the given tool is included, never data from any other tool.
 * - Tech dependencies are represented by their key in the technology tree
 *   (a string id) instead of the runtime Technology object references.
 * - Runtime-only derived fields are stripped out.
 */
export function serializeTool(
  tool: Tool,
  techTree: TechnologyTree,
): Record<string, unknown> {
  const data = { ...tool } as Record<string, unknown>;

  data.techDepends = tool.techDepends.map((td) => ({
    tech: techTree.keyFor(td.tech),
    level: td.level,
  }));

  for (const field of DERIVED_TOOL_FIELDS) {
    delete data[field];
  }

  return data;
}

export function toolToJson(tool: Tool, techTree: TechnologyTree): string {
  return JSON.stringify(serializeTool(tool, techTree), null, 2);
}
