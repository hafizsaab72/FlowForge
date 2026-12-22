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
