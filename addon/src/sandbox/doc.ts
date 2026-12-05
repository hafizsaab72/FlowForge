// Document reading helpers for the sandbox. Stable APIs only (no allDescendants / allTextContent).
import { constants, editor } from "express-document-sdk";
import type {
    ActivePageNode,
    ArtboardNode,
    ColorFill,
    GroupNode,
    Node,
    PageNode,
    TextNode,
    VisualNode
} from "express-document-sdk";
import type {
    MasterContext,
    MasterElement,
    MasterText,
    TextLayoutKind,
    UnsupportedElement
} from "../models/DocumentSandboxApi";
import { inferRoles, rgbToHex, type Rect } from "../models/logic";

export const T = constants.SceneNodeType;

export interface WalkEntry {
    node: Node;
    /** Top-level ancestor on the artboard (the node itself for top-level nodes). */
    top: Node;
    artboard: ArtboardNode;
    depth: number;
}

function* walkInner(root: VisualNode, top: Node | null, artboard: ArtboardNode, depth: number): Generator<WalkEntry> {
    for (const child of root.allChildren) {
        const node = child as Node;
        const entry = { node, top: top ?? node, artboard, depth };
        yield entry;
        if (node.type === T.mediaContainer || node.type === T.text || node.type === T.gridLayout) continue;
        yield* walkInner(node, entry.top, artboard, depth + 1);
    }
}

/** Every node on every artboard of an active page, in a stable pre-order (used to map master <-> clone). */
export function walkPage(page: ActivePageNode): WalkEntry[] {
    const out: WalkEntry[] = [];
    for (const artboard of page.artboards) out.push(...walkInner(artboard, null, artboard, 0));
    return out;
}

export function isText(node: Node): node is TextNode {
    return node.type === T.text;
}

export function findPage(id: string): PageNode | undefined {
    return editor.documentRoot.pages.toArray().find(p => p.id === id);
}

export function layoutKind(node: TextNode): TextLayoutKind {
    const type = node.layout.type;
    if (type === constants.TextLayout.autoWidth) return "autoWidth";
    if (type === constants.TextLayout.autoHeight) return "autoHeight";
    if (type === constants.TextLayout.area) return "area";
    return "unsupported";
}

export function solidFillHex(node: unknown): string | null {
    const fill = (node as { fill?: ColorFill }).fill;
    return fill && fill.type === constants.FillType.color ? rgbToHex(fill.color) : null;
}

const FILLABLE = new Set<string>([T.rectangle, T.ellipse, T.path, T.complexShape, T.polygon]);

export function isFillable(node: Node): boolean {
    return FILLABLE.has(node.type);
}

export function boundsOn(node: Node, artboard: ArtboardNode): Rect {
    const b = node.boundsInNode(artboard);
    return { x: b.x, y: b.y, width: b.width, height: b.height };
}

const KNOWN = new Set<string>([
    T.line,
    T.rectangle,
    T.ellipse,
    T.path,
    T.group,
    T.polygon,
    T.mediaContainer,
    T.imageRectangle,
    T.unknownMediaRectangle,
    T.complexShape,
    T.solidColorShape,
    T.strokeShape,
    T.gridCell,
    T.gridLayout,
    T.text
]);

/** Elements FlowForge does not transform: carried across unchanged and flagged. */
export function unsupportedReason(entry: WalkEntry): string | null {
    const { node, depth } = entry;
    if (node.type === T.group && (node as GroupNode).maskShape) return "Masked group: copied unchanged, not resized.";
    if (node.type === T.gridLayout) return "Grid layout: copied unchanged, not resized.";
    if (node.type === T.group && depth >= 2) return "Complex nested group: may need a manual fix in new formats.";
    if (isText(node) && layoutKind(node) === "unsupported")
        return "Text on a path or circular text: not translated or fitted.";
    if (!KNOWN.has(node.type)) return "Unsupported element: copied unchanged.";
    return null;
}

/** True for top-level nodes that are carried across but never resized (masked groups, grids, unknown nodes). */
export function isMoveOnly(node: Node): boolean {
    return (node.type === T.group && !!(node as GroupNode).maskShape) || node.type === T.gridLayout || !KNOWN.has(node.type);
}

function label(node: Node): string {
    if (isText(node)) {
        const text = node.fullContent.text.replace(/\s+/g, " ").trim();
        return text.length > 28 ? `${text.slice(0, 27)}…` : text || "Empty text";
    }
    const b = node.boundsLocal;
    const size = `${Math.round(b.width)} x ${Math.round(b.height)}`;
    switch (node.type) {
        case T.mediaContainer:
            return `Image ${size}`;
        case T.group:
            return `Group ${size}`;
        case T.rectangle:
            return `Rectangle ${size}`;
        case T.ellipse:
            return `Ellipse ${size}`;
        default:
            return `Shape ${size}`;
    }
}

function kind(node: Node): MasterElement["kind"] {
    if (isText(node)) return "text";
    if (node.type === T.mediaContainer) return "image";
    if (node.type === T.group) return "group";
    if (KNOWN.has(node.type)) return "shape";
    return "other";
}

/** Text boxes of a page, one per text model (threaded frames share a model), with roles inferred. */
export function readTexts(page: ActivePageNode, entries = walkPage(page)): MasterText[] {
    const seenModels = new Set<string>();
    const raw: (MasterText & { onShape: boolean })[] = [];
    const shapes = entries
        .filter(e => !isText(e.node) && (isFillable(e.node) || e.node.type === T.solidColorShape))
        .map(e => boundsOn(e.node, e.artboard))
        .filter(b => !(b.width >= page.width * 0.95 && b.height >= page.height * 0.95));
    for (const entry of entries) {
        if (!isText(entry.node)) continue;
        const node = entry.node;
        const model = node.fullContent;
        if (seenModels.has(model.id)) continue;
        seenModels.add(model.id);
        const ranges = model.characterStyleRanges;
        const bounds = boundsOn(node, entry.artboard);
        const cx = bounds.x + bounds.width / 2;
        const cy = bounds.y + bounds.height / 2;
        raw.push({
            id: node.id,
            role: "other",
            text: model.text,
            chars: model.text.length,
            fontSize: Math.max(0, ...ranges.map(r => r.fontSize)),
            bounds,
            layout: layoutKind(node),
            fonts: [...new Set(ranges.map(r => r.font.postscriptName))],
            editable: !model.hasUnavailableFonts(),
            onShape: shapes.some(s => cx >= s.x && cx <= s.x + s.width && cy >= s.y && cy <= s.y + s.height)
        });
    }
    const roles = inferRoles(raw, { width: page.width, height: page.height });
    return raw.map(({ onShape: _onShape, ...t }) => ({ ...t, role: roles[t.id] ?? "other" }));
}

export function readPage(page: ActivePageNode): MasterContext {
    const entries = walkPage(page);
    const colors = new Map<string, number>();
    const add = (hex: string | null) => hex && colors.set(hex, (colors.get(hex) ?? 0) + 1);
    for (const artboard of page.artboards) add(solidFillHex(artboard));
    const elements: MasterElement[] = [];
    const unsupported: UnsupportedElement[] = [];
    let imageCount = 0;
    for (const entry of entries) {
        const { node } = entry;
        if (isFillable(node)) add(solidFillHex(node));
        if (node.type === T.solidColorShape) {
            const c = (node as unknown as { color?: { red: number; green: number; blue: number } }).color;
            if (c) add(rgbToHex(c));
        }
        if (isText(node)) for (const r of node.fullContent.characterStyleRanges) add(rgbToHex(r.color));
        if (node.type === T.mediaContainer) imageCount++;
        if (entry.depth === 0 || isText(node)) {
            elements.push({ id: node.id, kind: kind(node), label: label(node), locked: node.locked });
        }
        const reason = unsupportedReason(entry);
        if (reason) unsupported.push({ id: node.id, kind: kind(node), reason });
    }
    return {
        pageId: page.id,
        pageName: page.name ?? "",
        width: page.width,
        height: page.height,
        pageCount: editor.documentRoot.pages.length,
        isOutput: !!page.addOnData.getItem("ff:out"),
        texts: readTexts(page, entries),
        elements,
        imageCount,
        colors: [...colors.entries()].map(([hex, uses]) => ({ hex, uses })).sort((a, b) => b.uses - a.uses),
        unsupported
    };
}
