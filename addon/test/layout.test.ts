import { describe, expect, it } from "vitest";
import {
    estimateMaxChars,
    fitText,
    FIT_FLOOR,
    freeRegions,
    planAdapt,
    shareInside,
    visualAlign,
    type Align,
    type FitNode,
    type FitResult,
    type Obstacle
} from "../src/models/layout";
import type { Rect } from "../src/models/logic";

const CHAR = 0.5;
const LINE = 1.2;

/** Word-wrapping text model. Reports a split word the way Adobe Express lays it out: broken across lines. */
class FakeText implements FitNode {
    x = 0;
    y = 0;
    w = 0;
    h = 0;
    size: number;
    split = false;
    natural: FitNode["natural"];
    constructor(
        public text: string,
        public base: number,
        private wrapWidth: number | null
    ) {
        this.size = base;
        const lines = text.split("\n");
        this.natural = {
            width: Math.max(...lines.map(l => l.length)) * base * CHAR,
            height: lines.length * base * LINE,
            lines: lines.length,
            longestWord: Math.max(...text.split(/\s+/).map(v => v.length)) * base * CHAR
        };
        this.layout("keep", 1);
    }
    layout(width: number | null | "keep", scale: number) {
        if (width !== "keep") this.wrapWidth = width;
        this.size = this.base * scale;
        const glyph = this.size * CHAR;
        this.split = false;
        if (this.wrapWidth === null) {
            this.w = this.natural.width * scale;
            this.h = this.natural.height * scale;
        } else {
            const max = this.wrapWidth;
            let lines = 0;
            for (const para of this.text.split("\n")) {
                let used = 0;
                lines++;
                for (const word of para.split(/\s+/)) {
                    const len = word.length * glyph;
                    if (len > max + 0.01) this.split = true;
                    if (used && used + glyph + len > max) {
                        lines++;
                        used = 0;
                    }
                    used += (used ? glyph : 0) + len;
                    while (used > max + 0.01) {
                        lines++;
                        used -= max;
                    }
                }
            }
            this.w = max;
            this.h = lines * this.size * LINE;
        }
        return { width: this.w, height: this.h };
    }
    moveTo(x: number, y: number) {
        this.x = x;
        this.y = y;
    }
    rect(): Rect {
        return { x: this.x, y: this.y, width: this.w, height: this.h };
    }
}

interface T {
    id: string;
    text: string;
    base: number;
    cx: number;
    y: number;
    wrap: number | null;
    long: string;
}

/** Modelled on the A4 flyer (300 ppi) Adobe used in the review of 22 December 2026. */
const PAGE = { width: 2480, height: 3508 };
const FLYER: T[] = [
    { id: "head-shadow", text: "Santa's", base: 330, cx: 1240, y: 480, wrap: null, long: "Der Weihnachtsmann" },
    { id: "head", text: "Santa's", base: 330, cx: 1250, y: 470, wrap: null, long: "Der Weihnachtsmann" },
    { id: "head2", text: "Christmas\nVillage", base: 330, cx: 1240, y: 830, wrap: null, long: "Das große\nWeihnachtsdorf" },
    { id: "date", text: "Open Dec. 1st - 24th\n11am - 6pm", base: 100, cx: 1240, y: 1700, wrap: null, long: "Geöffnet vom 1. bis zum 24. Dezember\nvon 11 Uhr bis 18 Uhr" },
    { id: "intro", text: "Meet Santa and his elves and enjoy some holiday crafts, games and treats.", base: 86, cx: 1240, y: 2010, wrap: 1700, long: "Triff den Weihnachtsmann und seine Elfen und genieße weihnachtliches Basteln, Spiele und viele Leckereien für die ganze Familie." },
    { id: "act", text: "Activities include:", base: 86, cx: 1240, y: 2300, wrap: null, long: "Zu den Aktivitäten gehören unter anderem:" },
    { id: "left", text: "Photos with Santa\nHot cocoa station", base: 80, cx: 850, y: 2430, wrap: null, long: "Fotos mit dem Weihnachtsmann\nStation für heiße Schokolade" },
    { id: "right", text: "Letters to Santa\nSnow play area", base: 80, cx: 1640, y: 2430, wrap: null, long: "Briefe an den Weihnachtsmann\nSpielbereich im Schnee" },
    { id: "legal", text: "Appropriate for children of all ages. All children must be accompanied by an adult at all times.", base: 74, cx: 1240, y: 2740, wrap: 1700, long: "Geeignet für Kinder jeden Alters. Alle Kinder müssen jederzeit von einer erwachsenen Person begleitet werden, ohne Ausnahme." },
    { id: "site", text: "We'll see you at Santa's!\nsantaschristmasvillage.site.com", base: 78, cx: 1240, y: 3000, wrap: null, long: "Wir sehen uns beim Weihnachtsmann!\nsantaschristmasvillage.site.com" }
];
const ARCH: Rect = { x: 150, y: 80, width: 2180, height: 3300 };
const FRAME: Rect = { x: 470, y: 1660, width: 1540, height: 320 };

function original(t: T): Rect {
    const n = new FakeText(t.text, t.base, t.wrap);
    return { x: t.cx - n.w / 2, y: t.y, width: n.w, height: n.h };
}

/** Same procedure as the sandbox: resize the design, then translate, then fit in priority order. */
function produce(to: { width: number; height: number }, min = 0.7, align: Align = "c") {
    const texts = FLYER.map(t => ({ t, bounds: original(t) }));
    const items = [
        { id: "bg", bounds: { x: 0, y: 0, ...PAGE } },
        { id: "arch", bounds: ARCH },
        { id: "frame", bounds: FRAME },
        ...texts.map(({ t, bounds }) => ({ id: t.id, bounds, hasText: true }))
    ];
    const targets = new Map(planAdapt(items, PAGE, to, "cover_background").map(t => [t.id, t] as const));
    const at = (id: string, b: Rect): Rect => {
        const g = targets.get(id)!;
        return { x: g.center.x - (b.width * g.scale) / 2, y: g.center.y - (b.height * g.scale) / 2, width: b.width * g.scale, height: b.height * g.scale };
    };
    const taken = new Map<string, Rect>(texts.map(({ t, bounds }) => [t.id, at(t.id, bounds)] as const));
    const boxes = new Map(taken);
    const shapes: Obstacle[] = [{ ...at("arch", ARCH), soft: true }, { ...at("frame", FRAME), soft: true }];
    const results = new Map<string, { node: FakeText; result: FitResult }>();
    for (const { t } of texts) {
        const k = targets.get(t.id)!.scale;
        const node = new FakeText(t.long, t.base * k, t.wrap === null ? null : t.wrap * k);
        const obstacles = [...shapes, ...[...taken].filter(([id]) => id !== t.id).map(([, b]) => ({ ...b, text: true }))];
        const result = fitText(node, { box: boxes.get(t.id)!, page: to, obstacles, align, pointText: t.wrap === null, rotated: false, min, maxLines: null });
        results.set(t.id, { node, result });
        taken.set(t.id, node.rect());
    }
    return { results, boxes, targets };
}

const overlap = (a: Rect, b: Rect) => {
    const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return w > 0 && h > 0 ? Math.min(w, h) : 0;
};

const FORMATS = {
    "same size": PAGE,
    "Instagram Story": { width: 1080, height: 1920 },
    "Instagram post": { width: 1080, height: 1080 },
    "LinkedIn post": { width: 1200, height: 627 },
    "Facebook post": { width: 1200, height: 630 },
    banner: { width: 1920, height: 400 }
};

describe("translated flyer in other formats (Adobe review, 22 December 2026)", () => {
    for (const [name, size] of Object.entries(FORMATS)) {
        it(`${name}: no text overlaps, leaves the page or splits a word`, () => {
            const { results, boxes } = produce(size);
            const all = [...results.entries()];
            const tolerance = Math.max(2, Math.min(size.width, size.height) * 0.005);
            for (const [id, { node, result }] of all) {
                const r = node.rect();
                expect(node.split, `${id} splits a word`).toBe(false);
                expect(r.x, `${id} left`).toBeGreaterThanOrEqual(-tolerance);
                expect(r.y, `${id} top`).toBeGreaterThanOrEqual(-tolerance);
                expect(r.x + r.width, `${id} right`).toBeLessThanOrEqual(size.width + tolerance);
                expect(r.y + r.height, `${id} bottom`).toBeLessThanOrEqual(size.height + tolerance);
                expect(result.scale, `${id} scale`).toBeGreaterThan(FIT_FLOOR);
            }
            for (const [a, ra] of all) {
                for (const [b, rb] of all) {
                    if (a >= b || overlap(boxes.get(a)!, boxes.get(b)!) > tolerance) continue; // layered by design
                    expect(overlap(ra.node.rect(), rb.node.rect()), `${a} / ${b}`).toBeLessThanOrEqual(tolerance);
                }
            }
        });
    }

    it("keeps the two layers of a drop-shadow headline the same size", () => {
        const { results } = produce(FORMATS["Instagram Story"]);
        expect(results.get("head")!.result.scale).toBeCloseTo(results.get("head-shadow")!.result.scale, 1);
    });

    it("keeps centred text on its axis", () => {
        const { results } = produce(FORMATS["Instagram Story"]);
        for (const id of ["head2", "date", "intro", "act", "legal", "site"]) {
            const r = results.get(id)!.node.rect();
            expect(Math.abs(r.x + r.width / 2 - 540), id).toBeLessThan(8);
        }
    });
});

describe("planAdapt", () => {
    const from = { width: 1000, height: 1000 };
    const story = { width: 1000, height: 2000 };

    it("fills the page with a text-free background and scales the rest by one factor", () => {
        const [bg, logo] = planAdapt(
            [
                { id: "bg", bounds: { x: 0, y: 0, width: 1000, height: 1000 } },
                { id: "logo", bounds: { x: 450, y: 100, width: 100, height: 100 } }
            ],
            from,
            { width: 1200, height: 600 },
            "cover_background"
        );
        expect(bg.cover).toEqual({ width: 1200, height: 600 });
        expect(logo.scale).toBeCloseTo(0.6);
        expect(logo.center).toEqual({ x: 600, y: 300 + (150 - 500) * 0.6 });
    });

    it("never treats a full-page group that holds text as a background to crop", () => {
        const [g] = planAdapt([{ id: "g", bounds: { x: 0, y: 0, width: 1000, height: 1000 }, hasText: true }], from, story, "cover_background");
        expect(g.cover).toBeUndefined();
        expect(g.center).toEqual({ x: 500, y: 1000 });
    });

    it("keeps the spacing between elements (the old per-axis spread pulled layered text apart)", () => {
        const items = [
            { id: "a", bounds: { x: 300, y: 300, width: 400, height: 100 }, hasText: true },
            { id: "b", bounds: { x: 310, y: 310, width: 400, height: 100 }, hasText: true }
        ];
        const [a, b] = planAdapt(items, from, story, "cover_background");
        expect(b.center.x - a.center.x).toBeCloseTo(10);
        expect(b.center.y - a.center.y).toBeCloseTo(10);
    });

    it("keeps edge artwork on its edge, with the label that sits on it", () => {
        const [houses, badge, label] = planAdapt(
            [
                { id: "houses", bounds: { x: -20, y: 700, width: 1040, height: 320 } },
                { id: "badge", bounds: { x: 700, y: 0, width: 300, height: 200 } },
                { id: "label", bounds: { x: 750, y: 60, width: 200, height: 60 }, hasText: true }
            ],
            from,
            story,
            "cover_background"
        );
        expect(houses.center.y).toBe(2000 - (1000 - 860));
        expect(badge.center.y).toBe(100);
        expect(label.center.y).toBe(90);
    });

    it("scale_fit moves everything together, backgrounds included", () => {
        const [bg] = planAdapt([{ id: "bg", bounds: { x: 0, y: 0, width: 1000, height: 1000 } }], from, story, "scale_fit");
        expect(bg.cover).toBeUndefined();
        expect(bg.scale).toBe(1);
        expect(bg.center).toEqual({ x: 500, y: 1000 });
    });
});

describe("freeRegions", () => {
    const page = { width: 1000, height: 1000 };
    const box = { x: 400, y: 400, width: 200, height: 50 };

    it("stops at other text above, below and beside the box", () => {
        const text = (x: number, y: number, width: number, height: number) => ({ x, y, width, height, text: true });
        const { wide, column } = freeRegions(box, page, [text(300, 500, 400, 50), text(300, 300, 400, 50), text(700, 390, 200, 70)], "l");
        expect(wide.x).toBe(400);
        expect(wide.x + wide.width).toBeLessThan(700);
        expect(wide.y).toBeGreaterThan(350);
        expect(wide.y + wide.height).toBeLessThan(500);
        expect(column.width).toBe(200);
    });

    it("treats text boxes whose line boxes touch as neighbours, not as layers", () => {
        const { column } = freeRegions(box, page, [{ x: 400, y: 445, width: 200, height: 50, text: true }], "c");
        expect(column.y + column.height).toBeLessThanOrEqual(450);
    });

    it("stays inside a button and ignores a photo behind the text", () => {
        const button = { x: 350, y: 380, width: 300, height: 90 };
        const { wide } = freeRegions(box, page, [button, { x: 390, y: 200, width: 220, height: 240 }], "c");
        expect(shareInside(wide, button)).toBe(1);
    });

    it("reads left-aligned text that sits in the middle as centred", () => {
        expect(visualAlign(box, page, "l", [])).toBe("c");
        expect(visualAlign({ ...box, x: 100 }, page, "l", [])).toBe("l");
        expect(visualAlign({ ...box, x: 100 }, page, "l", [{ x: 50, y: 380, width: 300, height: 90 }])).toBe("c");
        expect(visualAlign(box, page, "r", [])).toBe("r");
    });
});

describe("fitText", () => {
    const page = { width: 1000, height: 1000 };
    const input = (box: Rect, over: Partial<Parameters<typeof fitText>[1]> = {}) => ({
        box, page, obstacles: [] as Obstacle[], align: "c" as Align, pointText: true, rotated: false, min: 0.7, maxLines: null, ...over
    });

    it("leaves text that fits alone and keeps it centred", () => {
        const n = new FakeText("Hola", 40, null);
        const r = fitText(n, input({ x: 400, y: 100, width: 200, height: 48 }));
        expect(r).toMatchObject({ outcome: "fits", scale: 1, wrapped: false });
        expect(n.x + n.w / 2).toBe(500);
    });

    it("uses free space beside the text before wrapping, and wraps before shrinking", () => {
        const wide = new FakeText("Una frase algo mas larga", 40, null);
        expect(fitText(wide, input({ x: 400, y: 100, width: 200, height: 48 })).outcome).toBe("box_adjusted");
        const long = new FakeText("Una frase bastante mas larga que no cabe en una sola linea del cartel", 40, null);
        const r = fitText(long, input({ x: 400, y: 100, width: 200, height: 48 }));
        expect(r).toMatchObject({ outcome: "reflowed", scale: 1, wrapped: true });
    });

    it("keeps a one-line text on one line when a slightly smaller size does it", () => {
        const n = new FakeText("10:00 bis 16:00 Uhr", 40, null);
        const next = { x: 170, y: 100, width: 150, height: 48, text: true };
        const r = fitText(n, input({ x: 400, y: 100, width: 220, height: 48 }, { obstacles: [next, { ...next, x: 700 }] }));
        expect(r).toMatchObject({ outcome: "shrunk", wrapped: false });
        expect(r.scale).toBeGreaterThanOrEqual(0.75);
    });

    it("prefers a smaller headline over a third line, but wraps when that would be too small", () => {
        const box = { x: 100, y: 100, width: 800, height: 144 };
        const title = new FakeText("Weihnachtszauber fuer\nkleine Kreative und grosse!!", 60, null);
        const r = fitText(title, input(box, { title: true, page: { width: 860, height: 1000 }, obstacles: [] }));
        expect(r.wrapped).toBe(false);
        expect(Math.round(title.h / (title.size * LINE))).toBe(2);
        const long = new FakeText("Weihnachtszauber fuer kleine Kreative und auch fuer alle ihre grossen Geschwister und Freunde", 60, null);
        expect(fitText(long, input(box, { title: true }))).toMatchObject({ outcome: "reflowed", scale: 1 });
    });

    it("keeps some of the design's white space above and below text that grows", () => {
        const logo = { x: 400, y: 60, width: 200, height: 40, text: true };
        const { wide } = freeRegions({ x: 300, y: 150, width: 400, height: 100 }, page, [logo], "c");
        expect(wide.y).toBeCloseTo(120);
    });

    it("uses the width of a large round panel at the height of the text", () => {
        const circle = { x: 0, y: 0, width: 1000, height: 1000, soft: true };
        const middle = freeRegions({ x: 450, y: 480, width: 100, height: 40 }, page, [circle], "c").wide;
        const low = freeRegions({ x: 450, y: 850, width: 100, height: 40 }, page, [circle], "c").wide;
        expect(middle.width).toBeGreaterThan(700);
        expect(low.width).toBeLessThan(middle.width * 0.75);
        expect(low.width).toBeGreaterThan(100);
    });

    it("shrinks below the minimum rather than overlapping, and reports it", () => {
        const n = new FakeText("Weihnachtsveranstaltungskalender", 60, null);
        const walls = [
            { x: 0, y: 0, width: 390, height: 1000 },
            { x: 610, y: 0, width: 390, height: 1000 }
        ];
        const r = fitText(n, input({ x: 400, y: 100, width: 200, height: 72 }, { obstacles: walls }));
        expect(r.outcome).toBe("overflow");
        expect(r.scale).toBeLessThan(0.7);
        expect(n.x).toBeGreaterThanOrEqual(390);
        expect(n.x + n.w).toBeLessThanOrEqual(610);
    });

    it("respects a line limit", () => {
        const n = new FakeText("Una frase bastante mas larga que no cabe en una sola linea del cartel", 40, null);
        const r = fitText(n, input({ x: 400, y: 100, width: 200, height: 48 }, { maxLines: 1, min: 0.5 }));
        expect(r.wrapped).toBe(false);
        expect(Math.round(n.h / (n.size * LINE))).toBe(1);
    });

    it("only scales rotated text", () => {
        const n = new FakeText("Una frase algo mas larga que la original del cartel completo", 40, null);
        expect(fitText(n, input({ x: 400, y: 100, width: 200, height: 48 }, { rotated: true })).wrapped).toBe(false);
    });

    it("can be applied again at a smaller size, staying in place", () => {
        const n = new FakeText("Una frase algo mas larga", 40, null);
        const r = fitText(n, input({ x: 400, y: 100, width: 200, height: 48 }));
        r.apply(0.8);
        expect(n.size).toBeCloseTo(32);
        expect(n.x + n.w / 2).toBeCloseTo(500);
    });

    it("estimates how short a suggestion must be", () => {
        expect(estimateMaxChars(40, 0.8, 0.7, true)).toBe(40);
        expect(estimateMaxChars(40, 0.35, 0.7, false)).toBe(19);
        expect(estimateMaxChars(40, 0.35, 0.7, true)).toBe(9);
        expect(estimateMaxChars(6, 0.1, 0.7, true)).toBe(5);
    });
});
