import { describe, expect, it } from "vitest";
import {
    hexToRgb,
    inferRoles,
    mapColor,
    missingProtected,
    normalizeHex,
    paragraphRanges,
    remapRunLengths,
    rgbToHex,
    tokenMap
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
