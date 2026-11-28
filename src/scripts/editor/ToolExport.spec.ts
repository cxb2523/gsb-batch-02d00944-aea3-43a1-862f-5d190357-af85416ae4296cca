import { TechnologyTree } from "../Core/TechnologyTree";
import { Tool } from "../Core/Tool";
import { DERIVED_TOOL_FIELDS, serializeTool, toolToJson } from "./ToolExport";

function makeTool(techTree: TechnologyTree, id: string): Tool {
  return new Tool(
    id,
    `Tool ${id}`,
    "a test tool",
    2,
    25,
    7,
    [
      { tech: techTree.techMap["SHOVEL"], level: 1 },
      { tech: techTree.techMap["HAMMER"], level: 2 },
    ],
    true,
    "any",
    { x: 1, y: 0 },
    [
      [1, 0],
      [0, 1],
    ],
  );
}

describe("ToolExport", () => {
  test("serializes tech dependencies with their tech tree keys", () => {
    const techTree = new TechnologyTree();
    const tool = makeTool(techTree, "alpha");

    const data = serializeTool(tool, techTree);

    expect(data.techDepends).toEqual([
      { tech: "SHOVEL", level: 1 },
      { tech: "HAMMER", level: 2 },
    ]);
  });

  test("does not include runtime-derived fields", () => {
    const techTree = new TechnologyTree();
    const tool = makeTool(techTree, "alpha");

    // sanity: the live tool does carry the derived data
    expect(tool.orientedColMasks).toBeDefined();
    expect(typeof tool.costFunc).toBe("function");
    expect(typeof tool.powerFunc).toBe("function");

    const data = serializeTool(tool, techTree);
    for (const field of DERIVED_TOOL_FIELDS) {
      expect(data).not.toHaveProperty(field);
    }
    expect(JSON.parse(toolToJson(tool, techTree))).not.toHaveProperty(
      "orientedColMasks",
    );
  });

  test("export only contains the given tool, not other tools' data", () => {
    const techTree = new TechnologyTree();
    const first = makeTool(techTree, "first");
    const second = makeTool(techTree, "second");
    first.name = "First Tool";
    second.name = "Second Tool";
    second.collisionMask[0][0] = 0.5;

    const firstExport = JSON.parse(toolToJson(first, techTree));
    const secondExport = JSON.parse(toolToJson(second, techTree));

    expect(firstExport.id).toBe("first");
    expect(firstExport.name).toBe("First Tool");
    expect(secondExport.id).toBe("second");
    expect(secondExport.name).toBe("Second Tool");
    expect(firstExport.collisionMask).not.toEqual(secondExport.collisionMask);
  });

  test("mask edits made on the tool are reflected in the export", () => {
    const techTree = new TechnologyTree();
    const tool = makeTool(techTree, "alpha");

    tool.collisionMask[0][1] = 0.75;
    tool.offset.x = 3;

    const data = serializeTool(tool, techTree);
    expect(data.collisionMask).toEqual([
      [1, 0.75],
      [0, 1],
    ]);
    expect(data.offset).toEqual({ x: 3, y: 0 });
  });
});
