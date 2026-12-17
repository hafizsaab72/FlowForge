import { describe, expect, it, vi } from "vitest";
import { blockCopy, blockDrag, installCopyGuard, isEditable } from "../src/ui/lib/noCopy";

// Minimal element stand-ins (the tests run in node, without a DOM).
function el(tag: string, parent: unknown = null, isContentEditable = false) {
    return { nodeType: 1, tagName: tag.toUpperCase(), parentElement: parent, isContentEditable } as unknown as Element;
}

describe("copy guard", () => {
    it("treats inputs, textareas and contenteditable (and their children) as editable", () => {
        expect(isEditable(el("input"))).toBe(true);
        expect(isEditable(el("textarea"))).toBe(true);
        expect(isEditable(el("div", null, true))).toBe(true);
        expect(isEditable(el("span", el("textarea")))).toBe(true);
        expect(isEditable(el("p", el("div")))).toBe(false);
        expect(isEditable(null)).toBe(false);
    });

    it("blocks copying panel text but not text in a field", () => {
        const panel = { target: el("p"), preventDefault: vi.fn() };
        expect(blockCopy(panel, { activeElement: el("body") })).toBe(true);
        expect(panel.preventDefault).toHaveBeenCalledOnce();

        const field = { target: el("input"), preventDefault: vi.fn() };
        expect(blockCopy(field, { activeElement: el("input") })).toBe(false);
        expect(field.preventDefault).not.toHaveBeenCalled();

        // Copy from a focused field inside a Spectrum component (event retargeted to the host).
        const focused = { target: el("sp-textfield"), preventDefault: vi.fn() };
        expect(blockCopy(focused, { activeElement: el("textarea") })).toBe(false);
    });

    it("cancels every drag out of the panel", () => {
        const drag = { preventDefault: vi.fn() };
        expect(blockDrag(drag)).toBe(true);
        expect(drag.preventDefault).toHaveBeenCalledOnce();
    });

    it("listens for copy, cut and dragstart in the capture phase and can be removed", () => {
        const listeners = new Map<string, unknown>();
        const doc = {
            activeElement: null,
            addEventListener: vi.fn((type: string, fn: unknown, capture: boolean) => {
                expect(capture).toBe(true);
                listeners.set(type, fn);
            }),
            removeEventListener: vi.fn((type: string) => listeners.delete(type))
        } as unknown as Document;
        const remove = installCopyGuard(doc);
        expect([...listeners.keys()].sort()).toEqual(["copy", "cut", "dragstart"]);
        remove();
        expect(listeners.size).toBe(0);
    });
});
