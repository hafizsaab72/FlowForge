// Execution runtime (panel side). For each output, in order and one at a time:
//   claim in the ledger (idempotency) -> translate (cached per language) -> sandbox.generateOutput
//   (clone master, localize, theme, adapt, fit, rename in one synchronous block) -> shorter-text
//   suggestions for overflowing text -> report the result to the ledger.
// Cancel takes effect between outputs; pages already created stay. Retrying is safe: the ledger and the
// page's own idempotency tag both prevent duplicates.
import type { DocumentSandboxApi, ExecStep, GenerateResult, MasterContext, Overflow } from "../../models/DocumentSandboxApi";
import { findStep, localeName, type Reason, type Run, type RunOutput } from "../../models/pipeline";
import { ApiError } from "./api";
import { flowforge } from "./flowforge";

export interface Suggestion {
    nodeId: string;
    role: string;
    current: string;
    shorter: string;
    fits: boolean;
    state: "pending" | "applied" | "kept" | "failed";
}

export interface UiOutput extends RunOutput {
    suggestions: Suggestion[];
}

export interface RunCallbacks {
    signal: AbortSignal;
    onProgress: (done: number, total: number, label: string) => void;
    onOutput: (output: UiOutput) => void;
}

export interface RunOutcome {
    outputs: UiOutput[];
    run: Run | null;
    stoppedOffline: boolean;
    cancelled: boolean;
}

/** Short, safe text for an unexpected error, shown in review reasons. */
export function errorDetail(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.replace(/\s+/g, " ").trim().slice(0, 120) || "unknown error";
}

type Translations = Map<string, { text: string; ok: boolean; missing: string[] }>;

export function toUiOutputs(run: Run, previous: UiOutput[] = []): UiOutput[] {
    return run.outputs.map(o => ({ ...o, suggestions: previous.find(p => p.output_key === o.output_key)?.suggestions ?? [] }));
}

/** Outputs a retry should run again. */
export function retryableKeys(outputs: RunOutput[]): string[] {
    return outputs.filter(o => o.status === "failed" || o.status === "partial" || o.status === "pending" || o.status === "running").map(o => o.output_key);
}

function translatable(master: MasterContext) {
    return master.texts.filter(t => t.editable && t.layout !== "unsupported" && t.text.trim().length > 0);
}

export async function executeRun(
    sandbox: DocumentSandboxApi,
    run: Run,
    master: MasterContext,
    keys: string[],
    previous: UiOutput[],
    cb: RunCallbacks
): Promise<RunOutcome> {
    const snapshot = run.snapshot;
    const localize = findStep(snapshot, "localize_copy");
    const outputs = toUiOutputs(run, previous);
    const cache = new Map<string, Promise<Translations>>();
    const texts = translatable(master);
    let stoppedOffline = false;
    let done = 0;

    const translationsFor = (locale: string): Promise<Translations> => {
        let pending = cache.get(locale);
        if (!pending) {
            pending = (async () => {
                const map: Translations = new Map();
                // Translate in chunks of 40 boxes to stay within request limits.
                for (let i = 0; i < texts.length; i += 40) {
                    const chunk = texts.slice(i, i + 40);
                    const res = await flowforge.translate(
                        {
                            locale,
                            tone: localize?.params.tone ?? "neutral",
                            glossary_id: localize?.params.glossary_id ?? null,
                            protected_strings: localize?.params.protected_strings ?? [],
                            items: chunk.map(t => ({ id: t.id, text: t.text, role: t.role }))
                        },
                        { signal: cb.signal }
                    );
                    for (const item of res.items) map.set(item.id, { text: item.text, ok: item.protected_ok, missing: item.missing });
                }
                return map;
            })();
            pending.catch(() => cache.delete(locale));
            cache.set(locale, pending);
        }
        return pending;
    };

    const update = (output: UiOutput) => {
        const i = outputs.findIndex(o => o.output_key === output.output_key);
        if (i >= 0) outputs[i] = output;
        cb.onOutput(output);
    };

    const report = async (
        output: UiOutput,
        status: "complete" | "partial" | "failed" | "needs_review",
        extra: Partial<RunOutput>,
        suggestions: Suggestion[] = []
    ) => {
        const reasons = (extra.reasons ?? output.reasons).slice(0, 50);
        const steps = (extra.steps ?? output.steps).slice(0, 10);
        const res = await flowforge.runs.result(run.run_id, output.output_key, {
            idempotency_key: output.idempotency_key,
            status,
            page_id: extra.page_id ?? output.page_id,
            page_name: extra.page_name ?? output.page_name,
            reasons,
            steps
        });
        update({ ...res.output, suggestions });
    };

    const total = keys.length;
    try {
        for (const key of keys) {
            if (cb.signal.aborted) break;
            const output = outputs.find(o => o.output_key === key);
            if (!output) continue;
            cb.onProgress(done, total, output.name);
            const claim = await flowforge.runs.claim(run.run_id, key);
            if (!claim.proceed) {
                done++;
                continue;
            }
            update({ ...output, status: "running" });
            if (output.page_id && (output.status === "failed" || output.status === "partial")) {
                try {
                    await sandbox.retirePage(output.page_id);
                } catch (error) {
                    // The old page stays; the new one is still created. Not worth stopping the run for.
                    console.error("[FlowForge] retiring the previous page failed", error);
                }
            }
            const steps: ExecStep[] = [];
            const extraReasons: Reason[] = [];
            let translateFailed: string | null = null;
            for (const step of snapshot.steps) {
                if (step.type === "localize_copy" && output.locale) {
                    try {
                        const tr = await translationsFor(output.locale);
                        steps.push({
                            type: "localize_copy",
                            locale: output.locale,
                            translations: texts.filter(t => tr.has(t.id)).map(t => ({ nodeId: t.id, text: tr.get(t.id)?.text ?? t.text })),
                            protectedStrings: step.params.protected_strings
                        });
                        for (const t of texts) {
                            const entry = tr.get(t.id);
                            if (entry && !entry.ok) {
                                extraReasons.push({
                                    code: "protected_missing",
                                    message: `A protected term (${entry.missing.slice(0, 2).join(", ")}) did not survive translation into ${localeName(output.locale)}.`
                                });
                            }
                        }
                    } catch (error) {
                        if (error instanceof ApiError && (error.kind === "network" || error.kind === "aborted")) throw error;
                        translateFailed = error instanceof ApiError ? error.message : "Translation failed.";
                    }
                } else if (step.type === "apply_brand_theme") {
                    steps.push({ type: step.type, tokens: step.params.tokens, lockedNodeIds: step.params.locked_node_ids });
                } else if (step.type === "adapt_canvas" && output.format) {
                    steps.push({ type: step.type, width: output.format.width, height: output.format.height, strategy: step.params.strategy });
                } else if (step.type === "fit_text") {
                    steps.push({ type: step.type, minFontPct: step.params.min_font_pct, maxLines: step.params.max_lines, priority: step.params.priority });
                } else if (step.type === "create_outputs") {
                    steps.push({ type: step.type, name: output.name });
                }
            }
            if (translateFailed) {
                await report(output, "failed", {
                    reasons: [{ code: "translate_failed", message: translateFailed.slice(0, 300) }],
                    steps: [{ type: "localize_copy", status: "failed", detail: "Translation failed." }]
                });
                done++;
                cb.onProgress(done, total, output.name);
                continue;
            }
            const previousPage = outputs
                .slice(0, outputs.findIndex(o => o.output_key === key))
                .reverse()
                .find(o => o.page_id && o.status !== "failed");
            let result: GenerateResult;
            try {
                result = await sandbox.generateOutput({
                    masterPageId: run.master_page_id,
                    runId: run.run_id,
                    outputKey: key,
                    idempotencyKey: output.idempotency_key,
                    afterPageId: previousPage?.page_id ?? null,
                    steps
                });
            } catch (error) {
                // One output failing in the document must not stop the whole run: mark it Failed with the
                // reason and go on. Retry is safe: the page's own tag prevents a duplicate.
                console.error("[FlowForge] generateOutput failed", error);
                await report(output, "failed", {
                    reasons: [{ code: "generate_failed", message: `This page could not be created (${errorDetail(error)}).` }],
                    steps: []
                });
                done++;
                cb.onProgress(done, total, output.name);
                continue;
            }
            let status: "complete" | "partial" | "failed" | "needs_review" = result.status === "duplicate" ? "needs_review" : result.status;
            const reasons = [...result.reasons, ...extraReasons];
            if (result.status === "duplicate") {
                reasons.push({ code: "already_created", message: "This page was created by an earlier attempt. Check it before you use it." });
            }
            if (extraReasons.length && status === "complete") status = "needs_review";
            const suggestions = localize && output.locale ? await suggest(result.overflows, output.locale, master, localize.params, cb.signal) : [];
            await report(output, status, { page_id: result.pageId, page_name: result.pageName, reasons, steps: result.steps }, suggestions);
            done++;
            cb.onProgress(done, total, output.name);
        }
    } catch (error) {
        if (error instanceof ApiError && error.kind === "network") stoppedOffline = true;
        else if (!(error instanceof ApiError && error.kind === "aborted") && !cb.signal.aborted) throw error;
    }

    const cancelled = cb.signal.aborted;
    let finished: Run | null = null;
    if (!stoppedOffline) {
        try {
            finished = await flowforge.runs.finish(run.run_id, cancelled);
        } catch {
            finished = null;
        }
    }
    const merged = finished ? toUiOutputs(finished, outputs) : outputs;
    return { outputs: merged, run: finished, stoppedOffline, cancelled };
}

async function suggest(
    overflows: Overflow[],
    locale: string,
    master: MasterContext,
    params: { protected_strings: string[]; glossary_id: string | null },
    signal: AbortSignal
): Promise<Suggestion[]> {
    const out: Suggestion[] = [];
    for (const o of overflows.slice(0, 5)) {
        if (signal.aborted) break;
        try {
            const res = await flowforge.shorten(
                {
                    locale,
                    text: o.text,
                    source_text: master.texts.find(t => t.id === o.masterNodeId)?.text ?? null,
                    max_chars: Math.max(5, Math.min(2000, o.maxChars)),
                    role: o.role,
                    protected_strings: params.protected_strings,
                    glossary_id: params.glossary_id
                },
                { signal }
            );
            if (res.text && res.text !== o.text && res.protected_ok) {
                out.push({ nodeId: o.nodeId, role: o.role, current: o.text, shorter: res.text, fits: res.fits, state: "pending" });
            }
        } catch {
            // No suggestion: the output stays "needs review".
        }
    }
    return out;
}
