// Output generation: clone the master with ActivePageNode.cloneInPlace() and run the steps on the clone.
// LDS rules: every await happens before any node is read; all node work runs synchronously inside one
// visitPages callback, so no node reference crosses an await. The master page is only read, never changed.
import { constants, editor, viewport } from "express-document-sdk";
import type { ActivePageNode, ArtboardNode, CharacterStylesRange, Node, PageNode, TextNode } from "express-document-sdk";
import type {
    ApplyTextRequest,
    ApplyTextResult,
    ExecStep,
    GenerateRequest,
    GenerateResult,
    Overflow
} from "../models/DocumentSandboxApi";
import {
    clampOffset,
    estimateMaxChars,
    estimateLines,
    growBox,
    hexToRgb,
    insideRect,
    mapColor,
    missingProtected,
    paragraphRanges,
    placeLeft,
    planAdapt,
    remapRunLengths,
    rgbToHex,
    runFitLadder,
    tokenMap,
    transformRect,
    widenSpan,
    type FitMeasurer,
    type Rect
} from "../models/logic";
import { MAX_PAGES, ROLES, type Reason, type Role, type StepReport } from "../models/pipeline";
import { boundsOn, findPage, isFillable, isMoveOnly, isText, layoutKind, readTexts, solidFillHex, T, walkPage } from "./doc";

const OUT_KEY = "ff:out";
const RUN_KEY = "ff:run";
const FIT_KEY = "ff:fit";

const roleLabel = (role: Role) => ROLES.find(r => r.id === role)?.label ?? "Text";

function errorText(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.replace(/\s+/g, " ").trim().slice(0, 200) || "Unexpected error";
}

/** Alignment code used by placeLeft: l | c | r. TextAlignment: left 1, right 2, center 3, justifyLeft 4. */
function alignOf(node: TextNode): "l" | "c" | "r" {
    const align = node.textAlignment;
    if (align === constants.TextAlignment.left || align === constants.TextAlignment.justifyLeft) return "l";
    if (align === constants.TextAlignment.right) return "r";
    return "c";
}

/** Non-text elements on the artboard that text should not grow into (full-page backgrounds excluded). */
function obstaclesOn(artboard: ArtboardNode): Rect[] {
    return artboard.children
        .toArray()
        .filter(n => !isText(n))
        .map(n => boundsOn(n, artboard))
        .filter(b => !(b.width >= artboard.width * 0.95 && b.height >= artboard.height * 0.95));
}

/** Point text (auto width) placed directly on an artboard: the only text that is moved sideways. */
function movableArtboard(node: TextNode): ArtboardNode | null {
    const parent = node.parent;
    if (!parent || parent.type !== T.artboard) return null;
    if (!node.isStandaloneText() || layoutKind(node) !== "autoWidth") return null;
    return parent as ArtboardNode;
}

/**
 * After the text of point text changes, Adobe Express keeps the box's left edge, so longer text grows to
 * the right (and off the page). Slide it so it keeps the designer's anchor (centred-looking titles stay
 * centred, right-aligned text keeps its right edge) and stays inside the 5% side margins and clear of
 * neighbours on the same line. `box` is the original box in artboard coordinates.
 */
export function placePointText(node: TextNode, box: Rect | undefined): void {
    if (!box) return;
    const artboard = movableArtboard(node);
    if (!artboard) return;
    const b = boundsOn(node, artboard);
    const span = widenSpan(box, { width: artboard.width, height: artboard.height }, obstaclesOn(artboard));
    const left = placeLeft({ l: box.x, w: box.width, aw: artboard.width, al: alignOf(node) }, b.width, span);
    const dx = left - b.x;
    if (Math.abs(dx) < 0.5) return;
    const t = node.translation;
    node.translation = { x: t.x + dx, y: t.y };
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

interface FitState {
    box: Rect;
    orig: Rect;
    base: number[];
    min: number;
    maxLines: number | null;
}

function maxFont(node: TextNode): number {
    return Math.max(1, ...node.fullContent.characterStyleRanges.map(r => r.fontSize));
}

/** Implements the FitMeasurer for a real text node. */
function measurerFor(
    node: TextNode,
    artboard: ArtboardNode,
    state: FitState,
    obstacles: Rect[]
): FitMeasurer & { reanchor(): void } {
    const page = { width: artboard.width, height: artboard.height };
    const topLevel = node.parent?.id === artboard.id;
    const isPoint = () => node.isStandaloneText() && layoutKind(node) === "autoWidth";
    // The widest line point text may use when it can be moved sideways (5% side margins, neighbours).
    const lineSpan = topLevel ? widenSpan(state.orig, page, obstacles) : null;
    const reanchor = () => {
        if (!topLevel) return;
        const bl = node.boundsLocal;
        const b = boundsOn(node, artboard);
        const box = state.box;
        // Keep the designer's anchor relative to the original box (a left-aligned title that looks
        // centred stays centred), inside the current allowed box.
        const x = placeLeft(
            { l: state.orig.x, w: state.orig.width, aw: page.width, al: alignOf(node) },
            b.width,
            { lo: box.x, hi: box.x + box.width }
        );
        // Centre vertically in the original box; when taller, grow downward from its top.
        const grows = b.height > state.orig.height + 0.5;
        const y = grows ? state.orig.y : state.orig.y + state.orig.height / 2;
        const localY = grows ? bl.y : bl.y + bl.height / 2;
        node.setPositionInParent({ x, y }, { x: bl.x, y: localY });
    };
    return {
        reanchor,
        fits() {
            const b = boundsOn(node, artboard);
            const tolerance = Math.max(2, state.box.width * 0.01);
            if (!insideRect(b, state.box, tolerance)) return false;
            if (!insideRect(b, { x: 0, y: 0, ...page }, 1)) return false;
            if (state.maxLines && estimateLines(b.height, maxFont(node)) > state.maxLines) return false;
            return true;
        },
        reflow() {
            if (!node.isStandaloneText() || layoutKind(node) !== "autoWidth") return false;
            const b = boundsOn(node, artboard);
            if (!/\s/.test(node.fullContent.text.trim()) || b.width <= state.box.width) return false;
            // Point text that can move sideways keeps one line when that line fits the widened span
            // (adjustBox gives it that room) instead of wrapping into the original width.
            if (lineSpan && b.width <= lineSpan.hi - lineSpan.lo + 0.5) return false;
            node.layout = { type: constants.TextLayout.autoHeight, width: state.box.width };
            reanchor();
            return true;
        },
        adjustBox() {
            let grown = growBox(state.box, page, obstacles);
            if (lineSpan && isPoint()) {
                // Point text: use the whole line inside the side margins before anything is shrunk.
                const lo = Math.min(lineSpan.lo, state.box.x);
                const hi = Math.max(lineSpan.hi, state.box.x + state.box.width);
                grown = { ...grown, x: lo, width: hi - lo };
            }
            if (grown.width <= state.box.width + 0.5 && grown.height <= state.box.height + 0.5) return false;
            state.box = grown;
            if (node.isStandaloneText() && layoutKind(node) === "autoHeight") {
                node.layout = { type: constants.TextLayout.autoHeight, width: grown.width };
            }
            reanchor();
            return true;
        },
        setScale(scale: number) {
            const model = node.fullContent;
            let start = 0;
            model.characterStyleRanges.forEach((run, i) => {
                const size = state.base[Math.min(i, state.base.length - 1)] ?? run.fontSize;
                model.applyCharacterStyles({ fontSize: Math.max(1, size * scale) }, { start, length: run.length });
                start += run.length;
            });
            reanchor();
        }
    };
}

// ---------------------------------------------------------------- generation ----

// Each step receives the page it works on as an explicit ActivePageNode argument (never read from ctx),
// so the page a node comes from is always the one active inside the visitPages callback.
interface Ctx {
    artboard: ArtboardNode;
    /** master node id -> clone node */
    map: Map<string, Node>;
    /** clone text id -> allowed box (artboard coordinates) */
    boxes: Map<string, Rect>;
    /** clone node id -> its top-level ancestor id */
    topOf: Map<string, string>;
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
            placePointText(node, ctx.boxes.get(node.id));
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

function runAdapt(page: ActivePageNode, ctx: Ctx, step: Extract<ExecStep, { type: "adapt_canvas" }>): StepReport {
    const from = { width: page.width, height: page.height };
    if (from.width === step.width && from.height === step.height) {
        return { type: step.type, status: "ok", detail: "Already this size." };
    }
    const items = page.artboards.toArray().flatMap(ab =>
        ab.children.toArray().map(node => ({ node, ab, bounds: node.boundsInParent, moveOnly: isMoveOnly(node) }))
    );
    const targets = planAdapt(
        items.map(i => ({ id: i.node.id, bounds: i.bounds, moveOnly: i.moveOnly })),
        from,
        { width: step.width, height: step.height },
        step.strategy
    );
    page.width = step.width;
    page.height = step.height;
    const transforms = new Map<string, { oldC: { x: number; y: number }; newC: { x: number; y: number }; k: number }>();
    let failed = 0;
    items.forEach((item, i) => {
        const target = targets[i];
        const { node, bounds } = item;
        try {
            if (target.cover) {
                node.resize({ width: target.cover.width, height: target.cover.height, behavior: constants.ResizeBehavior.cover, avoidScalingVisualDetailsIfPossible: false });
            } else if (Math.abs(target.scale - 1) > 1e-3) {
                node.resize({ width: node.boundsLocal.width * target.scale, behavior: constants.ResizeBehavior.proportional, avoidScalingVisualDetailsIfPossible: false });
            }
            node.setPositionInParent(target.center, node.centerPointLocal);
            if (!target.cover) {
                const { dx, dy } = clampOffset(node.boundsInParent, step.width, step.height);
                if (dx || dy) node.translation = { x: node.translation.x + dx, y: node.translation.y + dy };
            }
            const nb = node.boundsInParent;
            transforms.set(node.id, {
                oldC: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
                newC: { x: nb.x + nb.width / 2, y: nb.y + nb.height / 2 },
                k: target.cover ? Math.min(step.width / from.width, step.height / from.height) : target.scale
            });
        } catch {
            failed++;
        }
    });
    // Allowed text boxes follow their top-level element.
    for (const [id, box] of ctx.boxes) {
        const t = transforms.get(ctx.topOf.get(id) ?? id);
        if (t) ctx.boxes.set(id, transformRect(box, t.oldC, t.newC, t.k));
    }
    const moveOnly = items.filter(i => i.moveOnly).length;
    if (moveOnly) reason(ctx, "unsupported_kept", `${moveOnly} unsupported element${moveOnly === 1 ? " was" : "s were"} moved but not resized.`);
    if (failed) reason(ctx, "adapt_partial", `${failed} element${failed === 1 ? "" : "s"} could not be re-laid out.`);
    return {
        type: step.type,
        status: failed || moveOnly ? "warning" : "ok",
        detail: `Resized to ${step.width} x ${step.height}.`
    };
}

function isPointWidthChanged(node: TextNode, artboard: ArtboardNode, box: Rect): boolean {
    if (node.parent?.id !== artboard.id || !node.isStandaloneText() || layoutKind(node) !== "autoWidth") return false;
    return Math.abs(boundsOn(node, artboard).width - box.width) > 0.5;
}

function runFit(page: ActivePageNode, ctx: Ctx, step: Extract<ExecStep, { type: "fit_text" }>): StepReport {
    const { artboard } = ctx;
    const order = (role: Role) => {
        const i = step.priority.indexOf(role);
        return i === -1 ? 99 : i;
    };
    const texts = walkPage(page)
        .filter(e => isText(e.node))
        .map(e => e.node as TextNode)
        .sort((a, b) => order(ctx.roles.get(a.id) ?? "other") - order(ctx.roles.get(b.id) ?? "other"));
    const obstacles = obstaclesOn(artboard);
    const counts = { fits: 0, reflowed: 0, box_adjusted: 0, shrunk: 0, overflow: 0 };
    const min = Math.min(1, Math.max(0.5, step.minFontPct / 100));
    const seen = new Set<string>();
    for (const node of texts) {
        const model = node.fullContent;
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        const box = ctx.boxes.get(node.id);
        const role = ctx.roles.get(node.id) ?? "other";
        if (!box || layoutKind(node) === "unsupported" || model.hasUnavailableFonts() || !model.text.trim()) continue;
        if (!node.isStandaloneText()) {
            // Linked text frames clip overflow and there is no stable API to detect it: flag for review if text grew.
            if (ctx.localized.has(node.id)) reason(ctx, "linked_frame", `${roleLabel(role)}: linked text frame, check the fit manually.`);
            continue;
        }
        const state: FitState = { box: { ...box }, orig: { ...box }, base: model.characterStyleRanges.map(r => r.fontSize), min, maxLines: step.maxLines };
        let result: ReturnType<typeof runFitLadder>;
        try {
            const measurer = measurerFor(node, artboard, state, obstacles);
            // Text that got shorter "fits" at once, so put point text back on its anchor first.
            if (isPointWidthChanged(node, artboard, box)) measurer.reanchor();
            result = runFitLadder(measurer, min);
        } catch (error) {
            console.error("[FlowForge] fitting a text box failed", error);
            reason(ctx, "fit_failed", `${roleLabel(role)}: the text could not be fitted (${errorText(error)}). Check it on the page.`);
            continue;
        }
        counts[result.outcome]++;
        if (result.outcome === "overflow") {
            const b = boundsOn(node, artboard);
            const fill = Math.max(b.width / Math.max(1, state.box.width), b.height / Math.max(1, state.box.height));
            ctx.overflows.push({
                nodeId: node.id,
                masterNodeId: ctx.masterIdOf.get(node.id) ?? node.id,
                role,
                text: model.text,
                maxChars: estimateMaxChars(model.text.length, fill),
                fontPct: Math.round(result.scale * 100)
            });
            reason(ctx, "text_overflow", `${roleLabel(role)} is still too long for its box at ${Math.round(min * 100)}% size.`);
            try {
                const data = JSON.stringify({ box: state.box, orig: state.orig, base: state.base, min, maxLines: step.maxLines });
                if (data.length < 2500) node.addOnData.setItem(FIT_KEY, data);
            } catch {
                // addOnData quota: the shorter-text re-check then uses the current bounds.
            }
        }
    }
    const parts = [
        counts.reflowed && `${counts.reflowed} reflowed`,
        counts.box_adjusted && `${counts.box_adjusted} box adjusted`,
        counts.shrunk && `${counts.shrunk} shrunk`,
        counts.overflow && `${counts.overflow} still too long`
    ].filter(Boolean);
    return {
        type: step.type,
        status: counts.overflow ? "warning" : "ok",
        detail: parts.length ? `${parts.join(", ")}.` : "All text fits."
    };
}

function build(master: ActivePageNode, req: GenerateRequest): GenerateResult {
    const steps: StepReport[] = [];
    const masterEntries = walkPage(master);
    const masterTexts = readTexts(master, masterEntries);
    let page: ActivePageNode;
    try {
        // master is the page visitPages made active. Per the SDK, the clone returned by cloneInPlace()
        // starts out active too, and it is only used synchronously inside this same callback.
        page = master.cloneInPlace();
    } catch (error) {
        return {
            status: "failed",
            pageId: null,
            pageName: null,
            steps: [],
            reasons: [{ code: "clone_failed", message: `The master page could not be duplicated: ${errorText(error)}` }],
            overflows: []
        };
    }
    // Tag first, so a retry can never create a duplicate of this output.
    page.addOnData.setItem(OUT_KEY, req.idempotencyKey);
    page.addOnData.setItem(RUN_KEY, req.runId);
    if (req.afterPageId) {
        const after = findPage(req.afterPageId);
        if (after && after.id !== page.id) {
            try {
                editor.documentRoot.pages.moveAfter(page, after);
            } catch {
                // Order is cosmetic; the page is still correct.
            }
        }
    }
    const cloneEntries = walkPage(page);
    const artboard = page.artboards.first as ArtboardNode;
    const ctx: Ctx = {
        artboard,
        map: new Map(),
        boxes: new Map(),
        topOf: new Map(),
        roles: new Map(),
        masterIdOf: new Map(),
        localized: new Set(),
        overflows: [],
        reasons: [],
        review: false
    };
    const sameShape =
        cloneEntries.length === masterEntries.length && cloneEntries.every((e, i) => e.node.type === masterEntries[i].node.type);
    if (sameShape) {
        cloneEntries.forEach((entry, i) => {
            ctx.map.set(masterEntries[i].node.id, entry.node);
            ctx.masterIdOf.set(entry.node.id, masterEntries[i].node.id);
        });
    } else {
        reason(ctx, "structure_mismatch", "The copy did not match the master's structure, so text and locked elements could not be matched.");
    }
    for (const entry of cloneEntries) {
        ctx.topOf.set(entry.node.id, entry.top.id);
        if (isText(entry.node)) ctx.boxes.set(entry.node.id, boundsOn(entry.node, entry.artboard));
    }
    for (const t of masterTexts) {
        const clone = ctx.map.get(t.id);
        if (clone) ctx.roles.set(clone.id, t.role);
    }
    let failedSteps = 0;
    for (const step of req.steps) {
        try {
            if (step.type === "localize_copy") steps.push(runLocalize(ctx, step));
            else if (step.type === "apply_brand_theme") steps.push(runTheme(page, ctx, step));
            else if (step.type === "adapt_canvas") steps.push(runAdapt(page, ctx, step));
            else if (step.type === "fit_text") steps.push(runFit(page, ctx, step));
            else if (step.type === "create_outputs") {
                page.name = step.name;
                steps.push({ type: step.type, status: "ok", detail: `Named "${step.name}".` });
            }
        } catch (error) {
            console.error(`[FlowForge] step ${step.type} failed`, error);
            failedSteps++;
            steps.push({ type: step.type, status: "failed", detail: errorText(error) });
            reason(ctx, "step_failed", `A step failed: ${errorText(error)}`, false);
        }
    }
    const status = failedSteps ? "partial" : ctx.review || ctx.reasons.some(r => r.code === "structure_mismatch") ? "needs_review" : "complete";
    return { status, pageId: page.id, pageName: page.name ?? "", steps, reasons: ctx.reasons, overflows: ctx.overflows };
}

export async function generateOutput(req: GenerateRequest): Promise<GenerateResult> {
    const pages = editor.documentRoot.pages;
    const all: readonly PageNode[] = pages.toArray();
    const existing = all.find(p => p.addOnData.getItem(OUT_KEY) === req.idempotencyKey);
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
    if (all.length >= MAX_PAGES) return fail("page_limit", "The document already has 99 pages, the most an Adobe Express document can hold.");
    const master = all.find(p => p.id === req.masterPageId);
    if (!master) return fail("master_missing", "The master page is no longer in this document.");
    let result: GenerateResult | null = null;
    try {
        await pages.visitPages([master], activeMaster => {
            result = build(activeMaster, req);
        });
    } catch (error) {
        if ((error as { name?: string })?.name === constants.ErrorNames.userCancelled) return fail("cancelled", "Cancelled in Adobe Express.");
        console.error("[FlowForge] generateOutput failed", error);
        const failed = fail("generate_failed", `This page could not be created: ${errorText(error)}`);
        // A half-built page tagged with this output: report it, so Retry replaces it instead of keeping it.
        const orphan = pages.toArray().find(p => p.addOnData.getItem(OUT_KEY) === req.idempotencyKey);
        return orphan ? { ...failed, pageId: orphan.id, pageName: orphan.name ?? "" } : failed;
    }
    return result ?? fail("generate_failed", "This page could not be created.");
}

export async function applyText(req: ApplyTextRequest): Promise<ApplyTextResult> {
    const target = findPage(req.pageId);
    if (!target) return { ok: false, fits: false, reason: "The page is no longer in this document." };
    let out: ApplyTextResult = { ok: false, fits: false, reason: "The text box was not found." };
    try {
        await editor.documentRoot.pages.visitPages([target], page => {
            const entry = walkPage(page).find(e => e.node.id === req.nodeId);
            if (!entry || !isText(entry.node)) return;
            const node = entry.node;
            if (node.fullContent.hasUnavailableFonts()) {
                out = { ok: false, fits: false, reason: "This text uses a font that is not available for editing." };
                return;
            }
            replaceKeepingStyles(node, req.text);
            const saved = node.addOnData.getItem(FIT_KEY);
            const artboard = entry.artboard;
            const current = boundsOn(node, artboard);
            const info = saved ? (JSON.parse(saved) as FitState) : null;
            const state: FitState = info ?? { box: current, orig: current, base: node.fullContent.characterStyleRanges.map(r => r.fontSize), min: 1, maxLines: null };
            const measurer = measurerFor(node, artboard, state, obstaclesOn(artboard));
            // Start the shorter text from the original font size (the overflow left it at the minimum),
            // which also puts point text back on its anchor.
            if (info) measurer.setScale(1);
            const result = runFitLadder(measurer, state.min);
            if (result.outcome !== "overflow") node.addOnData.removeItem(FIT_KEY);
            out = { ok: true, fits: result.outcome !== "overflow" };
        });
    } catch (error) {
        console.error("[FlowForge] applying the shorter text failed", error);
        return { ok: false, fits: false, reason: `The shorter text couldn't be applied (${errorText(error)}). Edit it on the page.` };
    }
    return out;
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
