import { describe, expect, it } from "vitest";
import {
    clampOffset,
    estimateLines,
    estimateMaxChars,
    growBox,
    hexToRgb,
    inferRoles,
    insideRect,
    looksCentred,
    mapColor,
    missingProtected,
    movableWidth,
    normalizeHex,
    paragraphRanges,
    placeLeft,
    planAdapt,
    remapRunLengths,
    rgbToHex,
    runFitLadder,
    safeSpan,
    tokenMap,
    transformRect,
    widenSpan,
    type FitMeasurer
} from "../src/models/logic";

describe("colours", () => {
    it("normalises hex forms", () => {
        expect(normalizeHex("#fff")).toBe("#FFFFFF");
        expect(normalizeHex("2dd4a7")).toBe("#2DD4A7");
        expect(normalizeHex("#0f1a2eff")).toBe("#0F1A2E");
        expect(normalizeHex("#12")).toBeNull();
        expect(normalizeHex("zzzzzz")).toBeNull();
    });

    it("round-trips rgb and hex", () => {
        expect(rgbToHex({ red: 1, green: 1, blue: 1 })).toBe("#FFFFFF");
        expect(rgbToHex(hexToRgb("#2DD4A7"))).toBe("#2DD4A7");
        expect(rgbToHex({ red: 2, green: -1, blue: 0.5 })).toBe("#FF0080");
    });

    it("maps only exact token matches and ignores no-op pairs", () => {
        const map = tokenMap([
            { from: "#ffffff", to: "#0F1A2E" },
            { from: "#2DD4A7", to: "#2dd4a7" },
            { from: "not-a-colour", to: "#000000" }
        ]);
        expect(mapColor("#FFF", map)).toBe("#0F1A2E");
        expect(mapColor("#2DD4A7", map)).toBeNull();
        expect(mapColor("#FFFFFE", map)).toBeNull();
        expect(map.size).toBe(2);
    });
});

describe("roles", () => {
    it("infers headline, cta, body, legal and other for the sample master", () => {
        const page = { width: 1080, height: 1080 };
        const b = (y: number, h = 40) => ({ x: 100, y, width: 800, height: h });
        const roles = inferRoles(
            [
                { id: "brand", text: "Lumina", fontSize: 40, bounds: b(110), onShape: false },
                { id: "head", text: "Summer Sale: 30% off everything", fontSize: 84, bounds: b(200, 200), onShape: false },
                { id: "body", text: "Fresh styles for long days. Online and in stores until 31 August.", fontSize: 36, bounds: b(500, 90), onShape: false },
                { id: "cta", text: "Shop now", fontSize: 36, bounds: b(740), onShape: true },
                { id: "legal", text: "Terms apply. Lumina is a registered trademark.", fontSize: 20, bounds: b(990, 24), onShape: false }
            ],
            page
        );
        expect(roles).toEqual({ brand: "other", head: "headline", body: "body", cta: "cta", legal: "legal" });
    });

    it("treats an action verb as a CTA even without a shape", () => {
        const roles = inferRoles(
            [
                { id: "h", text: "Big news today", fontSize: 60, bounds: { x: 0, y: 0, width: 100, height: 60 }, onShape: false },
                { id: "c", text: "Learn more", fontSize: 24, bounds: { x: 0, y: 500, width: 100, height: 30 }, onShape: false }
            ],
            { width: 1000, height: 1000 }
        );
        expect(roles.c).toBe("cta");
    });

    it("ignores empty text", () => {
        expect(inferRoles([{ id: "e", text: "  ", fontSize: 10, bounds: { x: 0, y: 0, width: 1, height: 1 }, onShape: false }], { width: 10, height: 10 })).toEqual({});
    });
});

describe("style-range remapping", () => {
    it("keeps run count and total length", () => {
        const out = remapRunLengths([5, 10, 5], 40);
        expect(out).toEqual([10, 20, 10]);
        expect(out.reduce((a, b) => a + b, 0)).toBe(40);
    });

    it("never produces a zero-length middle run when text shrinks", () => {
        const out = remapRunLengths([1, 30, 1], 6);
        expect(out.reduce((a, b) => a + b, 0)).toBe(6);
        expect(out.every(n => n >= 1)).toBe(true);
    });

    it("handles single runs and empty text", () => {
        expect(remapRunLengths([12], 30)).toEqual([30]);
        expect(remapRunLengths([3, 4], 0)).toEqual([]);
    });

    it("splits paragraph ranges on newlines", () => {
        expect(paragraphRanges("ab\ncde\nf")).toEqual([
            { start: 0, length: 3 },
            { start: 3, length: 4 },
            { start: 7, length: 1 }
        ]);
        expect(paragraphRanges("single")).toEqual([{ start: 0, length: 6 }]);
    });
});

describe("protected strings", () => {
    it("reports protected terms that were in the source but not in the translation", () => {
        expect(missingProtected("Lumina sale", "[es] Lumina venta", ["Lumina"])).toEqual([]);
        expect(missingProtected("Lumina sale", "[es] Lúmina venta", ["Lumina"])).toEqual(["Lumina"]);
        expect(missingProtected("Big sale", "Gran venta", ["Lumina"])).toEqual([]); // not in source
    });
});

describe("adapt layout", () => {
    const from = { width: 1080, height: 1080 };
    it("covers backgrounds and scales content by the contain factor (cover_background)", () => {
        const [bg, logo] = planAdapt(
            [
                { id: "bg", bounds: { x: 0, y: 0, width: 1080, height: 1080 } },
                { id: "logo", bounds: { x: 490, y: 90, width: 100, height: 100 } }
            ],
            from,
            { width: 1200, height: 627 },
            "cover_background"
        );
        expect(bg.background).toBe(true);
        expect(bg.cover).toEqual({ width: 1200, height: 627 });
        expect(logo.scale).toBeCloseTo(627 / 1080);
        expect(logo.center.x).toBeCloseTo(600);
        expect(logo.center.y).toBeCloseTo((140 / 1080) * 627);
    });

    it("scales everything around the centre for scale_fit", () => {
        const [bg] = planAdapt([{ id: "bg", bounds: { x: 0, y: 0, width: 1080, height: 1080 } }], from, { width: 1080, height: 1920 }, "scale_fit");
        expect(bg.cover).toBeUndefined();
        expect(bg.scale).toBe(1);
        expect(bg.center).toEqual({ x: 540, y: 960 });
    });

    it("keeps unsupported (move-only) items at their size", () => {
        const [g] = planAdapt([{ id: "g", bounds: { x: 0, y: 0, width: 100, height: 100 }, moveOnly: true }], from, { width: 540, height: 540 }, "cover_background");
        expect(g.scale).toBe(1);
    });

    it("transforms boxes and clamps into the canvas", () => {
        expect(transformRect({ x: 0, y: 0, width: 100, height: 50 }, { x: 50, y: 25 }, { x: 100, y: 100 }, 0.5)).toEqual({ x: 75, y: 87.5, width: 50, height: 25 });
        expect(clampOffset({ x: -10, y: 590, width: 100, height: 50 }, 600, 600)).toEqual({ dx: 10, dy: -40 });
        expect(clampOffset({ x: -10, y: 0, width: 700, height: 50 }, 600, 600)).toEqual({ dx: 0, dy: 0 });
    });
});

/** A fake text box: width = chars * size * 0.5, wraps when reflowed; box can grow once. */
function fakeText(chars: number, box: { width: number; height: number }, opts: { canReflow?: boolean; growTo?: { width: number; height: number } } = {}) {
    let scale = 1;
    let wrapped = false;
    let current = { ...box };
    const size = () => 20 * scale;
    const dims = () => {
        const w = chars * size() * 0.5;
        if (!wrapped) return { width: w, height: size() * 1.2 };
        const lines = Math.ceil(w / current.width);
        return { width: Math.min(w, current.width), height: lines * size() * 1.2 };
    };
    const m: FitMeasurer = {
        fits: () => {
            const d = dims();
            return d.width <= current.width + 0.01 && d.height <= current.height + 0.01;
        },
        reflow: () => {
            if (!opts.canReflow) return false;
            wrapped = true;
            return true;
        },
        adjustBox: () => {
            if (!opts.growTo) return false;
            current = { ...opts.growTo };
            return true;
        },
        setScale: s => {
            scale = s;
        }
    };
    return m;
}

describe("fit ladder", () => {
    it("reports fits without touching the text", () => {
        expect(runFitLadder(fakeText(10, { width: 200, height: 30 }), 0.7)).toMatchObject({ outcome: "fits", scale: 1 });
    });

    it("reflows first", () => {
        const r = runFitLadder(fakeText(30, { width: 200, height: 60 }, { canReflow: true }), 0.7);
        expect(r.outcome).toBe("reflowed");
    });

    it("adjusts the box second", () => {
        const r = runFitLadder(fakeText(30, { width: 200, height: 30 }, { canReflow: true, growTo: { width: 220, height: 80 } }), 0.7);
        expect(r.outcome).toBe("box_adjusted");
        expect(r.tried).toEqual(["reflowed", "box_adjusted"]);
    });

    it("shrinks within the minimum, finding the largest scale that fits", () => {
        const r = runFitLadder(fakeText(24, { width: 200, height: 30 }), 0.7);
        expect(r.outcome).toBe("shrunk");
        expect(r.scale).toBeGreaterThanOrEqual(0.7);
        expect(r.scale).toBeLessThanOrEqual(200 / 240 + 0.01);
    });

    it("never reports success below the minimum: overflow", () => {
        const r = runFitLadder(fakeText(60, { width: 200, height: 30 }), 0.8);
        expect(r.outcome).toBe("overflow");
        expect(r.scale).toBe(0.8);
        expect(r.tried).toEqual(["reflowed", "box_adjusted", "shrunk"]);
    });

    it("estimates characters that would fit", () => {
        expect(estimateMaxChars(40, 2)).toBe(19);
        expect(estimateMaxChars(40, 1)).toBe(40);
        expect(estimateMaxChars(6, 10)).toBe(5);
        expect(estimateLines(72, 20)).toBe(3);
    });
});

describe("growBox", () => {
    const page = { width: 1000, height: 1000 };
    it("grows down to the next obstacle and widens by up to 15%", () => {
        const g = growBox({ x: 400, y: 100, width: 200, height: 50 }, page, [{ x: 300, y: 300, width: 400, height: 100 }]);
        expect(g.height).toBe(300 - 4 - 100);
        expect(g.width).toBeCloseTo(230);
    });

    it("stays inside a shape that contains the text (button label)", () => {
        const button = { x: 350, y: 700, width: 300, height: 96 };
        const label = { x: 425, y: 727, width: 150, height: 43 };
        const g = growBox(label, page, [button]);
        expect(insideRect(g, button, 0.5)).toBe(true);
        expect(g.height).toBeLessThanOrEqual(796 - 4 - 727);
    });

    it("respects page margins", () => {
        const g = growBox({ x: 10, y: 900, width: 980, height: 40 }, page, []);
        expect(g.x).toBeGreaterThanOrEqual(10);
        expect(g.y + g.height).toBeLessThanOrEqual(960);
    });
});

describe("point-text placement", () => {
    it("gives movable point text the artboard minus 5% margins", () => {
        expect(safeSpan({ l: 162.6, w: 75, aw: 400 })).toEqual({ lo: 20, hi: 380 });
        expect(movableWidth({ l: 162.6, w: 75, aw: 400, al: "l" })).toBe(360);
        // A design that already sat outside the margins keeps its own extent.
        expect(safeSpan({ l: 5, w: 395, aw: 400 })).toEqual({ lo: 5, hi: 400 });
        expect(movableWidth({ l: 5, w: 395, aw: 400 })).toBe(395);
    });

    it("keeps a centred-looking left-aligned title centred (real Adobe Express case)", () => {
        // "Title" from the Text panel: left-aligned (textAlignment 1), left edge 162.6, 75 wide, 400 artboard.
        const box = { l: 162.6, w: 75, aw: 400, al: "l" };
        expect(looksCentred(box)).toBe(true);
        expect(placeLeft(box, 227)).toBeCloseTo(86.6, 5);
        expect(placeLeft(box, 50)).toBeCloseTo(175.1, 5); // a shorter translation stays centred too
        expect(placeLeft(box, 360)).toBeCloseTo(20, 5);
        expect(placeLeft(box, 500)).toBe(20);
        // Unchanged width: no drift towards the exact artboard centre.
        expect(placeLeft(box, 75)).toBeCloseTo(162.6, 5);
    });

    it("keeps left, centre and right anchors and slides back inside the margins", () => {
        expect(placeLeft({ l: 40, w: 100, aw: 400, al: "l" }, 200)).toBe(40);
        expect(placeLeft({ l: 40, w: 100, aw: 400, al: "l" }, 345)).toBe(35);
        expect(placeLeft({ l: 150, w: 100, aw: 400, al: "c" }, 160)).toBe(120);
        expect(placeLeft({ l: 260, w: 100, aw: 400, al: "r" }, 200)).toBe(160);
        expect(placeLeft({ l: 260, w: 100, aw: 400, al: "r" }, 350)).toBe(20);
        // Right-aligned text near the centre keeps its right edge (only left-aligned text is re-centred).
        expect(placeLeft({ l: 150, w: 100, aw: 400, al: "r" }, 160)).toBe(90);
    });

    it("places inside a given span", () => {
        const span = { lo: 100, hi: 300 };
        expect(placeLeft({ l: 120, w: 60, aw: 400, al: "l" }, 150, span)).toBe(120);
        expect(placeLeft({ l: 200, w: 60, aw: 400, al: "l" }, 150, span)).toBe(150);
        expect(placeLeft({ l: 120, w: 60, aw: 400, al: "l" }, 250, span)).toBe(100);
        expect(movableWidth({ l: 120, w: 60, aw: 400 }, span)).toBe(200);
    });

    it("widens the span up to the margins, a containing shape or a neighbour on the same line", () => {
        const page = { width: 1000, height: 1000 };
        const box = { x: 400, y: 100, width: 200, height: 50 };
        expect(widenSpan(box, page, [])).toEqual({ lo: 50, hi: 950 });
        // Button behind the label.
        expect(widenSpan(box, page, [{ x: 350, y: 80, width: 300, height: 90 }])).toEqual({ lo: 354, hi: 646 });
        // Image to the right on the same band; a shape below is ignored.
        const side = { x: 700, y: 50, width: 250, height: 200 };
        const below = { x: 0, y: 400, width: 1000, height: 100 };
        expect(widenSpan(box, page, [side, below])).toEqual({ lo: 50, hi: 696 });
        // Never narrower than the box itself, even with neighbours touching it.
        const touching = [
            { x: 600, y: 100, width: 50, height: 50 },
            { x: 0, y: 0, width: 400, height: 1000 }
        ];
        expect(widenSpan(box, page, touching)).toEqual({ lo: 400, hi: 600 });
    });
});
