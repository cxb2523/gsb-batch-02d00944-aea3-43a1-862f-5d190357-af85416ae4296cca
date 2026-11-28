import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";

import { createGrowthFunction } from "../Core/Common";
import { TechnologyTree } from "../Core/TechnologyTree";
import { Tool } from "../Core/Tool";
import { ToolsInventory } from "../Core/ToolsInventory";
import { ObjectUrlManager } from "./ObjectUrlManager";
import { toolToJson } from "./ToolExport";

export const TABS = ["draw", "view", "chart"] as const;
export type EditorTab = (typeof TABS)[number];

/**
 * Holds the single source of truth for the tool editor: the inventory/tech
 * tree own every tool, and every tab and field reads through `currTool`, so
 * switching or creating a tool is reflected everywhere on the next render.
 */
export function useToolEditor() {
  const techTree = reactive(new TechnologyTree());
  const tools = reactive(new ToolsInventory(techTree));

  const currToolId = ref(tools.tools[0].id);
  const activeTab = ref<EditorTab>("draw");

  const currTool = computed(() => tools.toolsMap[currToolId.value]);

  // Mirrors the editable id field and keeps the inventory lookup map in sync.
  const ID = computed({
    get() {
      return (
        Object.keys(tools.toolsMap).find((k) => k === currToolId.value) || ""
      );
    },
    set(value: string) {
      if (!value || value === currToolId.value) return;
      if (Object.prototype.hasOwnProperty.call(tools.toolsMap, value)) return;

      const tool = currTool.value;
      delete tools.toolsMap[currToolId.value];
      tool.id = value;
      tools.toolsMap[value] = tool;
      currToolId.value = value;
    },
  });

  function addNew(id: string): Tool {
    const newTool = new Tool(
      id,
      "New Tool",
      "",
      0,
      0,
      0,
      [],
      false,
      "any",
      { x: 0, y: 0 },
      [[0]],
    );

    tools.toolsMap[id] = newTool;
    tools.tools.push(newTool);
    currToolId.value = id;
    return newTool;
  }

  // ----- growth functions -------------------------------------------------
  watch(
    [
      () => currTool.value.costFunctionType,
      () => currTool.value.costCoefficients,
    ],
    ([funcType, coefficients]) => {
      currTool.value.costFunc = createGrowthFunction(funcType, coefficients);
    },
    { deep: true },
  );

  watch(
    [
      () => currTool.value.powerFunctionType,
      () => currTool.value.powerCoefficients,
    ],
    ([funcType, coefficients]) => {
      currTool.value.powerFunc = createGrowthFunction(funcType, coefficients);
    },
    { deep: true },
  );

  // ----- export -----------------------------------------------------------
  const urlManager = new ObjectUrlManager();

  function exportTool(): { url: string; filename: string } {
    const textData = toolToJson(currTool.value, techTree);
    const blobData = new Blob([textData], { type: "application/json" });
    const url = urlManager.createUrl(blobData);
    return { url, filename: `${ID.value}.json` };
  }

  onBeforeUnmount(() => {
    urlManager.release();
  });

  return {
    techTree,
    tools,
    currToolId,
    currTool,
    activeTab,
    ID,
    addNew,
    exportTool,
    urlManager,
  };
}
