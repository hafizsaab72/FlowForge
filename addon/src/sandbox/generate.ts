// Output generation, in two page visits:
//   1. visit the master: read it and clone it with ActivePageNode.cloneInPlace();
//   2. visit the clone: resize, translate, recolour and fit it.
// The second visit matters. Right after cloneInPlace() Adobe Express reports the clone's text at 72 ppi,
// whatever the page's real resolution, so on a print page (A4 at 300 ppi) every text box measures 0.24x its
// real size. Once the clone is visited on its own, its measurements are correct.
// LDS rules: only plain data crosses an await, never a node. The master page is only read, never changed.
import { constants, editor, viewport } from "express-document-sdk";
import type { ActivePageNode, ArtboardNode, CharacterStylesRange, Node, PageNode, StandaloneTextNode, TextNode, VisualNode } from "express-document-sdk";
import type {
    ApplyTextRequest,
    ApplyTextResult,
    ExecStep,
    GenerateRequest,
    GenerateResult,
    Overflow
} from "../models/DocumentSandboxApi";
import {
    hexToRgb,
    mapColor,
    missingProtected,
    paragraphRanges,
    remapRunLengths,
    rgbToHex,
    tokenMap,
    type Rect
} from "../models/logic";
import { estimateMaxChars, fitText, placeText, planAdapt, type Align, type FitNode, type FitResult, type Obstacle } from "../models/layout";
import { MAX_PAGES, ROLES, type Reason, type Role, type StepReport } from "../models/pipeline";
import { boundsOn, findPage, isFillable, isText, layoutKind, readTexts, solidFillHex, T, walkPage, type WalkEntry } from "./doc";

const OUT_KEY = "ff:out";
const RUN_KEY = "ff:run";
const FIT_KEY = "ff:fit";
/** Marks a copy that is still being built. */
const WIP_KEY = "ff:wip";

const roleLabel = (role: Role) => ROLES.find(r => r.id === role)?.label ?? "Text";

function errorText(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.replace(/\s+/g, " ").trim().slice(0, 200) || "Unexpected error";
}

function alignOf(node: TextNode): Align {
    const align = node.textAlignment;
    if (align === constants.TextAlignment.left || align === constants.TextAlignment.justifyLeft) return "l";
    if (align === constants.TextAlignment.right) return "r";
    return "c";
}

/** Moves a node by an offset given in artboard units, also when it sits inside (rotated) groups. */
function moveBy(node: Node, artboard: ArtboardNode, dx: number, dy: number): void {
    if (Math.abs(dx) < 0.25 && Math.abs(dy) < 0.25) return;
    const parent = node.parent as VisualNode | undefined;
    let x = dx;
    let y = dy;
    if (parent && parent.id !== artboard.id) {
        const from = artboard.localPointInNode({ x: 0, y: 0 }, parent);
        const to = artboard.localPointInNode({ x: dx, y: dy }, parent);
        x = to.x - from.x;
        y = to.y - from.y;
    }
    node.translation = { x: node.translation.x + x, y: node.translation.y + y };
}

/** True when the node or a group around it is turned: its bounds then don't follow the lines of text. */
function isRotated(node: Node, artboard: ArtboardNode): boolean {
    let current: { id: string; rotation?: number; parent?: unknown } | undefined = node;
    while (current && current.id !== artboard.id) {
        const turn = Math.abs(((current.rotation ?? 0) % 360) + 360) % 360;
        if (turn > 1 && turn < 359) return true;
        current = current.parent as typeof current;
    }
    return false;
}

const PLAIN_RECTANGLES = new Set<string>([T.rectangle, T.mediaContainer, T.imageRectangle, T.unknownMediaRectangle]);

/** Everything on the page that text must stay clear of, apart from full-page backgrounds and text itself. */
function shapesOn(entries: WalkEntry[], page: { width: number; height: number }): Obstacle[] {
    return entries
        .filter(e => !isText(e.node) && e.node.type !== T.group)
        .map(e => ({ ...boundsOn(e.node, e.artboard), soft: !PLAIN_RECTANGLES.has(e.node.type) }))
        .filter(b => b.width > 0 && b.height > 0 && !(b.width >= page.width * 0.95 && b.height >= page.height * 0.95));
}

// ---------------------------------------------------------------- text replacement ----

/** Replaces all text while keeping character and paragraph styles (cookbook 3.2, strategies A and B). */
export function replaceKeepingStyles(node: TextNode, newText: string): void {
    const model = node.fullContent;
    const runs: readonly CharacterStylesRange[] = model.characterStyleRanges;
    const paras = model.paragraphStyleRanges;
    if (runs.length <= 1 && paras.length <= 1) {
        // No third argument: avoids the TextStyleSource reset bug; keeps the first character's style.
        model.replaceText(newText, { start: 0, length: model.text.length });
        return;
    }
    model.text = newText;
    if (!newText.length) return;
    const lengths = remapRunLengths(
        runs.map(r => r.length),
        newText.length
    );
    let start = 0;
    runs.forEach((run, i) => {
        const length = Math.min(lengths[i] ?? 0, newText.length - start);
        if (length <= 0) return;
        const { length: _length, font, ...rest } = run as CharacterStylesRange & { start?: number };
        delete (rest as { start?: number }).start;
        // applyCharacterStyles keeps unspecified fields, so an unavailable font can simply be omitted.
        model.applyCharacterStyles(font.availableForEditing ? { ...rest, font } : rest, { start, length });
        start += length;
    });
    const ranges = paragraphRanges(newText);
    ranges.forEach((range, i) => {
        const p = paras[Math.min(i, paras.length - 1)];
        if (p) model.applyParagraphStyles({ lineSpacing: p.lineSpacing, spaceBefore: p.spaceBefore, spaceAfter: p.spaceAfter }, range);
    });
}

// ---------------------------------------------------------------- fitting ----

const LINE_BREAK = /[\n\r\u000b\u2028\u2029]/;

/** Implements FitNode for a real, standalone text node. `base` = font sizes at full size, one per style run. */
function fitNodeFor(node: StandaloneTextNode, artboard: ArtboardNode, base: number[], rotated: boolean): FitNode {
    const setScale = (scale: number) => {
        const model = node.fullContent;
        let start = 0;
        // Copy the ranges first: applying styles while reading them would shift the runs.
        [...model.characterStyleRanges].forEach((run, i) => {
            const size = base[Math.min(i, base.length - 1)] ?? run.fontSize;
            model.applyCharacterStyles({ fontSize: Math.max(1, size * scale) }, { start, length: run.length });
            start += run.length;
        });
    };
    // Layout widths are in the node's own units; groups may carry a scale of their own.
    const ratio = () => {
        const own = node.boundsLocal.width;
        return own > 0 && !rotated ? boundsOn(node, artboard).width / own : 1;
    };
    const setWidth = (width: number | null) => {
        const kind = layoutKind(node);
        if (width === null) {
            if (kind !== "autoWidth") node.layout = { type: constants.TextLayout.autoWidth };
        } else node.layout = { type: constants.TextLayout.autoHeight, width: width / ratio() };
    };
    const text = node.fullContent.text;
    let natural = { width: 0, height: 0, lines: 1, longestWord: 0 };
    if (!rotated) {
        const lines = text.split(LINE_BREAK);
        const longestLine = Math.max(1, ...lines.map(l => l.length));
        const longestWord = Math.max(0, ...text.split(/[\s\u200b]+/).map(w => w.length));
        setWidth(null);
        setScale(1);
        const b = boundsOn(node, artboard);
        // 8% allowance: letters differ in width, and a word must never be split across lines.
        natural = { width: b.width, height: b.height, lines: lines.length, longestWord: (b.width * longestWord * 1.08) / longestLine };
    }
    return {
        natural,
        layout(width, scale) {
            if (width !== "keep") setWidth(width);
            setScale(scale);
            const b = boundsOn(node, artboard);
            return { width: b.width, height: b.height };
        },
        moveTo(x, y) {
            const b = boundsOn(node, artboard);
            moveBy(node, artboard, x - b.x, y - b.y);
        }
    };
}

interface FitRecord {
    /** The original text's box on this page. */
    box: Rect;
    base: number[];
    min: number;
    maxLines: number | null;
    pointText: boolean;
    title?: boolean;
}

/** Fits one text box; returns the result and applies it. */
function fitOne(node: StandaloneTextNode, artboard: ArtboardNode, record: FitRecord, obstacles: Obstacle[]): FitResult {
    const rotated = isRotated(node, artboard);
    const page = { width: artboard.width, height: artboard.height };
    const align = alignOf(node);
    const result = fitText(fitNodeFor(node, artboard, record.base, rotated), { ...record, page, obstacles, align, rotated });
    // A left-aligned title that looked centred on one line should still look centred on two.
    if (result.wrapped && align === "l" && Math.abs(record.box.x + record.box.width / 2 - page.width / 2) <= page.width * 0.03) {
        node.textAlignment = constants.TextAlignment.center;
    }
    return result;
}

// ---------------------------------------------------------------- generation ----

// Each step receives the page it works on as an explicit ActivePageNode argument (never read from ctx),
// so the page a node comes from is always the one active inside the visitPages callback.
interface Ctx {
    artboard: ArtboardNode;
    /** master node id -> clone node */
    map: Map<string, Node>;
    /** clone text id -> box of the original text on this page, after resizing (artboard coordinates) */
    boxes: Map<string, Rect>;
    /** Text boxes that were a single line by design (point text). */
    pointText: Set<string>;
    roles: Map<string, Role>;
    masterIdOf: Map<string, string>;
    localized: Set<string>;
    overflows: Overflow[];
    reasons: Reason[];
    review: boolean;
}

function reason(ctx: Ctx, code: string, message: string, review = true) {
    ctx.reasons.push({ code, message: message.slice(0, 300) });
    if (review) ctx.review = true;
}

function runLocalize(ctx: Ctx, step: Extract<ExecStep, { type: "localize_copy" }>): StepReport {
    let done = 0;
    let skipped = 0;
    const seenModels = new Set<string>();
    for (const { nodeId, text } of step.translations) {
        const node = ctx.map.get(nodeId);
        if (!node || !isText(node)) {
            skipped++;
            continue;
        }
        const model = node.fullContent;
        if (seenModels.has(model.id)) continue;
        seenModels.add(model.id);
        const role = roleLabel(ctx.roles.get(node.id) ?? "other");
        if (layoutKind(node) === "unsupported") {
            skipped++;
            reason(ctx, "unsupported_text", `${role}: text on a path or circular text was left unchanged.`);
            continue;
        }
        if (model.hasUnavailableFonts()) {
            skipped++;
            reason(ctx, "font_unavailable", `${role}: uses a font that is not available for editing, so it was not translated.`);
            continue;
        }
        const source = model.text;
        try {
            replaceKeepingStyles(node, text);
        } catch (error) {
            // One text box failing must not stop the rest of the page.
            console.error("[FlowForge] translating a text box failed", error);
            skipped++;
            reason(ctx, "localize_failed", `${role}: the translation could not be written (${errorText(error)}).`);
            continue;
        }
        ctx.localized.add(node.id);
        done++;
        const missing = missingProtected(source, model.text, step.protectedStrings);
        if (missing.length) {
            reason(ctx, "protected_missing", `${role}: protected term "${missing[0]}" is missing from the translation.`);
        }
    }
    const detail = `${done} text box${done === 1 ? "" : "es"} translated${skipped ? `, ${skipped} left unchanged` : ""}.`;
    return { type: step.type, status: skipped ? "warning" : "ok", detail };
}

function runTheme(page: ActivePageNode, ctx: Ctx, step: Extract<ExecStep, { type: "apply_brand_theme" }>): StepReport {
    const map = tokenMap(step.tokens);
    const locked = new Set(step.lockedNodeIds.map(id => ctx.map.get(id)?.id).filter(Boolean) as string[]);
    let changed = 0;
    let failed = 0;
    for (const artboard of page.artboards) {
        const hex = solidFillHex(artboard);
        const to = hex && mapColor(hex, map);
        if (to) {
            artboard.fill = editor.makeColorFill({ ...hexToRgb(to), alpha: 1 });
            changed++;
        }
    }
    for (const entry of walkPage(page)) {
        const node = entry.node;
        if (node.locked || locked.has(node.id) || locked.has(entry.top.id)) continue;
        try {
            if (isFillable(node)) {
                const fill = (node as unknown as { fill?: { type: unknown; color: { alpha: number } } }).fill;
                const hex = solidFillHex(node);
                const to = hex && mapColor(hex, map);
                if (to && fill) {
                    (node as unknown as { fill: unknown }).fill = editor.makeColorFill({ ...hexToRgb(to), alpha: fill.color.alpha });
                    changed++;
                }
            } else if (node.type === T.solidColorShape) {
                const shape = node as unknown as { color?: { red: number; green: number; blue: number; alpha: number } };
                const to = shape.color && mapColor(rgbToHex(shape.color), map);
                if (to && shape.color) {
                    shape.color = { ...hexToRgb(to), alpha: shape.color.alpha };
                    changed++;
                }
            } else if (isText(node)) {
                const model = node.fullContent;
                let start = 0;
                for (const run of model.characterStyleRanges) {
                    const to = mapColor(rgbToHex(run.color), map);
                    if (to) {
                        model.applyCharacterStyles({ color: { ...hexToRgb(to), alpha: run.color.alpha } }, { start, length: run.length });
                        changed++;
                    }
                    start += run.length;
                }
            }
        } catch {
            failed++;
        }
    }
    if (failed) reason(ctx, "theme_partial", `${failed} element${failed === 1 ? "" : "s"} could not be recoloured.`);
    if (!changed) {
        reason(ctx, "no_color_match", "No colour in the palette matched this page, so colours are unchanged.");
        return { type: step.type, status: "warning", detail: "No matching colours found." };
    }
    return { type: step.type, status: failed ? "warning" : "ok", detail: `${changed} colour${changed === 1 ? "" : "s"} changed.` };
}

/** Scales a top-level element to k times its size and checks the result. Returns false when Express didn't follow. */
function scaleNode(node: Node, k: number): boolean {
    const want = node.boundsInParent.width * k;
    if (!(want > 0) || Math.abs(k - 1) < 1e-3) return true;
    // Some artwork carries its own scale, so a width in local units can miss: measure, correct, measure.
    for (let i = 0; i < 3; i++) {
        const ratio = want / node.boundsInParent.width;
        if (Math.abs(ratio - 1) < 0.01) return true;
        node.resize({ width: node.boundsLocal.width * ratio, behavior: constants.ResizeBehavior.proportional, avoidScalingVisualDetailsIfPossible: false });
    }
    return Math.abs(node.boundsInParent.width / want - 1) < 0.05;
}

function runAdapt(page: ActivePageNode, step: Extract<ExecStep, { type: "adapt_canvas" }>, ctx: Ctx): StepReport {
    const from = { width: page.width, height: page.height };
    if (Math.abs(from.width - step.width) < 1 && Math.abs(from.height - step.height) < 1) {
        return { type: step.type, status: "ok", detail: "Already this size." };
    }
    const withText = new Set(walkPage(page).filter(e => isText(e.node)).map(e => e.top.id));
    const items = ctx.artboard.children.toArray().map(node => ({ node: node as Node, bounds: node.boundsInParent }));
    const targets = planAdapt(
        items.map(i => ({ id: i.node.id, bounds: i.bounds, hasText: withText.has(i.node.id) })),
        from,
        { width: step.width, height: step.height },
        step.strategy
    );
    page.width = step.width;
    page.height = step.height;
    let failed = 0;
    items.forEach(({ node }, i) => {
        const target = targets[i];
        try {
            if (target.cover) {
                node.resize({ width: target.cover.width, height: target.cover.height, behavior: constants.ResizeBehavior.cover, avoidScalingVisualDetailsIfPossible: false });
            } else if (!scaleNode(node, target.scale)) failed++;
        } catch (error) {
            console.error("[FlowForge] resizing an element failed", error);
            failed++;
        }
        try {
            const b = node.boundsInParent;
            moveBy(node, ctx.artboard, target.center.x - (b.x + b.width / 2), target.center.y - (b.y + b.height / 2));
        } catch {
            failed++;
        }
    });
    if (failed) reason(ctx, "adapt_partial", `${failed} element${failed === 1 ? "" : "s"} could not be resized. Check the layout.`);
    return { type: step.type, status: failed ? "warning" : "ok", detail: `Resized to ${step.width} x ${step.height}.` };
}

/** Text boxes to fit: translated ones, and all of them when the plan limits the number of lines. */
function runFit(page: ActivePageNode, ctx: Ctx, step: Extract<ExecStep, { type: "fit_text" }>): StepReport {
    const { artboard } = ctx;
    const order = (role: Role) => {
        const i = step.priority.indexOf(role);
        return i === -1 ? 99 : i;
    };
    const entries = walkPage(page);
    const texts = entries.filter(e => isText(e.node)).map(e => e.node as TextNode);
    const shapes = shapesOn(entries, artboard);
    // Space taken by each text: its original box until it has been fitted, then its real bounds.
    const taken = new Map<string, Rect>(texts.map(t => [t.id, ctx.boxes.get(t.id) ?? boundsOn(t, artboard)] as const));
    const min = Math.min(1, Math.max(0.5, step.minFontPct / 100));
    const seen = new Set<string>();
    const fitted: { node: StandaloneTextNode; role: Role; record: FitRecord; result: FitResult }[] = [];
    const queue = [...texts].sort((a, b) => order(ctx.roles.get(a.id) ?? "other") - order(ctx.roles.get(b.id) ?? "other"));
    for (const node of queue) {
        const model = node.fullContent;
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        const box = ctx.boxes.get(node.id);
        const role = ctx.roles.get(node.id) ?? "other";
        if (!box || layoutKind(node) === "unsupported" || model.hasUnavailableFonts() || !model.text.trim()) continue;
        // Text that wasn't translated was resized with the design, so it still fits as designed.
        if (!ctx.localized.has(node.id) && !step.maxLines) continue;
        if (!node.isStandaloneText()) {
            // Linked text frames clip overflow and there is no stable API to detect it: flag for review if text grew.
            if (ctx.localized.has(node.id)) reason(ctx, "linked_frame", `${roleLabel(role)}: linked text frame, check the fit manually.`);
            continue;
        }
        const record: FitRecord = {
            box,
            base: model.characterStyleRanges.map(r => r.fontSize),
            min,
            maxLines: step.maxLines,
            pointText: ctx.pointText.has(node.id),
            title: role === "headline" || role === "cta"
        };
        const obstacles = [...shapes, ...[...taken].filter(([id]) => id !== node.id).map(([, b]) => ({ ...b, text: true }))];
        try {
            const result = fitOne(node, artboard, record, obstacles);
            fitted.push({ node, role, record, result });
        } catch (error) {
            console.error("[FlowForge] fitting a text box failed", error);
            reason(ctx, "fit_failed", `${roleLabel(role)}: the text could not be fitted (${errorText(error)}). Check it on the page.`);
        }
        taken.set(node.id, boundsOn(node, artboard));
    }
    // Text boxes that share a size in the design (list items, columns) keep sharing one after shrinking.
    const sizeOf = (r: FitRecord) => Math.round(Math.max(1, ...r.base) * 10);
    for (const f of fitted) {
        const peers = fitted.filter(o => o !== f && o.role === f.role && sizeOf(o.record) === sizeOf(f.record)).map(o => o.result.scale);
        const common = Math.max(min, Math.min(...peers, 1));
        if (common < f.result.scale - 0.01) f.result.apply(common);
    }
    const counts: Record<FitResult["outcome"], number> = { fits: 0, reflowed: 0, box_adjusted: 0, shrunk: 0, overflow: 0 };
    for (const { node, role, record, result } of fitted) {
        counts[result.outcome]++;
        if (result.outcome !== "overflow") continue;
        const text = node.fullContent.text;
        const wraps = layoutKind(node) === "autoHeight";
        const pct = Math.round(result.scale * 100);
        ctx.overflows.push({
            nodeId: node.id,
            masterNodeId: ctx.masterIdOf.get(node.id) ?? node.id,
            role,
            text,
            maxChars: estimateMaxChars(text.length, result.scale, min, wraps),
            fontPct: pct
        });
        reason(ctx, "text_overflow", `${roleLabel(role)} is long in this language, so it was reduced to ${pct}% to fit. Shorter text can be larger.`);
        try {
            const data = JSON.stringify(record);
            if (data.length < 2500) node.addOnData.setItem(FIT_KEY, data);
        } catch {
            // addOnData quota: the shorter-text step then works from the current size.
        }
    }
    const parts = [
        counts.reflowed && `${counts.reflowed} reflowed`,
        counts.box_adjusted && `${counts.box_adjusted} box adjusted`,
        counts.shrunk && `${counts.shrunk} shrunk`,
        counts.overflow && `${counts.overflow} below ${Math.round(min * 100)}% size`
    ].filter(Boolean);
    return {
        type: step.type,
        status: counts.overflow ? "warning" : "ok",
        detail: parts.length ? `${parts.join(", ")}.` : "All text fits."
    };
}

/** Without a fit step, translated text at least keeps its place in the design. */
function keepAnchors(page: ActivePageNode, ctx: Ctx): void {
    for (const { node } of walkPage(page)) {
        const box = ctx.boxes.get(node.id);
        if (!box || !isText(node) || !ctx.localized.has(node.id)) continue;
        const b = boundsOn(node, ctx.artboard);
        const at = placeText(b, box, { x: 0, y: 0, width: ctx.artboard.width, height: ctx.artboard.height }, alignOf(node), false);
        moveBy(node, ctx.artboard, at.x - b.x, at.y - b.y);
    }
}

/** What the second visit needs to know about the master: plain data only. */
interface MasterSnapshot {
    nodes: { id: string; type: string; role: Role | null; bounds: Rect | null }[];
}

function snapshotOf(master: ActivePageNode): MasterSnapshot {
    const entries = walkPage(master);
    const roles = new Map(readTexts(master, entries).map(t => [t.id, t.role] as const));
    return {
        nodes: entries.map(({ node, artboard }) => ({
            id: node.id,
            type: node.type,
            role: roles.get(node.id) ?? null,
            bounds: isText(node) ? boundsOn(node, artboard) : null
        }))
    };
}

/** True once Adobe Express measures the clone's text like the master's (see the note at the top). */
function isSettled(entries: WalkEntry[], master: MasterSnapshot): boolean {
    return entries.every((e, i) => {
        const want = master.nodes[i]?.bounds;
        if (!want || !isText(e.node) || want.width < 1 || want.height < 1) return true;
        const b = boundsOn(e.node, e.artboard);
        return Math.abs(b.width / want.width - 1) < 0.03 && Math.abs(b.height / want.height - 1) < 0.03;
    });
}

/** Resizing runs first, on the untranslated design, so every text box's own space is known exactly. */
const RUN_ORDER: ExecStep["type"][] = ["adapt_canvas", "localize_copy", "apply_brand_theme", "fit_text", "create_outputs"];

function build(page: ActivePageNode, req: GenerateRequest, master: MasterSnapshot): GenerateResult {
    const entries = walkPage(page);
    const artboard = page.artboards.first as ArtboardNode;
    const ctx: Ctx = {
        artboard,
        map: new Map(),
        boxes: new Map(),
        pointText: new Set(),
        roles: new Map(),
        masterIdOf: new Map(),
        localized: new Set(),
        overflows: [],
        reasons: [],
        review: false
    };
    const sameShape = entries.length === master.nodes.length && entries.every((e, i) => e.node.type === master.nodes[i].type);
    if (sameShape) {
        entries.forEach(({ node }, i) => {
            const from = master.nodes[i];
            ctx.map.set(from.id, node);
            ctx.masterIdOf.set(node.id, from.id);
            if (from.role) ctx.roles.set(node.id, from.role);
        });
    } else {
        reason(ctx, "structure_mismatch", "The copy did not match the master's structure, so text and locked elements could not be matched.");
    }
    for (const { node } of entries) if (isText(node) && layoutKind(node) === "autoWidth") ctx.pointText.add(node.id);
    const readBoxes = () => {
        for (const e of walkPage(page)) if (isText(e.node)) ctx.boxes.set(e.node.id, boundsOn(e.node, e.artboard));
    };
    readBoxes();
    const reports = new Map<ExecStep, StepReport>();
    let failedSteps = 0;
    for (const step of [...req.steps].sort((a, b) => RUN_ORDER.indexOf(a.type) - RUN_ORDER.indexOf(b.type))) {
        try {
            if (step.type === "adapt_canvas") {
                reports.set(step, runAdapt(page, step, ctx));
                readBoxes();
            } else if (step.type === "localize_copy") {
                reports.set(step, runLocalize(ctx, step));
                if (!req.steps.some(s => s.type === "fit_text")) keepAnchors(page, ctx);
            } else if (step.type === "apply_brand_theme") reports.set(step, runTheme(page, ctx, step));
            else if (step.type === "fit_text") reports.set(step, runFit(page, ctx, step));
            else if (step.type === "create_outputs") {
                page.name = step.name;
                reports.set(step, { type: step.type, status: "ok", detail: `Named "${step.name}".` });
            }
        } catch (error) {
            console.error(`[FlowForge] step ${step.type} failed`, error);
            failedSteps++;
            reports.set(step, { type: step.type, status: "failed", detail: errorText(error) });
            reason(ctx, "step_failed", `A step failed: ${errorText(error)}`, false);
        }
    }
    // Tagged only when finished, so a retry can never mistake a half-built page for a result.
    page.addOnData.setItem(OUT_KEY, req.idempotencyKey);
    page.addOnData.setItem(RUN_KEY, req.runId);
    page.addOnData.removeItem(WIP_KEY);
    const status = failedSteps ? "partial" : ctx.review ? "needs_review" : "complete";
    return {
        status,
        pageId: page.id,
        pageName: page.name ?? "",
        steps: req.steps.flatMap(s => reports.get(s) ?? []),
        reasons: ctx.reasons,
        overflows: ctx.overflows
    };
}

export async function generateOutput(req: GenerateRequest): Promise<GenerateResult> {
    const pages = editor.documentRoot.pages;
    const existing = pages.toArray().find(p => p.addOnData.getItem(OUT_KEY) === req.idempotencyKey);
    if (existing) {
        return { status: "duplicate", pageId: existing.id, pageName: existing.name ?? "", steps: [], reasons: [], overflows: [] };
    }
    const fail = (code: string, message: string): GenerateResult => ({
        status: "failed",
        pageId: null,
        pageName: null,
        steps: [],
        reasons: [{ code, message }],
        overflows: []
    });
    // A copy left unfinished by an interrupted attempt is replaced, not kept.
    for (const p of pages.toArray()) if (p.addOnData.getItem(WIP_KEY) === req.idempotencyKey) await retirePage(p.id);
    if (pages.length >= MAX_PAGES) return fail("page_limit", "The document already has 99 pages, the most an Adobe Express document can hold.");
    const master = findPage(req.masterPageId);
    if (!master) return fail("master_missing", "The master page is no longer in this document.");
    let snapshot: MasterSnapshot | null = null;
    let cloneId: string | null = null;
    let result: GenerateResult | null = null;
    try {
        await pages.visitPages([master], active => {
            snapshot = snapshotOf(active);
            // The clone returned by cloneInPlace() is only used synchronously, inside this callback.
            const clone = active.cloneInPlace();
            clone.addOnData.setItem(WIP_KEY, req.idempotencyKey);
            cloneId = clone.id;
            const after = req.afterPageId ? findPage(req.afterPageId) : undefined;
            if (after && after.id !== clone.id) {
                try {
                    pages.moveAfter(clone, after);
                } catch {
                    // Order is cosmetic; the page is still correct.
                }
            }
        });
        // Normally the first visit is enough; a very heavy page may need another before its text is measured.
        for (let attempt = 1; attempt <= 3 && !result; attempt++) {
            const clone = cloneId ? findPage(cloneId) : undefined;
            if (!clone || !snapshot) break;
            const data: MasterSnapshot = snapshot;
            await pages.visitPages([clone], active => {
                if (attempt < 3 && !isSettled(walkPage(active), data)) return;
                result = build(active, req, data);
            });
        }
    } catch (error) {
        const orphan = cloneId ? findPage(cloneId) : undefined;
        const cancelled = (error as { name?: string })?.name === constants.ErrorNames.userCancelled;
        if (!cancelled) console.error("[FlowForge] generateOutput failed", error);
        const failed = cancelled
            ? fail("cancelled", "Cancelled in Adobe Express.")
            : fail("generate_failed", `This page could not be created: ${errorText(error)}`);
        // Report a half-built page, so Retry replaces it instead of keeping it.
        return orphan ? { ...failed, pageId: orphan.id, pageName: orphan.name ?? "" } : failed;
    }
    return result ?? fail("generate_failed", "This page could not be created.");
}

export async function applyText(req: ApplyTextRequest): Promise<ApplyTextResult> {
    const target = findPage(req.pageId);
    if (!target) return { ok: false, fits: false, reason: "The page is no longer in this document." };
    let out: ApplyTextResult = { ok: false, fits: false, reason: "The text box was not found. It may have been deleted." };
    try {
        await editor.documentRoot.pages.visitPages([target], page => {
            const entries = walkPage(page);
            const entry = entries.find(e => e.node.id === req.nodeId);
            if (!entry || !isText(entry.node)) return;
            const node = entry.node;
            if (node.fullContent.hasUnavailableFonts()) {
                out = { ok: false, fits: false, reason: "This text uses a font that is not available for editing." };
                return;
            }
            const artboard = entry.artboard;
            const record = savedFit(node) ?? {
                box: boundsOn(node, artboard),
                base: node.fullContent.characterStyleRanges.map(r => r.fontSize),
                min: 1,
                maxLines: null,
                pointText: layoutKind(node) === "autoWidth"
            };
            replaceKeepingStyles(node, req.text);
            out = { ok: true, fits: true };
            if (!node.isStandaloneText() || layoutKind(node) === "unsupported") return;
            try {
                const others = entries
                    .filter(e => isText(e.node) && e.node.id !== node.id)
                    .map(e => ({ ...boundsOn(e.node, e.artboard), text: true }));
                // Starts again from the full font size, so the shorter text ends up as large as it can be.
                const result = fitOne(node, artboard, record, [...shapesOn(entries, artboard), ...others]);
                const fits = result.outcome !== "overflow";
                if (fits) node.addOnData.removeItem(FIT_KEY);
                out = { ok: true, fits, fontPct: Math.round(result.scale * 100) };
            } catch (error) {
                // The new text is on the page; only its size could not be adjusted.
                console.error("[FlowForge] fitting the shorter text failed", error);
                out = { ok: true, fits: false };
            }
        });
    } catch (error) {
        console.error("[FlowForge] applying the shorter text failed", error);
        return { ok: false, fits: false, reason: `The shorter text couldn't be applied (${errorText(error)}). Edit it on the page.` };
    }
    return out;
}

function savedFit(node: Node): FitRecord | null {
    try {
        const data = JSON.parse(node.addOnData.getItem(FIT_KEY) ?? "null") as Partial<FitRecord> | null;
        // Pages made by FlowForge 1.0.4 and earlier stored a different shape.
        if (!data?.box || !Array.isArray(data.base) || typeof data.pointText !== "boolean") return null;
        return data as FitRecord;
    } catch {
        return null;
    }
}

export async function retirePage(pageId: string): Promise<{ ok: boolean; removed: boolean }> {
    const page = findPage(pageId);
    if (!page) return { ok: true, removed: true };
    try {
        editor.documentRoot.pages.remove(page);
        return { ok: true, removed: true };
    } catch {
        // Removing pages is not guaranteed; retire it instead so the retry creates a fresh page.
        page.addOnData.removeItem(OUT_KEY);
        page.addOnData.removeItem(WIP_KEY);
        page.name = `${page.name ?? "Page"} (replaced)`;
        return { ok: true, removed: false };
    }
}

export async function goToPage(pageId: string): Promise<{ ok: boolean }> {
    const page = findPage(pageId);
    if (!page) return { ok: false };
    await editor.documentRoot.pages.visitPages([page], active => {
        const first = active.artboards.first;
        if (first) viewport.bringIntoView(first);
    });
    return { ok: true };
}
