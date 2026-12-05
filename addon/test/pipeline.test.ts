import { describe, expect, it } from "vitest";
import {
    aggregateStatus,
    canMove,
    defaultStep,
    expandOutputs,
    formatId,
    insertStep,
    isFixed,
    moveStep,
    newStepId,
    orderIsValid,
    outputCount,
    renderName,
    roomInDocument,
    slugify,
    type ActionType,
    type Pipeline,
    type Step
} from "../src/models/pipeline";

const steps = (...types: ActionType[]): Step[] => types.map((t, i) => defaultStep(t, `s${i + 1}`));

const sample = (): Pipeline => ({
    campaign: "summer-sale",
    steps: [
        { id: "s1", type: "localize_copy", params: { locales: ["es", "fr"], tone: "neutral", glossary_id: null, protected_strings: ["Lumina"] } },
        { id: "s2", type: "apply_brand_theme", params: { palette_id: "pal_1", tokens: [{ from: "#FFFFFF", to: "#0F1A2E" }], locked_node_ids: [] } },
        {
            id: "s3",
            type: "adapt_canvas",
            params: {
                formats: [
                    { id: "instagram_story", name: "Instagram Story", width: 1080, height: 1920 },
                    { id: "linkedin_post", name: "LinkedIn post", width: 1200, height: 627 }
                ],
                strategy: "cover_background"
            }
        },
        { id: "s4", type: "fit_text", params: { min_font_pct: 80, max_lines: null, priority: ["headline", "cta", "body", "legal", "other"] } },
        { id: "s5", type: "create_outputs", params: { naming: "{campaign}-{locale}-{format}" } }
    ]
});

describe("dependency order", () => {
    it("accepts the canonical order and partial pipelines", () => {
        expect(orderIsValid(["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs"])).toBe(true);
        expect(orderIsValid(["apply_brand_theme", "create_outputs"])).toBe(true);
        expect(orderIsValid(["adapt_canvas", "localize_copy", "fit_text", "create_outputs"])).toBe(true);
    });

    it("rejects fit before localize or adapt, and create not last", () => {
        expect(orderIsValid(["fit_text", "localize_copy", "create_outputs"])).toBe(false);
        expect(orderIsValid(["localize_copy", "fit_text", "adapt_canvas", "create_outputs"])).toBe(false);
        expect(orderIsValid(["localize_copy", "create_outputs", "apply_brand_theme"])).toBe(false);
    });

    it("lets the palette step move freely before fit/create", () => {
        const s = steps("localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs");
        expect(canMove(s, 1, -1)).toBe(true);
        expect(canMove(s, 1, 1)).toBe(true);
        const moved = moveStep(s, 1, -1);
        expect(moved.map(x => x.type)).toEqual(["apply_brand_theme", "localize_copy", "adapt_canvas", "fit_text", "create_outputs"]);
    });

    it("pins fit and create (Fixed position) in a full pipeline", () => {
        const s = steps("localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs");
        expect(isFixed(s, 3)).toBe(true);
        expect(isFixed(s, 4)).toBe(true);
        expect(isFixed(s, 1)).toBe(false);
        expect(canMove(s, 2, 1)).toBe(false); // adapt cannot pass fit
        expect(canMove(s, 0, -1)).toBe(false); // out of range
    });

    it("leaves steps unchanged on an invalid move", () => {
        const s = steps("adapt_canvas", "fit_text", "create_outputs");
        expect(moveStep(s, 1, -1)).toBe(s);
    });

    it("inserts new steps at a valid canonical position", () => {
        let s = steps("apply_brand_theme", "create_outputs");
        s = insertStep(s, defaultStep("localize_copy", newStepId(s)));
        expect(s.map(x => x.type)).toEqual(["localize_copy", "apply_brand_theme", "create_outputs"]);
        s = insertStep(s, defaultStep("fit_text", newStepId(s)));
        expect(s.map(x => x.type)).toEqual(["localize_copy", "apply_brand_theme", "fit_text", "create_outputs"]);
        expect(orderIsValid(s.map(x => x.type))).toBe(true);
        expect(insertStep(s, defaultStep("fit_text", "x"))).toBe(s); // no duplicates
        expect(new Set(s.map(x => x.id)).size).toBe(s.length);
    });
});

describe("outputs", () => {
    it("expands locales x formats in order with stable keys and names", () => {
        const out = expandOutputs(sample());
        expect(out.map(o => o.key)).toEqual(["es__instagram_story", "es__linkedin_post", "fr__instagram_story", "fr__linkedin_post"]);
        expect(out[0].name).toBe("summer-sale-es-instagram-story");
        expect(outputCount(sample())).toBe(4);
    });

    it("handles missing localize or adapt steps", () => {
        const p: Pipeline = { campaign: "c", steps: steps("apply_brand_theme", "create_outputs") };
        const out = expandOutputs(p);
        expect(out).toHaveLength(1);
        expect(out[0].key).toBe("orig__master");
        expect(out[0].name).toBe("c");
    });

    it("renders naming placeholders and collapses separators", () => {
        const format = { id: "linkedin_post", name: "LinkedIn post", width: 1200, height: 627 };
        expect(renderName("{campaign}-{locale}-{format}-{width}x{height}-{index}", { campaign: "c", locale: "de", format, index: 2 })).toBe(
            "c-de-linkedin-post-1200x627-2"
        );
        expect(renderName("{campaign}--{locale}-{format}", { campaign: "c", locale: null, format: null, index: 1 })).toBe("c");
        expect(renderName("{unknown}", { campaign: "c", locale: null, format: null, index: 1 })).toBe("{unknown}");
    });

    it("derives format ids for custom sizes", () => {
        expect(formatId({ id: null, name: "Web banner", width: 1200, height: 300 })).toBe("web-banner");
        expect(formatId({ id: "custom", name: "", width: 1200, height: 300 })).toBe("custom-1200x300");
        expect(slugify("Été Spécial!")).toBe("ete-special");
    });

    it("computes room under the 99-page cap", () => {
        expect(roomInDocument(1)).toBe(98);
        expect(roomInDocument(99)).toBe(0);
        expect(roomInDocument(120)).toBe(0);
    });
});

describe("run status", () => {
    it("aggregates output statuses like the backend ledger", () => {
        expect(aggregateStatus(["complete", "complete"])).toBe("complete");
        expect(aggregateStatus(["failed", "failed"])).toBe("failed");
        expect(aggregateStatus(["complete", "failed"])).toBe("partial");
        expect(aggregateStatus(["complete", "pending"])).toBe("partial");
        expect(aggregateStatus(["complete", "needs_review"])).toBe("needs_review");
    });
});
