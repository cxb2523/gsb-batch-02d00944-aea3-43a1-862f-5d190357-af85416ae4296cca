import { createRenderer, defineComponent, h, isProxy, toRaw } from "vue";

import { DERIVED_TOOL_FIELDS, toolToJson } from "./ToolExport";
import { useToolEditor } from "./useToolEditor";

class FakeBlob {
  constructor(public readonly parts: unknown[]) {}
}

type EditorApi = ReturnType<typeof useToolEditor>;

// No-op renderer: lets a component (and its lifecycle hooks) run in node
// without pulling in a DOM environment.
const noopRenderer = createRenderer({
  insert: () => undefined,
  remove: () => undefined,
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText: () => undefined,
  setElementText: () => undefined,
  parentNode: () => ({}),
  nextSibling: () => null,
  querySelector: () => null,
  setScopeId: () => undefined,
  cloneNode: () => ({}),
  insertStaticContent: () => [{}, null],
  patchProp: () => undefined,
});

/**
 * Mounts the composable inside a headless component instance so that
 * onBeforeUnmount (the object-URL cleanup) runs when the app unmounts.
 */
function mountEditor(
  run: (api: EditorApi, revocations: string[]) => void,
): string[] {
  const revocations: string[] = [];
  let createdCount = 0;

  const global = globalThis as { Blob?: unknown; URL?: unknown };
  const realBlob = global.Blob;
  const realURL = global.URL;
  global.Blob = FakeBlob;
  global.URL = {
    createObjectURL: () => `blob:fake/${createdCount++}`,
    revokeObjectURL: (url: string) => revocations.push(url),
  };

  let api: EditorApi;
  const Host = defineComponent({
    setup() {
      api = useToolEditor();
      return () => h("div");
    },
  });

  const app = noopRenderer.createApp(Host);
  try {
    app.mount({} as Element);
    run(api!, revocations);
    app.unmount();
    return revocations;
  } finally {
    global.Blob = realBlob;
    global.URL = realURL;
  }
}

function readExport(editor: EditorApi): string {
  return toolToJson(editor.currTool.value, editor.techTree);
}

describe("useToolEditor data flow", () => {
  test("switching tools synchronizes the current tool and its fields", () => {
    mountEditor((editor) => {
      const first = editor.currTool.value;
      expect(editor.currToolId.value).toBe(first.id);

      first.collisionMask[0][0] = 0.5;
      const second = editor.tools.tools[1];
      second.collisionMask[0][0] = 0.25;

      editor.currToolId.value = second.id;
      expect(editor.currTool.value.id).toBe(second.id);
      expect(editor.currTool.value.collisionMask[0][0]).toBe(0.25);
      expect(editor.ID.value).toBe(second.id);

      // switching back restores the first tool's own mask, not a copy
      editor.currToolId.value = first.id;
      expect(editor.currTool.value.id).toBe(first.id);
      expect(editor.currTool.value.collisionMask[0][0]).toBe(0.5);
    });
  });

  test("a newly created tool is independent and becomes current", () => {
    const revocations = mountEditor((editor) => {
      const previous = editor.currTool.value;
      previous.collisionMask[0][0] = 0.9;

      const created = editor.addNew("brandnew");

      expect(editor.currTool.value.id).toBe("brandnew");
      expect(editor.currToolId.value).toBe("brandnew");
      // reactive proxy wraps the same underlying Tool instance
      expect(toRaw(editor.tools.toolsMap.brandnew)).toBe(created);
      expect(editor.tools.tools.map(toRaw)).toContain(created);
      // the new tool starts from its own blank mask, not the old tool's
      expect(created.collisionMask).toEqual([[0]]);
      expect(created.collisionMask).not.toBe(previous.collisionMask);

      const download = editor.exportTool();
      expect(download.filename).toBe("brandnew.json");
      const exported = JSON.parse(readExport(editor));
      expect(exported.id).toBe("brandnew");
      expect(exported.collisionMask).toEqual([[0]]);
      expect(exported.name).toBe("New Tool");
    });
    // the export URL created above is released on unmount
    expect(revocations).toHaveLength(1);
  });

  test("mask edits are written back to the current tool and exported", () => {
    mountEditor((editor) => {
      const tool = editor.currTool.value;

      tool.collisionMask[0][0] = 1;
      tool.collisionMask.push([0, 0.4]);
      tool.offset.x = 2;

      const data = JSON.parse(readExport(editor));
      expect(data.id).toBe(tool.id);
      expect(data.collisionMask).toEqual([[1], [0, 0.4]]);
      expect(data.offset).toEqual({ x: 2, y: 0 });
    });
  });

  test("export contains only the current tool with tech keys, no derived fields", () => {
    mountEditor((editor) => {
      const tool = editor.currTool.value;
      const other = editor.tools.tools[1];

      const data = JSON.parse(readExport(editor));

      expect(data.id).toBe(tool.id);
      expect(data.id).not.toBe(other.id);
      expect(Array.isArray(data.techDepends)).toBe(true);
      for (const depend of data.techDepends) {
        expect(typeof depend.tech).toBe("string");
        expect(editor.techTree.techMap[depend.tech]).toBeDefined();
        expect(typeof depend.level).toBe("number");
      }
      for (const field of DERIVED_TOOL_FIELDS) {
        expect(data).not.toHaveProperty(field);
      }
    });
  });

  test("repeated exports release the previous object URLs, unmount releases the last", () => {
    const revocations = mountEditor((editor, log) => {
      const first = editor.exportTool();
      const second = editor.exportTool();
      const third = editor.exportTool();

      expect(first.url).not.toBe(second.url);
      expect(second.url).not.toBe(third.url);
      // each export revokes the URL from the previous export
      expect(log).toEqual([first.url, second.url]);
      expect(editor.urlManager.url).toBe(third.url);
    });
    // app.unmount() triggers the cleanup that releases the last active URL
    expect(revocations).toHaveLength(3);
  });

  test("renaming the tool id keeps the same tool selected and exportable", () => {
    mountEditor((editor) => {
      const tool = toRaw(editor.currTool.value);
      editor.ID.value = "renamed-id";

      expect(toRaw(editor.currTool.value)).toBe(tool);
      expect(editor.currToolId.value).toBe("renamed-id");
      expect(toRaw(editor.tools.toolsMap["renamed-id"])).toBe(tool);

      const data = JSON.parse(readExport(editor));
      expect(data.id).toBe("renamed-id");
    });
  });

  test("editor state is reactive through the composable", () => {
    mountEditor((editor) => {
      expect(isProxy(editor.tools)).toBe(true);
      expect(isProxy(editor.currTool.value)).toBe(true);
    });
  });
});
