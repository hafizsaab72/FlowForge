// FlowForge pipeline model, shared by the panel and the document sandbox.
// Wire objects use snake_case to match the backend JSON exactly.
// Pure functions only (no DOM, no SDK): unit-tested in test/pipeline.test.ts.

export type ActionType = "localize_copy" | "apply_brand_theme" | "adapt_canvas" | "fit_text" | "create_outputs";
export type Role = "headline" | "body" | "cta" | "legal" | "other";
export type Tone = "neutral" | "formal" | "friendly" | "playful";
export type Strategy = "scale_fit" | "cover_background";

export interface ColorToken {
    from: string;
    to: string;
}

export interface FormatSpec {
    id: string | null;
    name: string;
    width: number;
    height: number;
}

export interface LocalizeParams {
    locales: string[];
    tone: Tone;
    glossary_id: string | null;
    protected_strings: string[];
}
export interface ThemeParams {
    palette_id: string | null;
    tokens: ColorToken[];
    locked_node_ids: string[];
}
export interface AdaptParams {
    formats: FormatSpec[];
    strategy: Strategy;
}
export interface FitParams {
    min_font_pct: number;
    max_lines: number | null;
    priority: Role[];
}
export interface CreateParams {
    naming: string;
}

export type Step =
    | { id: string; type: "localize_copy"; params: LocalizeParams }
    | { id: string; type: "apply_brand_theme"; params: ThemeParams }
    | { id: string; type: "adapt_canvas"; params: AdaptParams }
    | { id: string; type: "fit_text"; params: FitParams }
    | { id: string; type: "create_outputs"; params: CreateParams };

export interface Pipeline {
    campaign: string;
    steps: Step[];
}

export interface Issue {
    severity: "error" | "warning";
    code: string;
    message: string;
    step_id: string | null;
    field: string | null;
    value?: unknown;
}

export interface OutputSpec {
    key: string;
    locale: string | null;
    format: FormatSpec | null;
    name: string;
}

export interface ValidationResult {
    ok: boolean;
    pipeline: Pipeline;
    issues: Issue[];
    outputs: OutputSpec[];
    output_count: number;
    max_outputs: number;
}

export interface PlanResponse {
    pipeline: Pipeline;
    validation: ValidationResult;
    source: "model" | "fallback";
    notes: string[];
}

export interface Palette {
    id: string;
    name: string;
    tokens: ColorToken[];
    updated_at?: string;
}

export interface GlossaryTerm {
    source: string;
    translations: Record<string, string>;
}

export interface Glossary {
    id: string;
    name: string;
    terms: GlossaryTerm[];
    do_not_translate: string[];
    updated_at?: string;
}

export interface SavedPipelineSummary {
    id: string;
    name: string;
    version: number;
    updated_at: string;
    summary: { locales: string[]; formats: string[]; palette: string | null; output_count: number; steps: string[] };
}

export interface SavedPipeline {
    id: string;
    name: string;
    version: number;
    pipeline: Pipeline;
    versions: { version: number; created_at: string }[];
    updated_at: string;
}

export type OutputStatus = "pending" | "running" | "complete" | "partial" | "failed" | "needs_review";
export type RunStatus = "running" | "complete" | "partial" | "failed" | "needs_review";

export interface Reason {
    code: string;
    message: string;
}

export interface StepReport {
    type: string;
    status: "ok" | "warning" | "failed" | "skipped";
    detail: string;
}

export interface RunOutput {
    output_key: string;
    idempotency_key: string;
    name: string;
    locale: string | null;
    format: FormatSpec | null;
    status: OutputStatus;
    page_id: string | null;
    page_name: string | null;
    attempts: number;
    reasons: Reason[];
    steps: StepReport[];
    updated_at: string;
}

export interface RunCounts {
    pending: number;
    running: number;
    complete: number;
    partial: number;
    failed: number;
    needs_review: number;
}

export interface Run {
    run_id: string;
    status: RunStatus;
    created_at: string;
    finished_at: string | null;
    cancelled: boolean;
    snapshot: Pipeline;
    snapshot_sha256: string;
    pipeline_id: string | null;
    pipeline_version: number | null;
    master_page_id: string;
    outputs: RunOutput[];
    counts: RunCounts;
}

export type RunListItem = Omit<Run, "snapshot" | "outputs"> & { output_count: number };

// ---------------------------------------------------------------- catalog ----

export const MAX_PAGES = 99;

export const LOCALES: { code: string; name: string }[] = [
    { code: "es", name: "Spanish" },
    { code: "fr", name: "French" },
    { code: "de", name: "German" },
    { code: "it", name: "Italian" },
    { code: "pt", name: "Portuguese" },
    { code: "nl", name: "Dutch" }
];

export const FORMAT_PRESETS: FormatSpec[] = [
    { id: "instagram_square", name: "Instagram post", width: 1080, height: 1080 },
    { id: "instagram_portrait", name: "Instagram portrait", width: 1080, height: 1350 },
    { id: "instagram_story", name: "Instagram Story", width: 1080, height: 1920 },
    { id: "linkedin_post", name: "LinkedIn post", width: 1200, height: 627 },
    { id: "facebook_post", name: "Facebook post", width: 1200, height: 630 },
    { id: "x_post", name: "X post", width: 1600, height: 900 },
    { id: "youtube_thumbnail", name: "YouTube thumbnail", width: 1280, height: 720 },
    { id: "pinterest_pin", name: "Pinterest pin", width: 1000, height: 1500 }
];

export const TONES: { id: Tone; label: string }[] = [
    { id: "neutral", label: "Neutral" },
    { id: "formal", label: "Formal" },
    { id: "friendly", label: "Friendly" },
    { id: "playful", label: "Playful" }
];

export const ROLES: { id: Role; label: string }[] = [
    { id: "headline", label: "Headline" },
    { id: "cta", label: "Call to action" },
    { id: "body", label: "Body" },
    { id: "legal", label: "Legal" },
    { id: "other", label: "Other text" }
];

export const DEFAULT_PRIORITY: Role[] = ["headline", "cta", "body", "legal", "other"];

export const ACTION_LABELS: Record<ActionType, string> = {
    localize_copy: "Localize copy",
    apply_brand_theme: "Apply brand palette",
    adapt_canvas: "Adapt format",
    fit_text: "Fit text",
    create_outputs: "Create outputs"
};

export const ACTION_HINTS: Record<ActionType, string> = {
    localize_copy: "Translates the text boxes into each language.",
    apply_brand_theme: "Swaps colours using a palette you defined.",
    adapt_canvas: "Creates each page at a new size and re-lays out the content.",
    fit_text: "Keeps text inside its box: reflow, adjust box, shrink, then suggest shorter text.",
    create_outputs: "Names and adds the new pages after the master."
};

export const CANONICAL_ORDER: ActionType[] = [
    "localize_copy",
    "apply_brand_theme",
    "adapt_canvas",
    "fit_text",
    "create_outputs"
];

/** Hard dependencies: the key must come after every listed type that is present. Mirrors backend policy. */
export const DEPENDENCIES: Record<ActionType, ActionType[]> = {
    localize_copy: [],
    apply_brand_theme: [],
    adapt_canvas: [],
    fit_text: ["localize_copy", "adapt_canvas"],
    create_outputs: ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text"]
};

export function localeName(code: string | null | undefined): string {
    if (!code) return "Original language";
    return LOCALES.find(l => l.code === code)?.name ?? code.toUpperCase();
}

// ---------------------------------------------------------------- ordering ----

/** True when `steps` respects every hard dependency (types that are absent are ignored). */
export function orderIsValid(types: ActionType[]): boolean {
    return types.every((type, index) =>
        DEPENDENCIES[type].every(dep => {
            const depIndex = types.indexOf(dep);
            return depIndex === -1 || depIndex < index;
        })
    );
}

/** Whether moving step `index` by `delta` (-1 up, +1 down) keeps the dependency order valid. */
export function canMove(steps: Pick<Step, "type">[], index: number, delta: -1 | 1): boolean {
    const target = index + delta;
    if (index < 0 || index >= steps.length || target < 0 || target >= steps.length) return false;
    const types = steps.map(s => s.type);
    [types[index], types[target]] = [types[target], types[index]];
    return orderIsValid(types);
}

export function moveStep<T extends Pick<Step, "type">>(steps: T[], index: number, delta: -1 | 1): T[] {
    if (!canMove(steps, index, delta)) return steps;
    const next = steps.slice();
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    return next;
}

/** A step is "fixed" when it can move in neither direction (shown as "Fixed position"). */
export function isFixed(steps: Pick<Step, "type">[], index: number): boolean {
    return !canMove(steps, index, -1) && !canMove(steps, index, 1);
}

/** Inserts a new step at the first position that keeps the order valid (canonical position preferred). */
export function insertStep(steps: Step[], step: Step): Step[] {
    if (steps.some(s => s.type === step.type)) return steps;
    const rank = CANONICAL_ORDER.indexOf(step.type);
    let at = steps.findIndex(s => CANONICAL_ORDER.indexOf(s.type) > rank);
    if (at === -1) at = steps.length;
    const next = steps.slice();
    next.splice(at, 0, step);
    return next;
}

export function newStepId(steps: Pick<Step, "id">[]): string {
    let n = steps.length + 1;
    while (steps.some(s => s.id === `s${n}`)) n++;
    return `s${n}`;
}

export function defaultStep(type: ActionType, id: string): Step {
    switch (type) {
        case "localize_copy":
            return { id, type, params: { locales: ["es"], tone: "neutral", glossary_id: null, protected_strings: [] } };
        case "apply_brand_theme":
            return { id, type, params: { palette_id: null, tokens: [], locked_node_ids: [] } };
        case "adapt_canvas":
            return { id, type, params: { formats: [FORMAT_PRESETS[2]], strategy: "cover_background" } };
        case "fit_text":
            return { id, type, params: { min_font_pct: 70, max_lines: null, priority: [...DEFAULT_PRIORITY] } };
        case "create_outputs":
            return { id, type, params: { naming: "{campaign}-{locale}-{format}" } };
    }
}

export function findStep<T extends ActionType>(pipeline: Pipeline, type: T): Extract<Step, { type: T }> | undefined {
    return pipeline.steps.find(s => s.type === type) as Extract<Step, { type: T }> | undefined;
}

// ---------------------------------------------------------------- outputs ----

export function slugify(value: string): string {
    return value
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

export function formatId(format: FormatSpec): string {
    return format.id && format.id !== "custom" ? format.id : slugify(format.name) || `custom-${format.width}x${format.height}`;
}

/** Renders a naming pattern. Mirrors backend policy.render_name (used for previews only). */
export function renderName(
    pattern: string,
    vars: { campaign: string; locale: string | null; format: FormatSpec | null; index: number }
): string {
    const values: Record<string, string> = {
        campaign: vars.campaign,
        locale: vars.locale ?? "",
        format: vars.format ? slugify(vars.format.name) : "",
        index: String(vars.index),
        width: vars.format ? String(vars.format.width) : "",
        height: vars.format ? String(vars.format.height) : ""
    };
    const raw = pattern.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? values[key] : match));
    return raw
        .replace(/-{2,}/g, "-")
        .replace(/_{2,}/g, "_")
        .replace(/ {2,}/g, " ")
        .replace(/^[-_ ]+|[-_ ]+$/g, "")
        .slice(0, 80);
}

/** Cartesian expansion (locales outer, formats inner). Mirrors backend outputs for the preview. */
export function expandOutputs(pipeline: Pipeline): OutputSpec[] {
    const locales = findStep(pipeline, "localize_copy")?.params.locales ?? [];
    const formats = findStep(pipeline, "adapt_canvas")?.params.formats ?? [];
    const naming = findStep(pipeline, "create_outputs")?.params.naming ?? "{campaign}-{locale}-{format}";
    const out: OutputSpec[] = [];
    for (const locale of locales.length ? locales : [null]) {
        for (const format of formats.length ? formats : [null]) {
            out.push({
                key: `${locale ?? "orig"}__${format ? formatId(format) : "master"}`,
                locale,
                format,
                name: renderName(naming, { campaign: pipeline.campaign, locale, format, index: out.length + 1 })
            });
        }
    }
    return out;
}

export function outputCount(pipeline: Pipeline): number {
    const locales = findStep(pipeline, "localize_copy")?.params.locales.length ?? 0;
    const formats = findStep(pipeline, "adapt_canvas")?.params.formats.length ?? 0;
    return Math.max(1, locales) * Math.max(1, formats);
}

export function roomInDocument(pageCount: number): number {
    return Math.max(0, MAX_PAGES - pageCount);
}

export function issuesFor(validation: ValidationResult | null, stepId: string): Issue[] {
    return validation?.issues.filter(issue => issue.step_id === stepId) ?? [];
}

/** Run status from its outputs (mirrors the backend ledger): used to refresh the badge after approvals. */
export function aggregateStatus(statuses: OutputStatus[]): RunStatus {
    if (!statuses.length) return "complete";
    if (statuses.every(s => s === "complete")) return "complete";
    if (statuses.every(s => s === "failed")) return "failed";
    if (statuses.some(s => s === "failed" || s === "partial" || s === "pending" || s === "running")) return "partial";
    return "needs_review";
}
