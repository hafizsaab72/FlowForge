// Layout rules shared by the document sandbox and the harness fake. Pure: no SDK, no DOM.
// 1. planAdapt: moves a design to a new page size as ONE composition, so elements keep their arrangement.
// 2. freeRegions: the space a text box may use without touching any other element.
// 3. fitText: lays translated text out inside that space. It never overlaps a neighbour and never splits a word.
import type { Rect } from "./logic";

export type Align = "l" | "c" | "r";
type Size = { width: number; height: number };

const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;
const midX = (r: Rect) => r.x + r.width / 2;
const midY = (r: Rect) => r.y + r.height / 2;
const area = (r: Rect) => Math.max(0, r.width) * Math.max(0, r.height);
const overlapX = (a: Rect, b: Rect) => Math.min(right(a), right(b)) - Math.max(a.x, b.x);
const overlapY = (a: Rect, b: Rect) => Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y);

/** Share of `inner` that lies inside `outer` (0..1). */
export function shareInside(inner: Rect, outer: Rect): number {
    const w = overlapX(inner, outer);
    const h = overlapY(inner, outer);
    return w > 0 && h > 0 && area(inner) > 0 ? (w * h) / area(inner) : 0;
}

// ---------------------------------------------------------------- new page size ----

export interface LayoutItem {
    id: string;
    bounds: Rect;
    /** The element is, or contains, text. Such elements are never cropped as a background. */
    hasText?: boolean;
}

export interface LayoutTarget {
    id: string;
    background: boolean;
    /** Uniform scale factor. Backgrounds use `cover` instead. */
    scale: number;
    /** Where the element's centre goes on the new page. */
    center: { x: number; y: number };
    cover?: Size;
}

type Side = "start" | "middle" | "end";

/** Elements covering less than this share of the page can carry the text on them to a page edge. */
const SMALL_PANEL = 0.35;

/**
 * Plans the move to a new page size. Everything scales by one factor (the largest that shows the whole
 * design) and keeps its position relative to everything else.
 * With cover_background, text-free full-page elements fill the new page, and artwork that touches one page
 * edge (a footer illustration, a corner ornament) stays on that edge, together with whatever sits on it.
 */
export function planAdapt(items: LayoutItem[], from: Size, to: Size, strategy: "scale_fit" | "cover_background"): LayoutTarget[] {
    const k = Math.min(to.width / from.width, to.height / from.height);
    const covers = (i: LayoutItem) =>
        strategy === "cover_background" && !i.hasText && i.bounds.width >= from.width * 0.95 && i.bounds.height >= from.height * 0.95;
    const side = (start: number, size: number, page: number): Side => {
        const atStart = start <= page * 0.01;
        const atEnd = start + size >= page * 0.99;
        return atStart === atEnd ? "middle" : atStart ? "start" : "end";
    };
    const anchors = items.map((item): { h: Side; v: Side } => {
        if (strategy !== "cover_background" || covers(item)) return { h: "middle", v: "middle" };
        const b = item.bounds;
        const carriesText = items.some(o => o !== item && o.hasText && shareInside(o.bounds, b) >= 0.8);
        if (carriesText && area(b) >= SMALL_PANEL * from.width * from.height) return { h: "middle", v: "middle" };
        return { h: side(b.x, b.width, from.width), v: side(b.y, b.height, from.height) };
    });
    // Anything sitting on edge artwork (a label on a corner badge) moves with it.
    const final = items.map((item, i) => {
        if (covers(item)) return anchors[i];
        let host = -1;
        items.forEach((o, j) => {
            if (j === i || covers(o) || (anchors[j].h === "middle" && anchors[j].v === "middle")) return;
            if (area(o.bounds) <= area(item.bounds) || shareInside(item.bounds, o.bounds) < 0.8) return;
            if (host < 0 || area(o.bounds) < area(items[host].bounds)) host = j;
        });
        return host >= 0 ? anchors[host] : anchors[i];
    });
    const place = (s: Side, c: number, f: number, t: number) =>
        s === "start" ? c * k : s === "end" ? t - (f - c) * k : t / 2 + (c - f / 2) * k;
    return items.map((item, i) => {
        if (covers(item)) {
            return {
                id: item.id,
                background: true,
                scale: Math.max(to.width / from.width, to.height / from.height),
                center: { x: to.width / 2, y: to.height / 2 },
                cover: { width: to.width, height: to.height }
            };
        }
        return {
            id: item.id,
            background: false,
            scale: k,
            center: {
                x: place(final[i].h, midX(item.bounds), from.width, to.width),
                y: place(final[i].v, midY(item.bounds), from.height, to.height)
            }
        };
    });
}

// ---------------------------------------------------------------- free space ----

export interface Obstacle extends Rect {
    /** Another text box. */
    text?: boolean;
    /** Not a plain rectangle (arch, circle, illustration): its corners aren't usable space. */
    soft?: boolean;
}

/** The shape behind a text box (a button, a panel), or null. The smallest one wins. */
export function containerOf(box: Rect, obstacles: Obstacle[]): Obstacle | null {
    const hosts = obstacles.filter(o => !o.text && area(o) > area(box) && shareInside(box, o) >= 0.97);
    return hosts.sort((a, b) => area(a) - area(b))[0] ?? null;
}

/** How a text box is meant to be aligned: left-aligned text that sits centred on its page or panel counts as centred. */
export function visualAlign(box: Rect, page: Size, align: Align, obstacles: Obstacle[]): Align {
    if (align !== "l") return align;
    const tolerance = page.width * 0.03;
    const host = containerOf(box, obstacles);
    const centred = Math.abs(midX(box) - page.width / 2) <= tolerance || (host !== null && Math.abs(midX(box) - midX(host)) <= Math.min(tolerance, host.width * 0.05));
    return centred ? "c" : "l";
}

/** Half the usable width of a round or irregular shape at the height of `box`, treating it as an ellipse. */
function roundedHalfWidth(box: Rect, shape: Rect): number {
    const away = Math.max(Math.abs(box.y - midY(shape)), Math.abs(bottom(box) - midY(shape))) / (shape.height / 2);
    return (shape.width / 2) * Math.sqrt(Math.max(0, 1 - away * away)) * 0.88;
}

/**
 * Rectangles around `box` that are free of every other element, widest first: `wide` may use the empty
 * space beside the box, `column` keeps the box's own width. Both contain the box itself.
 * Elements layered with the box in the design (a drop-shadow copy, a photo behind it) don't count.
 */
export function freeRegions(box: Rect, page: Size, obstacles: Obstacle[], align: Align): { wide: Rect; column: Rect } {
    const margin = Math.min(page.width, page.height) * 0.04;
    const gap = Math.max(2, Math.min(page.width, page.height) * 0.006);
    // Text that grows keeps part of the white space the design left next to it.
    const air = (space: number) => Math.max(gap, Math.min(space * 0.4, Math.min(page.width, page.height) * 0.025));
    let lo = Math.min(margin, box.x);
    let hi = Math.max(page.width - margin, right(box));
    let top = Math.min(margin, box.y);
    let end = Math.max(page.height - margin, bottom(box));
    const neighbours: Obstacle[] = [];
    for (const o of obstacles) {
        if (!o.text && shareInside(box, o) >= 0.97) {
            const inset = Math.min(o.width, o.height) * 0.06;
            lo = Math.max(lo, Math.min(box.x, o.x + inset));
            hi = Math.min(hi, Math.max(right(box), right(o) - inset));
            top = Math.max(top, Math.min(box.y, o.y + inset));
            end = Math.min(end, Math.max(bottom(box), bottom(o) - inset));
            if (o.soft) {
                const half = roundedHalfWidth(box, o);
                lo = Math.max(lo, Math.min(midX(box) - box.width * 0.6, midX(o) - half));
                hi = Math.min(hi, Math.max(midX(box) + box.width * 0.6, midX(o) + half));
            }
            continue;
        }
        if (Math.max(shareInside(box, o), shareInside(o, box)) > 0.3) continue;
        neighbours.push(o);
    }
    const beside = (o: Rect) => overlapY(box, o) > 0 && overlapX(box, o) < overlapY(box, o);
    for (const o of neighbours) {
        if (!beside(o)) continue;
        if (midX(o) > midX(box)) hi = Math.min(hi, Math.max(right(box), o.x - air(o.x - right(box))));
        else lo = Math.max(lo, Math.min(box.x, right(o) + air(box.x - right(o))));
    }
    if (align === "c") {
        const half = Math.max(box.width / 2, Math.min(midX(box) - lo, hi - midX(box)));
        lo = midX(box) - half;
        hi = midX(box) + half;
    } else if (align === "l") lo = box.x;
    else hi = right(box);
    const column = (x: number, width: number): Rect => {
        let y = top;
        let y2 = end;
        for (const o of neighbours) {
            if (beside(o) || Math.min(right(o), x + width) - Math.max(o.x, x) <= 1) continue;
            if (midY(o) > midY(box)) y2 = Math.min(y2, Math.max(bottom(box), o.y - air(o.y - bottom(box))));
            else y = Math.max(y, Math.min(box.y, bottom(o) + air(box.y - bottom(o))));
        }
        return { x, y, width, height: y2 - y };
    };
    return { wide: column(lo, hi - lo), column: column(box.x, box.width) };
}

// ---------------------------------------------------------------- text fitting ----

export type FitOutcome = "fits" | "reflowed" | "box_adjusted" | "shrunk" | "overflow";

/** Smallest scale ever used. Below the user's minimum the page is marked for review, but nothing overlaps. */
export const FIT_FLOOR = 0.25;

/** Titles and one-line texts may shrink this far to keep the number of lines they have in the design. */
const KEEP_LINES_MIN = 0.75;

/** What fitting needs from a text node. The sandbox implements it with real nodes. */
export interface FitNode {
    /** Size of the text at full size with no wrapping, and the width of its longest word. */
    natural: { width: number; height: number; lines: number; longestWord: number };
    /** Lays the text out (null = no wrapping, "keep" = current width) and returns its size. */
    layout(width: number | null | "keep", scale: number): Size;
    /** Moves the text so its bounds start at this point. */
    moveTo(x: number, y: number): void;
}

export interface FitInput {
    /** The box the original text used on this page. */
    box: Rect;
    page: Size;
    obstacles: Obstacle[];
    align: Align;
    /** pointText: one line by design. rotated: only scaled, never re-wrapped. */
    pointText: boolean;
    rotated: boolean;
    /** Smallest acceptable size, 0..1. */
    min: number;
    maxLines: number | null;
    /** A headline or call to action: a two-line one also prefers a smaller size over a third line. */
    title?: boolean;
}

interface Option {
    width: number | null | "keep";
    region: Rect;
}

export interface FitResult {
    outcome: FitOutcome;
    scale: number;
    /** The text now wraps, although it was a single line in the design. */
    wrapped: boolean;
    /** Lays the text out again at another scale (used to give matching text boxes one size). */
    apply(scale: number): void;
}

/** Where text of this size goes: on the design's own anchor, kept inside its free region. */
export function placeText(size: Size, box: Rect, region: Rect, align: Align, centreY: boolean): { x: number; y: number } {
    const x = align === "c" ? midX(box) - size.width / 2 : align === "r" ? right(box) - size.width : box.x;
    const y = centreY || size.height <= box.height ? midY(box) - size.height / 2 : box.y;
    return {
        x: Math.max(region.x, Math.min(x, right(region) - size.width)),
        y: Math.max(region.y, Math.min(y, bottom(region) - size.height))
    };
}

export function fitText(node: FitNode, input: FitInput): FitResult {
    const { box, page, obstacles, min, maxLines, pointText, rotated } = input;
    const align = visualAlign(box, page, input.align, obstacles);
    const { wide, column } = freeRegions(box, page, obstacles, align);
    const host = containerOf(box, obstacles);
    // On a button-sized shape the text stays centred in the shape; elsewhere it grows down from its top.
    const centreY = host !== null && host.height <= box.height * 4;
    const { natural } = node;
    const options: Option[] = rotated
        ? [{ width: pointText ? null : "keep", region: wide }]
        : pointText
          ? [
                { width: null, region: wide },
                { width: wide.width, region: wide },
                { width: column.width, region: column }
            ]
          : [
                { width: column.width, region: column },
                { width: wide.width, region: wide }
            ];
    const tolerance = Math.max(1, Math.min(page.width, page.height) * 0.002);
    const lineHeight = natural.height / Math.max(1, natural.lines);
    const fits = (o: Option, scale: number, limit = maxLines): boolean => {
        if (typeof o.width === "number" && natural.longestWord * scale > o.width + tolerance) return false;
        const size = node.layout(o.width, scale);
        if (size.width > o.region.width + tolerance || size.height > o.region.height + tolerance) return false;
        return !limit || Math.round(size.height / Math.max(0.01, lineHeight * scale)) <= limit;
    };
    const finish = (o: Option, scale: number, outcome: FitOutcome): FitResult => {
        const apply = (s: number) => {
            const size = node.layout(o.width, s);
            const at = placeText(size, box, o.region, align, centreY);
            node.moveTo(at.x, at.y);
        };
        apply(scale);
        return { outcome, scale: Math.round(scale * 1000) / 1000, wrapped: pointText && typeof o.width === "number", apply };
    };
    // Largest scale in [lo, hi] that fits any option. A later option must be clearly better to win.
    const search = (lo: number, hi: number, limit = maxLines): { option: Option; scale: number } | null => {
        let best: { option: Option; scale: number } | null = null;
        for (const option of options) {
            if (fits(option, hi, limit)) return { option, scale: hi };
            if (!fits(option, lo, limit)) continue;
            let a = lo;
            let b = hi;
            for (let i = 0; i < 7; i++) {
                const mid = (a + b) / 2;
                if (fits(option, mid, limit)) a = mid;
                else b = mid;
            }
            if (!best || a > best.scale * 1.05) best = { option, scale: a };
        }
        return best;
    };
    // A date that breaks in two, or a third headline line, changes the design more than a slightly smaller size.
    const designLines = Math.max(1, Math.round(box.height / Math.max(0.01, lineHeight)));
    if (!rotated && min < 1 && designLines <= (input.title ? 2 : 1) && !options.some(o => fits(o, 1, designLines))) {
        const kept = search(Math.max(min, KEEP_LINES_MIN), 1, Math.min(designLines, maxLines ?? designLines));
        if (kept) return finish(kept.option, kept.scale, "shrunk");
    }
    for (const [i, o] of options.entries()) {
        if (!fits(o, 1)) continue;
        if (pointText && typeof o.width === "number") return finish(o, 1, "reflowed");
        const size = node.layout(o.width, 1);
        const same = i === 0 && size.width <= box.width + tolerance && size.height <= box.height + tolerance;
        return finish(o, 1, same ? "fits" : "box_adjusted");
    }
    const shrunk = min < 1 ? search(min, 1) : null;
    if (shrunk) return finish(shrunk.option, shrunk.scale, "shrunk");
    const small = search(Math.min(FIT_FLOOR, min), min);
    return small ? finish(small.option, small.scale, "overflow") : finish(options[options.length - 1], Math.min(FIT_FLOOR, min), "overflow");
}

/** Characters that would fit at the minimum size, from the scale the text needed. Wrapped text shrinks in both directions. */
export function estimateMaxChars(chars: number, scale: number, min: number, wrapped: boolean): number {
    if (scale >= min) return chars;
    const ratio = scale / min;
    return Math.max(5, Math.floor(chars * (wrapped ? ratio * ratio : ratio) * 0.95));
}
