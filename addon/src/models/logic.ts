// Pure helpers used by the document sandbox (and the harness fake). No SDK, no DOM.
// Unit-tested in test/logic.test.ts.
import type { Role } from "./pipeline";

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

// ---------------------------------------------------------------- colours ----

/** Normalises #RGB, #RRGGBB, #RRGGBBAA (any case, optional #) to #RRGGBB, or null when invalid. */
export function normalizeHex(value: string): string | null {
    const raw = value.trim().replace(/^#/, "");
    if (!/^[0-9a-fA-F]+$/.test(raw)) return null;
    if (raw.length === 3) return `#${raw.split("").map(c => c + c).join("")}`.toUpperCase();
    if (raw.length === 6 || raw.length === 8) return `#${raw.slice(0, 6)}`.toUpperCase();
    return null;
}

/** Colour channels 0..1 to #RRGGBB. */
export function rgbToHex(color: { red: number; green: number; blue: number }): string {
    const part = (v: number) =>
        Math.round(Math.min(1, Math.max(0, v)) * 255)
            .toString(16)
            .padStart(2, "0");
    return `#${part(color.red)}${part(color.green)}${part(color.blue)}`.toUpperCase();
}

export function hexToRgb(hex: string): { red: number; green: number; blue: number } {
    const h = normalizeHex(hex) ?? "#000000";
    return {
        red: parseInt(h.slice(1, 3), 16) / 255,
        green: parseInt(h.slice(3, 5), 16) / 255,
        blue: parseInt(h.slice(5, 7), 16) / 255
    };
}

/** Builds a lookup from normalised "from" hex to "to" hex. Invalid pairs are ignored. */
export function tokenMap(tokens: { from: string; to: string }[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const token of tokens) {
        const from = normalizeHex(token.from);
        const to = normalizeHex(token.to);
        if (from && to && !map.has(from)) map.set(from, to);
    }
    return map;
}

/** The replacement for a colour, or null when no token matches (exact match after normalisation). */
export function mapColor(hex: string, map: Map<string, string>): string | null {
    const key = normalizeHex(hex);
    if (!key) return null;
    const to = map.get(key);
    return to && to !== key ? to : null;
}

// ---------------------------------------------------------------- roles ----

export interface RoleInput {
    id: string;
    text: string;
    fontSize: number;
    bounds: Rect;
    /** True when the text sits on top of a filled shape (button-like). */
    onShape: boolean;
}

const LEGAL_WORDS = /(terms|conditions|apply|registered|trademark|rights reserved|copyright|privacy|©|®|™|\*)/i;
const CTA_WORDS = /^(shop|buy|order|get|try|learn|sign|join|book|discover|start|download|register|subscribe|see|read|call|visit|claim|explore)\b/i;

/**
 * Infers each text box's role from size and position:
 * headline = largest font (topmost on ties); cta = short text on a shape or starting with an action verb;
 * legal = smallest font in the lower part of the page or with legal wording; body = remaining multi-word text;
 * other = short labels such as a brand name.
 */
export function inferRoles(texts: RoleInput[], page: { width: number; height: number }): Record<string, Role> {
    const roles: Record<string, Role> = {};
    const candidates = texts.filter(t => t.text.trim().length > 0);
    if (!candidates.length) return roles;
    const sizes = candidates.map(t => t.fontSize).sort((a, b) => a - b);
    const maxSize = sizes[sizes.length - 1];
    const minSize = sizes[0];
    const headline = candidates
        .filter(t => t.fontSize >= maxSize - 0.01)
        .sort((a, b) => a.bounds.y - b.bounds.y)[0];
    for (const t of candidates) {
        const words = t.text.trim().split(/\s+/).length;
        const chars = t.text.trim().length;
        const lower = t.bounds.y + t.bounds.height / 2 > page.height * 0.6;
        let role: Role;
        if (t === headline && (candidates.length > 1 || words > 1)) role = "headline";
        else if (chars <= 30 && words <= 5 && (t.onShape || CTA_WORDS.test(t.text.trim()))) role = "cta";
        else if (LEGAL_WORDS.test(t.text) && (t.fontSize <= minSize + 0.01 || lower) && t !== headline) role = "legal";
        else if (t.fontSize <= minSize + 0.01 && lower && sizes.length > 2 && words > 3) role = "legal";
        else if (words >= 4) role = "body";
        else role = "other";
        roles[t.id] = role;
    }
    return roles;
}

// ---------------------------------------------------------------- style ranges ----

/**
 * Remaps style-run lengths proportionally when text length changes (cookbook strategy B):
 * every run keeps at least 1 character, the last run takes the remainder, and the total equals newLen.
 */
export function remapRunLengths(lengths: number[], newLen: number): number[] {
    if (newLen <= 0 || !lengths.length) return [];
    const oldLen = lengths.reduce((a, b) => a + b, 0) || 1;
    if (lengths.length === 1) return [newLen];
    const out: number[] = [];
    let used = 0;
    for (let i = 0; i < lengths.length; i++) {
        const remainingRuns = lengths.length - i - 1;
        if (i === lengths.length - 1) {
            out.push(Math.max(0, newLen - used));
            break;
        }
        let len = Math.max(1, Math.round((lengths[i] / oldLen) * newLen));
        len = Math.min(len, Math.max(0, newLen - used - remainingRuns));
        out.push(len);
        used += len;
    }
    return out.filter((len, i) => len > 0 || i === out.length - 1).map(len => Math.max(0, len));
}

/** Start/length of each paragraph (split on \n), used to re-apply paragraph styles after a rewrite. */
export function paragraphRanges(text: string): { start: number; length: number }[] {
    const ranges: { start: number; length: number }[] = [];
    let start = 0;
    for (const part of text.split("\n")) {
        ranges.push({ start, length: part.length + 1 });
        start += part.length + 1;
    }
    if (ranges.length) ranges[ranges.length - 1].length -= 1;
    return ranges.filter(r => r.length > 0);
}

// ---------------------------------------------------------------- protected strings ----

/** Protected strings that are not present (case-sensitive) in the translated text. */
export function missingProtected(source: string, translated: string, protectedStrings: string[]): string[] {
    return protectedStrings.filter(term => {
        const t = term.trim();
        if (!t) return false;
        const inSource = source.toLowerCase().includes(t.toLowerCase());
        return inSource && !translated.includes(t);
    });
}

// ---------------------------------------------------------------- adapt layout ----

export interface LayoutItem {
    id: string;
    bounds: Rect;
    /** Groups with masks and other unsupported containers keep their size and are only moved. */
    moveOnly?: boolean;
}

export interface LayoutTarget {
    id: string;
    background: boolean;
    /** Uniform scale factor to apply (1 = unchanged). Backgrounds use cover sizing instead. */
    scale: number;
    /** Where the item's centre goes on the new canvas. */
    center: { x: number; y: number };
    /** Cover size for backgrounds. */
    cover?: { width: number; height: number };
}

/**
 * Plans the re-layout after a page resize (cookbook adaptPage):
 * - cover_background: full-bleed items (>= 95% of both dimensions) cover the new canvas; everything else
 *   scales uniformly by the contain factor and keeps its relative centre.
 * - scale_fit: everything, backgrounds included, scales uniformly by the contain factor around the page centre.
 */
export function planAdapt(
    items: LayoutItem[],
    from: { width: number; height: number },
    to: { width: number; height: number },
    strategy: "scale_fit" | "cover_background"
): LayoutTarget[] {
    const k = Math.min(to.width / from.width, to.height / from.height);
    return items.map(item => {
        const b = item.bounds;
        const cx = b.x + b.width / 2;
        const cy = b.y + b.height / 2;
        const background = b.width >= from.width * 0.95 && b.height >= from.height * 0.95;
        if (strategy === "cover_background" && background && !item.moveOnly) {
            return {
                id: item.id,
                background: true,
                scale: Math.max(to.width / from.width, to.height / from.height),
                center: { x: to.width / 2, y: to.height / 2 },
                cover: { width: to.width, height: to.height }
            };
        }
        if (strategy === "scale_fit") {
            // Uniform scale around the page centre, content block centred on the new canvas.
            return {
                id: item.id,
                background,
                scale: item.moveOnly ? 1 : k,
                center: { x: to.width / 2 + (cx - from.width / 2) * k, y: to.height / 2 + (cy - from.height / 2) * k }
            };
        }
        return {
            id: item.id,
            background: false,
            scale: item.moveOnly ? 1 : k,
            center: { x: (cx / from.width) * to.width, y: (cy / from.height) * to.height }
        };
    });
}

/** Transforms a rectangle the way its top-level item was moved: scaled by k around old centre -> new centre. */
export function transformRect(r: Rect, oldCenter: { x: number; y: number }, newCenter: { x: number; y: number }, k: number): Rect {
    return {
        x: newCenter.x + (r.x - oldCenter.x) * k,
        y: newCenter.y + (r.y - oldCenter.y) * k,
        width: r.width * k,
        height: r.height * k
    };
}

/** Offset that moves `r` fully inside a W x H canvas when it fits (clampInto from the cookbook). */
export function clampOffset(r: Rect, W: number, H: number): { dx: number; dy: number } {
    let dx = 0;
    let dy = 0;
    if (r.width <= W) dx = r.x < 0 ? -r.x : Math.min(0, W - (r.x + r.width));
    if (r.height <= H) dy = r.y < 0 ? -r.y : Math.min(0, H - (r.y + r.height));
    return { dx, dy };
}

// ---------------------------------------------------------------- text fit ----

export type FitOutcome = "fits" | "reflowed" | "box_adjusted" | "shrunk" | "overflow";

/** What the fit ladder needs from a text node. The sandbox implements it with real nodes. */
export interface FitMeasurer {
    /** Current text is inside its allowed box (and within max lines). */
    fits(): boolean;
    /** Wraps single-line text inside the allowed width. Returns false when not possible. */
    reflow(): boolean;
    /** Grows the box within safe bounds (no collisions, inside page margins). Returns false when nothing changed. */
    adjustBox(): boolean;
    /** Sets font size to `scale` x the size at the start of fitting. */
    setScale(scale: number): void;
}

export interface FitResult {
    outcome: FitOutcome;
    scale: number;
    tried: FitOutcome[];
}

/**
 * The fit strategy, in order: reflow, then adjust box, then shrink down to minScale, else overflow
 * (the caller then offers a shorter translation and marks the output for review). Never reports a false success.
 */
export function runFitLadder(m: FitMeasurer, minScale: number): FitResult {
    const tried: FitOutcome[] = [];
    if (m.fits()) return { outcome: "fits", scale: 1, tried };
    tried.push("reflowed");
    if (m.reflow() && m.fits()) return { outcome: "reflowed", scale: 1, tried };
    tried.push("box_adjusted");
    if (m.adjustBox() && m.fits()) return { outcome: "box_adjusted", scale: 1, tried };
    tried.push("shrunk");
    const floor = Math.min(1, Math.max(0.05, minScale));
    m.setScale(floor);
    if (!m.fits()) {
        return { outcome: "overflow", scale: floor, tried };
    }
    // Binary search for the largest scale that still fits.
    let lo = floor;
    let hi = 1;
    for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) / 2;
        m.setScale(mid);
        if (m.fits()) lo = mid;
        else hi = mid;
    }
    m.setScale(lo);
    return { outcome: "shrunk", scale: Math.round(lo * 1000) / 1000, tried };
}

/**
 * Estimates how many characters would fit, from how much the text overflows its box at the minimum size.
 * `fill` = needed size / allowed size along the constrained dimension (> 1 means overflowing).
 */
export function estimateMaxChars(chars: number, fill: number): number {
    if (!(fill > 0) || fill <= 1) return chars;
    return Math.max(5, Math.floor((chars / fill) * 0.95));
}

/** Approximate rendered line count from height and font size (line height ~1.2em). */
export function estimateLines(height: number, fontSize: number): number {
    if (fontSize <= 0) return 1;
    return Math.max(1, Math.round(height / (fontSize * 1.2)));
}

/** Whether rect `inner` lies inside `outer`, with a tolerance in px. */
export function insideRect(inner: Rect, outer: Rect, tolerance = 2): boolean {
    return (
        inner.x >= outer.x - tolerance &&
        inner.y >= outer.y - tolerance &&
        inner.x + inner.width <= outer.x + outer.width + tolerance &&
        inner.y + inner.height <= outer.y + outer.height + tolerance
    );
}

/**
 * The grown box for "adjust box": up to +15% width (centred, inside page margins) and down to the
 * nearest obstacle below (or the bottom margin). Obstacles that already overlap the box (e.g. a button
 * behind its label, or a background) are ignored.
 */
export function growBox(box: Rect, page: { width: number; height: number }, obstacles: Rect[]): Rect {
    const margin = Math.round(Math.min(page.width, page.height) * 0.04);
    const overlaps = (a: Rect, b: Rect) =>
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
    // A shape that contains the text (e.g. a button behind its label) bounds the growth.
    let left = margin;
    let right = page.width - margin;
    let bottom = page.height - margin;
    for (const o of obstacles) {
        if (insideRect(box, o, 0.5)) {
            left = Math.max(left, o.x + 4);
            right = Math.min(right, o.x + o.width - 4);
            bottom = Math.min(bottom, o.y + o.height - 4);
        }
    }
    const extraW = box.width * 0.15;
    let x = Math.max(left, box.x - extraW / 2);
    let width = Math.min(right, box.x + box.width + extraW / 2) - x;
    if (width < box.width) {
        x = box.x;
        width = box.width;
    }
    for (const o of obstacles) {
        if (overlaps(o, box)) continue;
        const horizontal = o.x < x + width && x < o.x + o.width;
        if (horizontal && o.y >= box.y + box.height - 0.5 && o.y < bottom) bottom = o.y - 4;
    }
    const height = Math.max(box.height, bottom - box.y);
    return { x, y: box.y, width, height };
}

// ---------------------------------------------------------------- point-text placement ----
// Adobe Express keeps a point-text box's LEFT edge when its text changes (for left-aligned text the box
// grows to the right; centre-aligned keeps its centre), and the Text panel's default "Title" is
// left-aligned even though it looks centred. After translating or shrinking, the sandbox re-places such
// text so it keeps what the designer meant and stays inside the page margins.

/** Original text box facts needed to place a resized text box. */
export interface PlaceBox {
    /** Left edge inside the artboard. */
    l: number;
    /** Original width. */
    w: number;
    /** Artboard width. */
    aw: number;
    /** Alignment: l | c | r. */
    al?: string;
}

/** Horizontal span allowed for text that may move sideways. */
export interface Span {
    lo: number;
    hi: number;
}

/** Artboard width that counts as the side margin (5% each side). */
export const SIDE_MARGIN = 0.05;

/**
 * Horizontal room for text that may be moved sideways: the artboard minus a 5% margin each side,
 * widened to include the original box if the design already sat outside the margins.
 */
export function safeSpan(box: PlaceBox): Span {
    const margin = box.aw * SIDE_MARGIN;
    return { lo: Math.min(margin, box.l), hi: Math.max(box.aw - margin, box.l + box.w) };
}

/** Width available to point text that can be repositioned (see placeLeft). Never below the original width. */
export function movableWidth(box: PlaceBox, span: Span = safeSpan(box)): number {
    return Math.max(box.w, span.hi - span.lo);
}

/** True when a box sits centred on the artboard (within 3% of its width). */
export function looksCentred(box: PlaceBox): boolean {
    return Math.abs(box.l + box.w / 2 - box.aw / 2) <= box.aw * 0.03;
}

/**
 * Where the left edge of a text box of width `width` should go:
 * - centre-aligned text, or left-aligned text that sits centred on the artboard: keep its centre;
 * - right-aligned text: keep the right edge;
 * - other left-aligned text: keep the left edge;
 * then slide it back inside `span` (default: the safe span) if it would cross it.
 */
export function placeLeft(box: PlaceBox, width: number, span: Span = safeSpan(box)): number {
    const al = box.al ?? "l";
    const center = box.l + box.w / 2;
    let left: number;
    if (al === "c" || (al !== "r" && looksCentred(box))) left = center - width / 2;
    else if (al === "r") left = box.l + box.w - width;
    else left = box.l;
    if (width >= span.hi - span.lo) return span.lo;
    return Math.min(Math.max(left, span.lo), span.hi - width);
}

/**
 * The widest span point text may use on its line: the safe span, narrowed by a shape that contains the
 * text (a button behind its label) and by elements beside it on the same band. Never narrower than the box.
 */
export function widenSpan(box: Rect, page: { width: number; height: number }, obstacles: Rect[]): Span {
    const base = safeSpan({ l: box.x, w: box.width, aw: page.width });
    let { lo, hi } = base;
    const right = box.x + box.width;
    for (const o of obstacles) {
        if (insideRect(box, o, 0.5)) {
            lo = Math.max(lo, o.x + 4);
            hi = Math.min(hi, o.x + o.width - 4);
            continue;
        }
        const sameBand = o.y < box.y + box.height && box.y < o.y + o.height;
        if (!sameBand) continue;
        if (o.x >= right - 0.5) hi = Math.min(hi, o.x - 4);
        else if (o.x + o.width <= box.x + 0.5) lo = Math.max(lo, o.x + o.width + 4);
    }
    return { lo: Math.min(lo, box.x), hi: Math.max(hi, right) };
}
