import type {
    ApplyTextRequest,
    ApplyTextResult,
    DocumentSandboxApi,
    GenerateRequest,
    GenerateResult,
    MasterContext,
    MasterText,
    Overflow,
    PageInfo
} from "../src/models/DocumentSandboxApi";
import { estimateMaxChars, fitText, planAdapt, type FitNode, type FitResult, type Obstacle } from "../src/models/layout";
import { inferRoles, mapColor, missingProtected, tokenMap, type Rect } from "../src/models/logic";
import { MAX_PAGES, ROLES, type Reason, type Role, type StepReport } from "../src/models/pipeline";

/**
 * In-memory stand-in for src/sandbox, used only by the QA harness. It models a small document with the
 * sample master page from submission-kits/flowforge/sample-prompts.md, measures text with a simple
 * character-width model and reuses the same pure logic as the real sandbox (adapt plan, fit ladder,
 * colour mapping, role inference). A strip to the right of the panel draws every page so a run can be
 * checked visually (master unchanged, outputs added after it).
 * URL options: ?pages=N starts the document with N pages (to test the 99-page cap), ?lockedFont=1 makes
 * the legal line use a font that is not available for editing.
 */

type Kind = "text" | "rect" | "image";
interface FitRecord {
    box: Rect;
    base: number;
    min: number;
    maxLines: number | null;
    pointText: boolean;
    title?: boolean;
}
interface FNode {
    id: string;
    kind: Kind;
    cx: number;
    cy: number;
    w: number;
    h: number;
    fill?: string;
    text?: string;
    fontSize?: number;
    color?: string;
    layout?: "autoWidth" | "autoHeight";
    bold?: boolean;
    font?: string;
    editable?: boolean;
    fit?: FitRecord;
}
interface FPage {
    id: string;
    name: string;
    width: number;
    height: number;
    bg: string;
    nodes: FNode[];
    out: string | null;
}

const params = new URLSearchParams(window.location.search);
let seq = 100;
const nextId = (p: string) => `${p}${++seq}`;
const CHAR = 0.52; // average glyph width / font size
const LINE = 1.2;

function wrapLines(text: string, width: number, size: number): number {
    let lines = 0;
    for (const para of text.split("\n")) {
        let line = 0;
        lines++;
        for (const word of para.split(/\s+/).filter(Boolean)) {
            const w = (word.length + (line ? 1 : 0)) * size * CHAR;
            if (line && line + w > width) {
                lines++;
                line = word.length * size * CHAR;
            } else line += w;
        }
    }
    return Math.max(1, lines);
}

function layoutText(n: FNode) {
    const size = n.fontSize ?? 16;
    const text = n.text ?? "";
    if (n.layout === "autoWidth") {
        const longest = Math.max(...text.split("\n").map(l => l.length), 1);
        n.w = longest * size * CHAR;
        n.h = text.split("\n").length * size * LINE;
    } else {
        n.h = wrapLines(text, n.w, size) * size * LINE;
    }
}

const rectOf = (n: FNode): Rect => ({ x: n.cx - n.w / 2, y: n.cy - n.h / 2, width: n.w, height: n.h });

function text(id: string, value: string, size: number, color: string, cx: number, cy: number, opts: Partial<FNode> = {}): FNode {
    const n: FNode = { id, kind: "text", cx, cy, w: opts.w ?? 0, h: 0, text: value, fontSize: size, color, layout: opts.w ? "autoHeight" : "autoWidth", font: "SourceSans3-Regular", editable: true, ...opts };
    layoutText(n);
    return n;
}

function makeMaster(): FPage {
    return {
        id: "page-master",
        name: "Summer sale master",
        width: 1080,
        height: 1080,
        bg: "#FFFFFF",
        out: null,
        nodes: [
            text("n-brand", "Lumina", 40, "#0F1A2E", 540, 130, { bold: true, font: "SourceSans3-Bold" }),
            text("n-head", "Summer Sale: 30% off everything", 84, "#0F1A2E", 540, 300, { w: 820, font: "SourceSans3-Black" }),
            text("n-body", "Fresh styles for long days. Online and in stores until 31 August.", 36, "#334155", 540, 540, { w: 760 }),
            { id: "n-button", kind: "rect", cx: 540, cy: 760, w: 300, h: 96, fill: "#2DD4A7" },
            text("n-cta", "Shop now", 36, "#0F1A2E", 540, 760, { font: "SourceSans3-Bold" }),
            text("n-legal", "Terms apply. Lumina is a registered trademark.", 20, "#64748B", 540, 1000, {
                editable: params.get("lockedFont") !== "1",
                font: params.get("lockedFont") === "1" ? "CorporateSerif-Licensed" : "SourceSans3-Regular"
            })
        ]
    };
}

const doc: { pages: FPage[]; current: string } = { pages: [makeMaster()], current: "page-master" };
for (let i = 1; i < Number(params.get("pages") ?? 1); i++) {
    doc.pages.push({ id: `page-extra-${i}`, name: `Page ${i + 1}`, width: 1080, height: 1080, bg: "#F1F5F9", nodes: [], out: null });
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const roleLabel = (role: Role) => ROLES.find(r => r.id === role)?.label ?? "Text";

function readTexts(page: FPage): MasterText[] {
    const shapes = page.nodes.filter(n => n.kind === "rect").map(rectOf);
    const raw = page.nodes
        .filter(n => n.kind === "text")
        .map(n => {
            const b = rectOf(n);
            return {
                id: n.id,
                text: n.text ?? "",
                fontSize: n.fontSize ?? 16,
                bounds: b,
                onShape: shapes.some(s => n.cx >= s.x && n.cx <= s.x + s.width && n.cy >= s.y && n.cy <= s.y + s.height)
            };
        });
    const roles = inferRoles(raw, page);
    return page.nodes
        .filter(n => n.kind === "text")
        .map(n => ({
            id: n.id,
            role: roles[n.id] ?? "other",
            text: n.text ?? "",
            chars: (n.text ?? "").length,
            fontSize: n.fontSize ?? 16,
            bounds: rectOf(n),
            layout: n.layout ?? "autoWidth",
            fonts: [n.font ?? "SourceSans3-Regular"],
            editable: n.editable !== false
        }));
}

function readPage(page: FPage): MasterContext {
    const colors = new Map<string, number>();
    const add = (hex?: string) => hex && colors.set(hex, (colors.get(hex) ?? 0) + 1);
    add(page.bg);
    page.nodes.forEach(n => add(n.kind === "text" ? n.color : n.fill));
    return {
        pageId: page.id,
        pageName: page.name,
        width: page.width,
        height: page.height,
        pageCount: doc.pages.length,
        isOutput: !!page.out,
        texts: readTexts(page),
        elements: page.nodes.map(n => ({
            id: n.id,
            kind: n.kind === "rect" ? "shape" : n.kind,
            label: n.kind === "text" ? (n.text ?? "").slice(0, 28) : `Rectangle ${Math.round(n.w)} x ${Math.round(n.h)}`,
            locked: false
        })),
        imageCount: page.nodes.filter(n => n.kind === "image").length,
        colors: [...colors.entries()].map(([hex, uses]) => ({ hex, uses })),
        unsupported: []
    };
}

/** Same fitting as the real sandbox (src/models/layout.ts), with the character-width text model. */
function fitOne(n: FNode, page: FPage, record: FitRecord): FitResult {
    const { box, base } = record;
    const text = n.text ?? "";
    const lines = text.split("\n");
    const word = Math.max(...text.split(/\s+/).map(w => w.length), 1);
    const node: FitNode = {
        natural: {
            width: Math.max(...lines.map(l => l.length), 1) * base * CHAR,
            height: lines.length * base * LINE,
            lines: lines.length,
            longestWord: word * base * CHAR
        },
        layout(width, scale) {
            n.fontSize = Math.max(1, base * scale);
            if (width === null) n.layout = "autoWidth";
            else if (width !== "keep") {
                n.layout = "autoHeight";
                n.w = width;
            }
            layoutText(n);
            return { width: n.w, height: n.h };
        },
        moveTo(x, y) {
            n.cx = x + n.w / 2;
            n.cy = y + n.h / 2;
        }
    };
    const obstacles: Obstacle[] = page.nodes
        .filter(o => o !== n && !(o.w >= page.width * 0.95 && o.h >= page.height * 0.95))
        .map(o => ({ ...(boxesOf.get(o.id) ?? rectOf(o)), text: o.kind === "text" }));
    return fitText(node, { box, page, obstacles, align: "c", pointText: record.pointText, rotated: false, min: record.min, maxLines: record.maxLines, title: record.title });
}

/** Original boxes of text that has not been fitted yet (node id -> box). */
const boxesOf = new Map<string, Rect>();

function generate(req: GenerateRequest): GenerateResult {
    const master = doc.pages.find(p => p.id === req.masterPageId);
    const fail = (code: string, message: string): GenerateResult => ({ status: "failed", pageId: null, pageName: null, steps: [], reasons: [{ code, message }], overflows: [] });
    const dup = doc.pages.find(p => p.out === req.idempotencyKey);
    if (dup) return { status: "duplicate", pageId: dup.id, pageName: dup.name, steps: [], reasons: [], overflows: [] };
    if (doc.pages.length >= MAX_PAGES) return fail("page_limit", "The document already has 99 pages, the most an Adobe Express document can hold.");
    if (!master) return fail("master_missing", "The master page is no longer in this document.");

    const roles = new Map(readTexts(master).map(t => [t.id, t.role] as const));
    const page: FPage = { ...clone(master), id: nextId("page-"), out: req.idempotencyKey };
    const idMap = new Map<string, FNode>();
    page.nodes.forEach((n, i) => {
        const masterId = master.nodes[i].id;
        n.id = nextId("c-");
        idMap.set(masterId, n);
        roles.set(n.id, roles.get(masterId) ?? "other");
    });
    const masterIdOf = new Map([...idMap.entries()].map(([m, n]) => [n.id, m] as const));
    const after = req.afterPageId ? doc.pages.findIndex(p => p.id === req.afterPageId) : doc.pages.indexOf(master);
    doc.pages.splice((after >= 0 ? after : doc.pages.indexOf(master)) + 1, 0, page);
    doc.current = page.id;

    const readBoxes = () => page.nodes.filter(n => n.kind === "text").forEach(n => boxesOf.set(n.id, rectOf(n)));
    readBoxes();
    const localized = new Set<string>();
    const steps: StepReport[] = [];
    const reasons: Reason[] = [];
    const overflows: Overflow[] = [];
    let review = false;
    const flag = (code: string, message: string) => {
        reasons.push({ code, message });
        review = true;
    };
    // Resizing runs before translating, like the real sandbox; reports keep the plan's order.
    const reports = new Map<string, StepReport>();
    const adaptFirst = [...req.steps].sort((a, b) => Number(b.type === "adapt_canvas") - Number(a.type === "adapt_canvas"));
    for (const step of adaptFirst) {
        if (step.type === "localize_copy") {
            let done = 0;
            let skipped = 0;
            for (const t of step.translations) {
                const n = idMap.get(t.nodeId);
                if (!n || n.kind !== "text") continue;
                if (n.editable === false) {
                    skipped++;
                    flag("font_unavailable", `${roleLabel(roles.get(n.id) ?? "other")}: uses a font that is not available for editing, so it was not translated.`);
                    continue;
                }
                const source = n.text ?? "";
                n.text = t.text;
                layoutText(n);
                localized.add(n.id);
                done++;
                const missing = missingProtected(source, n.text, step.protectedStrings);
                if (missing.length) flag("protected_missing", `${roleLabel(roles.get(n.id) ?? "other")}: protected term "${missing[0]}" is missing from the translation.`);
            }
            steps.push({ type: step.type, status: skipped ? "warning" : "ok", detail: `${done} text boxes translated${skipped ? `, ${skipped} left unchanged` : ""}.` });
        } else if (step.type === "apply_brand_theme") {
            const map = tokenMap(step.tokens);
            const locked = new Set(step.lockedNodeIds.map(id => idMap.get(id)?.id));
            let changed = 0;
            const bg = mapColor(page.bg, map);
            if (bg) {
                page.bg = bg;
                changed++;
            }
            for (const n of page.nodes) {
                if (locked.has(n.id)) continue;
                const key = n.kind === "text" ? "color" : "fill";
                const to = n[key] ? mapColor(n[key] as string, map) : null;
                if (to) {
                    n[key] = to;
                    changed++;
                }
            }
            if (!changed) flag("no_color_match", "No colour in the palette matched this page, so colours are unchanged.");
            steps.push({ type: step.type, status: changed ? "ok" : "warning", detail: changed ? `${changed} colours changed.` : "No matching colours found." });
        } else if (step.type === "adapt_canvas") {
            const from = { width: page.width, height: page.height };
            if (from.width !== step.width || from.height !== step.height) {
                const items = page.nodes.map(n => ({ id: n.id, bounds: rectOf(n), hasText: n.kind === "text" }));
                const targets = planAdapt(items, from, { width: step.width, height: step.height }, step.strategy);
                page.width = step.width;
                page.height = step.height;
                page.nodes.forEach((n, i) => {
                    const t = targets[i];
                    if (t.cover) {
                        n.w = t.cover.width;
                        n.h = t.cover.height;
                    } else {
                        n.w *= t.scale;
                        n.h *= t.scale;
                        if (n.kind === "text") n.fontSize = (n.fontSize ?? 16) * t.scale;
                    }
                    n.cx = t.center.x;
                    n.cy = t.center.y;
                });
                readBoxes();
            }
            steps.push({ type: step.type, status: "ok", detail: `Resized to ${step.width} x ${step.height}.` });
        } else if (step.type === "fit_text") {
            const counts = { fits: 0, reflowed: 0, box_adjusted: 0, shrunk: 0, overflow: 0 };
            const order = (id: string) => {
                const i = step.priority.indexOf(roles.get(id) ?? "other");
                return i === -1 ? 99 : i;
            };
            const min = Math.min(1, Math.max(0.5, step.minFontPct / 100));
            for (const n of page.nodes.filter(x => x.kind === "text" && x.editable !== false).sort((a, b) => order(a.id) - order(b.id))) {
                const box = boxesOf.get(n.id);
                if (!box || (!localized.has(n.id) && !step.maxLines)) continue;
                const record: FitRecord = { box, base: n.fontSize ?? 16, min, maxLines: step.maxLines, pointText: n.layout === "autoWidth", title: ["headline", "cta"].includes(roles.get(n.id) ?? "") };
                const result = fitOne(n, page, record);
                boxesOf.delete(n.id);
                counts[result.outcome]++;
                if (result.outcome === "overflow") {
                    const role = roles.get(n.id) ?? "other";
                    const chars = (n.text ?? "").length;
                    const pct = Math.round(result.scale * 100);
                    overflows.push({ nodeId: n.id, masterNodeId: masterIdOf.get(n.id) ?? n.id, role, text: n.text ?? "", maxChars: estimateMaxChars(chars, result.scale, min, n.layout === "autoHeight"), fontPct: pct });
                    n.fit = record;
                    flag("text_overflow", `${roleLabel(role)} is long in this language, so it was reduced to ${pct}% to fit. Shorter text can be larger.`);
                }
            }
            const parts = [counts.reflowed && `${counts.reflowed} reflowed`, counts.box_adjusted && `${counts.box_adjusted} box adjusted`, counts.shrunk && `${counts.shrunk} shrunk`, counts.overflow && `${counts.overflow} below ${Math.round(min * 100)}% size`].filter(Boolean);
            steps.push({ type: step.type, status: counts.overflow ? "warning" : "ok", detail: parts.length ? `${parts.join(", ")}.` : "All text fits." });
        } else if (step.type === "create_outputs") {
            page.name = step.name;
            steps.push({ type: step.type, status: "ok", detail: `Named "${step.name}".` });
        }
    }
    page.nodes.forEach(n => boxesOf.delete(n.id));
    for (const r of steps) reports.set(r.type, r);
    const ordered = req.steps.flatMap(s => reports.get(s.type) ?? []);
    return { status: review ? "needs_review" : "complete", pageId: page.id, pageName: page.name, steps: ordered, reasons, overflows };
}

function applyTextSync(req: ApplyTextRequest): ApplyTextResult {
    const page = doc.pages.find(p => p.id === req.pageId);
    const n = page?.nodes.find(x => x.id === req.nodeId);
    if (!page || !n) return { ok: false, fits: false, reason: "The text box was not found." };
    const record = n.fit ?? { box: rectOf(n), base: n.fontSize ?? 16, min: 1, maxLines: null, pointText: n.layout === "autoWidth" };
    n.text = req.text;
    const result = fitOne(n, page, record);
    const fits = result.outcome !== "overflow";
    if (fits) delete n.fit;
    return { ok: true, fits, fontPct: Math.round(result.scale * 100) };
}

// ---------------------------------------------------------------- page strip ----

function render() {
    if (params.get("frame") === "full") return;
    let host = document.getElementById("harness-doc");
    if (!host) {
        host = document.createElement("aside");
        host.id = "harness-doc";
        host.setAttribute("aria-label", "Harness document pages");
        const style = document.createElement("style");
        style.textContent = `
            #harness-doc { position: fixed; top: 8px; left: calc(50% + 172px); width: 230px; bottom: 48px; overflow-y: auto;
                font: 11px/1.3 sans-serif; color: #111; display: flex; flex-direction: column; gap: 10px; }
            #harness-doc .hp { background: #fff; border-radius: 6px; padding: 6px; box-shadow: 0 1px 3px rgba(0,0,0,.3); }
            #harness-doc .hp.cur { outline: 3px solid #2DD4A7; }
            #harness-doc .hp-canvas { position: relative; overflow: hidden; margin-top: 4px; border: 1px solid #ccc; }
            #harness-doc .hn { position: absolute; overflow: hidden; white-space: pre-wrap; text-align: center; line-height: 1.2; }
            @media (max-width: 760px) { #harness-doc { display: none; } }`;
        document.head.appendChild(style);
        document.body.appendChild(host);
    }
    host.innerHTML = "";
    for (const page of doc.pages) {
        const scale = 200 / Math.max(page.width, page.height);
        const card = document.createElement("div");
        card.className = `hp${page.id === doc.current ? " cur" : ""}`;
        card.dataset.pageId = page.id;
        const title = document.createElement("div");
        title.textContent = `${page.name} · ${page.width} x ${page.height}${page.out ? "" : page.id === "page-master" ? " (master)" : ""}`;
        card.appendChild(title);
        const canvas = document.createElement("div");
        canvas.className = "hp-canvas";
        canvas.style.width = `${page.width * scale}px`;
        canvas.style.height = `${page.height * scale}px`;
        canvas.style.background = page.bg;
        for (const n of page.nodes) {
            const el = document.createElement("div");
            el.className = "hn";
            const r = rectOf(n);
            Object.assign(el.style, { left: `${r.x * scale}px`, top: `${r.y * scale}px`, width: `${r.width * scale}px`, height: `${r.height * scale}px` });
            if (n.kind === "text") {
                el.textContent = n.text ?? "";
                el.style.color = n.color ?? "#000";
                el.style.fontSize = `${(n.fontSize ?? 16) * scale}px`;
                el.style.fontWeight = n.bold || (n.fontSize ?? 0) > 60 ? "700" : "400";
                if (n.fit) el.style.outline = "1px dashed #c62828";
            } else el.style.background = n.fill ?? "#ccc";
            canvas.appendChild(el);
        }
        card.appendChild(canvas);
        host.appendChild(card);
    }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render);
else render();

const later = <T>(fn: () => T, ms = 250): Promise<T> => new Promise(resolve => setTimeout(() => resolve(fn()), ms));

export const fakeSandbox: DocumentSandboxApi = {
    readMaster: async pageId => {
        const page = doc.pages.find(p => p.id === (pageId ?? doc.current)) ?? doc.pages[0];
        if (pageId && !doc.pages.some(p => p.id === pageId)) throw new Error("The master page is no longer in this document.");
        return readPage(page);
    },
    checkFonts: async names => names.map(name => ({ postscriptName: name, available: name !== "CorporateSerif-Licensed" })),
    listPages: async (): Promise<PageInfo[]> => doc.pages.map(p => ({ id: p.id, name: p.name, width: p.width, height: p.height, outputKey: p.out })),
    generateOutput: req =>
        later(() => {
            const result = generate(req);
            render();
            return result;
        }, 450),
    applyText: req =>
        later(() => {
            const result = applyTextSync(req);
            render();
            return result;
        }),
    retirePage: async pageId => {
        doc.pages = doc.pages.filter(p => p.id !== pageId);
        render();
        return { ok: true, removed: true };
    },
    goToPage: async pageId => {
        if (!doc.pages.some(p => p.id === pageId)) return { ok: false };
        doc.current = pageId;
        render();
        document.querySelector(`#harness-doc [data-page-id="${pageId}"]`)?.scrollIntoView({ block: "nearest" });
        return { ok: true };
    }
};

declare global {
    interface Window {
        __harnessDoc?: typeof doc;
    }
}
window.__harnessDoc = doc;
