// Shared contract between the panel (src/ui) and the document sandbox (src/sandbox/code.ts).
// Keep this file free of runtime imports from either side: types and plain constants only.
// Every method is async from the panel's point of view, because calls cross a runtime boundary.
// Arguments and return values must be structured-cloneable (plain objects, arrays, strings, numbers).
import type { Rect } from "./logic";
import type { Reason, Role, StepReport, Strategy } from "./pipeline";

export type TextLayoutKind = "autoWidth" | "autoHeight" | "area" | "unsupported";

export interface MasterText {
    /** Node id on the master page. */
    id: string;
    role: Role;
    text: string;
    chars: number;
    /** Largest font size in the text, in points. */
    fontSize: number;
    bounds: Rect;
    layout: TextLayoutKind;
    /** PostScript names of the fonts used. */
    fonts: string[];
    /** False when the text uses a font the user cannot edit with (the text cannot be changed). */
    editable: boolean;
}

export interface MasterElement {
    id: string;
    kind: "text" | "shape" | "image" | "group" | "other";
    label: string;
    locked: boolean;
}

export interface UnsupportedElement {
    id: string;
    kind: string;
    reason: string;
}

export interface MasterContext {
    pageId: string;
    pageName: string;
    width: number;
    height: number;
    pageCount: number;
    /** True when this page was itself created by FlowForge (it carries an output tag). */
    isOutput: boolean;
    texts: MasterText[];
    elements: MasterElement[];
    imageCount: number;
    colors: { hex: string; uses: number }[];
    unsupported: UnsupportedElement[];
}

export interface PageInfo {
    id: string;
    name: string;
    width: number;
    height: number;
    /** Idempotency key of the FlowForge output this page holds, if any. */
    outputKey: string | null;
}

export type ExecStep =
    | {
          type: "localize_copy";
          locale: string;
          /** Translations keyed by MASTER text node id. */
          translations: { nodeId: string; text: string }[];
          protectedStrings: string[];
      }
    | { type: "apply_brand_theme"; tokens: { from: string; to: string }[]; lockedNodeIds: string[] }
    | { type: "adapt_canvas"; width: number; height: number; strategy: Strategy }
    | { type: "fit_text"; minFontPct: number; maxLines: number | null; priority: Role[] }
    | { type: "create_outputs"; name: string };

export interface GenerateRequest {
    masterPageId: string;
    runId: string;
    outputKey: string;
    idempotencyKey: string;
    /** Keeps outputs in creation order: the new page is moved after this page. */
    afterPageId: string | null;
    steps: ExecStep[];
}

export interface Overflow {
    /** Node id on the generated page. */
    nodeId: string;
    masterNodeId: string;
    role: Role;
    text: string;
    /** Estimated characters that would fit at the minimum size. */
    maxChars: number;
    fontPct: number;
}

export interface GenerateResult {
    /** "duplicate" = a page with this idempotency key already exists, nothing was created. */
    status: "complete" | "partial" | "failed" | "needs_review" | "duplicate";
    pageId: string | null;
    pageName: string | null;
    steps: StepReport[];
    reasons: Reason[];
    overflows: Overflow[];
}

export interface ApplyTextRequest {
    pageId: string;
    nodeId: string;
    text: string;
}

export interface ApplyTextResult {
    ok: boolean;
    /** False when the text is on the page but had to be smaller than the chosen minimum. */
    fits: boolean;
    /** Final size as a percentage of the design's size. */
    fontPct?: number;
    reason?: string;
}

export interface DocumentSandboxApi {
    /** Reads the master page (current page when pageId is omitted): size, text with inferred roles, colours. */
    readMaster(pageId?: string): Promise<MasterContext>;
    /** fonts.fromPostscriptName + availableForEditing for each name. */
    checkFonts(postscriptNames: string[]): Promise<{ postscriptName: string; available: boolean }[]>;
    listPages(): Promise<PageInfo[]>;
    /** Clones the master, then runs the steps on the clone in a second page visit. The master is never modified. */
    generateOutput(request: GenerateRequest): Promise<GenerateResult>;
    /** Applies approved shorter text to a text node on a generated page and re-checks the fit. */
    applyText(request: ApplyTextRequest): Promise<ApplyTextResult>;
    /** Removes a generated page before a retry (or retires it if it cannot be removed). */
    retirePage(pageId: string): Promise<{ ok: boolean; removed: boolean }>;
    /** Shows a page in the editor. */
    goToPage(pageId: string): Promise<{ ok: boolean }>;
}
