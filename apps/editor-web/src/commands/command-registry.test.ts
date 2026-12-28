import { describe, expect, it } from "vitest";

import {
  buildSnapshot,
  createEventRecorder,
  FakeServiceClient,
  firstClipRef,
  sequentialIds,
} from "../test-support/fake-service.js";
import { createEditorStore } from "../store/editor-store.js";
import { createCommandRegistry } from "./command-registry.js";
import { CORE_COMMAND_IDS, createCoreCommandRegistry } from "./core-commands.js";
import { matchesShortcut, toAriaKeyShortcut, toDisplayShortcut } from "./shortcuts.js";

const key = (
  value: string,
  modifiers: Partial<Record<"ctrlKey" | "metaKey" | "shiftKey" | "altKey", boolean>> = {},
) => ({
  key: value,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...modifiers,
});

describe("shortcuts", () => {
  it("maps Mod to Control off Apple platforms and to Meta on Apple platforms", () => {
    expect(matchesShortcut(key("z", { ctrlKey: true }), "Mod+Z", false)).toBe(true);
    expect(matchesShortcut(key("z", { metaKey: true }), "Mod+Z", false)).toBe(false);
    expect(matchesShortcut(key("z", { metaKey: true }), "Mod+Z", true)).toBe(true);
    expect(matchesShortcut(key("Z", { ctrlKey: true, shiftKey: true }), "Mod+Z", false)).toBe(
      false,
    );
    expect(matchesShortcut(key("Z", { ctrlKey: true, shiftKey: true }), "Mod+Shift+Z", false)).toBe(
      true,
    );
  });

  it("formats ARIA and visible shortcut labels", () => {
    expect(toAriaKeyShortcut("Mod+Shift+Z", false)).toBe("Control+Shift+Z");
    expect(toAriaKeyShortcut("Mod+S", true)).toBe("Meta+S");
    expect(toAriaKeyShortcut("Delete", false)).toBe("Delete");
    expect(toDisplayShortcut("Mod+Shift+Z", false)).toBe("Ctrl+Shift+Z");
    expect(toDisplayShortcut("Mod+Shift+Z", true)).toBe("⌘⇧Z");
  });
});

describe("command registry", () => {
  const noop = { group: "project" as const, isEnabled: () => true, run: () => {} };

  it("rejects duplicate command IDs and conflicting shortcuts", () => {
    const registry = createCommandRegistry([
      { ...noop, id: "a", label: "A", shortcuts: ["Mod+S"] },
    ]);
    expect(() => registry.register({ ...noop, id: "a", label: "A2", shortcuts: [] })).toThrow(
      /already registered/,
    );
    expect(() => registry.register({ ...noop, id: "b", label: "B", shortcuts: ["mod+s"] })).toThrow(
      /already bound/,
    );
  });

  it("does not run disabled commands", async () => {
    let runs = 0;
    const registry = createCommandRegistry([
      {
        ...noop,
        id: "a",
        label: "A",
        shortcuts: [],
        isEnabled: () => false,
        run: () => void runs++,
      },
    ]);
    expect(await registry.execute("a", {})).toBe(false);
    expect(await registry.execute("missing", {})).toBe(false);
    expect(runs).toBe(0);
  });

  it("resolves core commands by shortcut and derives enablement from store state", async () => {
    const client = new FakeServiceClient(buildSnapshot());
    const store = createEditorStore({
      client,
      connectEvents: createEventRecorder().connectEvents,
      createId: sequentialIds(),
    });
    const registry = createCoreCommandRegistry();
    const context = { store };

    expect(registry.findByShortcut(key("y", { ctrlKey: true }), false)?.id).toBe(
      CORE_COMMAND_IDS.redo,
    );
    expect(registry.findByShortcut(key("Backspace"), false)?.id).toBe(
      CORE_COMMAND_IDS.deleteSelection,
    );
    expect(registry.isEnabled(CORE_COMMAND_IDS.save, context)).toBe(false);

    await store.openProject("p");
    const snapshot = store.getState().project.snapshot;
    if (snapshot === null) throw new Error("No project open");
    expect(registry.isEnabled(CORE_COMMAND_IDS.save, context)).toBe(true);
    expect(registry.isEnabled(CORE_COMMAND_IDS.undo, context)).toBe(false);
    expect(registry.isEnabled(CORE_COMMAND_IDS.deleteSelection, context)).toBe(false);

    store.setSelection([firstClipRef(snapshot)]);
    expect(await registry.execute(CORE_COMMAND_IDS.deleteSelection, context)).toBe(true);
    expect(client.callsTo("applyCommand")[0]?.args[1]).toMatchObject({
      command: {
        type: "delete_clip",
        variantId: snapshot.activeVariantId,
        ...firstClipRef(snapshot),
      },
    });
    expect(registry.isEnabled(CORE_COMMAND_IDS.undo, context)).toBe(true);
  });
});
