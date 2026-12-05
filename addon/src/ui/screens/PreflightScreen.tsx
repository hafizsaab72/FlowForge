import { Button } from "@swc-react/button";
import React, { useCallback, useEffect, useState } from "react";
import type { MasterContext } from "../../models/DocumentSandboxApi";
import { normalizeHex } from "../../models/logic";
import { findStep, localeName, roomInDocument, type ValidationResult } from "../../models/pipeline";
import { CheckRow } from "../components/common";
import { errorMessage } from "../lib/api";
import { flowforge } from "../lib/flowforge";
import { toUiOutputs } from "../lib/runner";
import { useAddOn } from "../lib/sdk";
import { AppShell, StatusBanner } from "../shared";
import { useFlow } from "../state";

interface Check {
    id: string;
    state: "pass" | "warn" | "fail";
    title: string;
    detail: string;
}

/** Set by Preflight when it creates a run, so the run screen starts it once. */
export const runStart = { runId: null as string | null };

export function buildChecks(
    master: MasterContext,
    validation: ValidationResult,
    fonts: { postscriptName: string; available: boolean }[],
    glossary: { name: string; terms: { source: string; translations: Record<string, string> }[]; do_not_translate: string[] } | null
): Check[] {
    const pipeline = validation.pipeline;
    const errors = validation.issues.filter(i => i.severity === "error");
    const capError = errors.find(i => i.code === "page_cap");
    const otherErrors = errors.filter(i => i.code !== "page_cap");
    const localize = findStep(pipeline, "localize_copy");
    const theme = findStep(pipeline, "apply_brand_theme");
    const checks: Check[] = [];

    checks.push(
        otherErrors.length
            ? { id: "params", state: "fail", title: "Required settings", detail: otherErrors.slice(0, 3).map(e => e.message).join(" ") }
            : { id: "params", state: "pass", title: "Plan is valid", detail: `${pipeline.steps.length} steps in a valid order, every required setting filled in.` }
    );

    const room = roomInDocument(master.pageCount);
    checks.push(
        capError
            ? { id: "cap", state: "fail", title: "Page limit", detail: capError.message }
            : {
                  id: "cap",
                  state: "pass",
                  title: "Page limit",
                  detail: `${validation.output_count} new page${validation.output_count === 1 ? "" : "s"}; ${room} fit in this document (an Adobe Express document holds up to 99 pages).`
              }
    );

    checks.push(
        master.unsupported.length
            ? {
                  id: "nodes",
                  state: "warn",
                  title: "Supported elements",
                  detail: `${master.unsupported.length} element${master.unsupported.length === 1 ? "" : "s"} will be copied unchanged and flagged: ${[...new Set(master.unsupported.map(u => u.reason))].slice(0, 2).join(" ")}`
              }
            : { id: "nodes", state: "pass", title: "Supported elements", detail: "Every element on the master can be adapted." }
    );

    const textCount = master.texts.length;
    if (localize && !textCount) {
        checks.push({ id: "text", state: "fail", title: "Text to translate", detail: "The master page has no text boxes to translate. Remove Localize copy or add text." });
    }

    const blocked = master.texts.filter(t => !t.editable);
    const missingFonts = fonts.filter(f => !f.available).map(f => f.postscriptName);
    if (blocked.length || missingFonts.length) {
        const all = localize && textCount > 0 && blocked.length === textCount;
        checks.push({
            id: "fonts",
            state: all ? "fail" : "warn",
            title: "Fonts available for editing",
            detail: `${blocked.length || missingFonts.length} text box${(blocked.length || missingFonts.length) === 1 ? "" : "es"} use a font you can't edit with (${missingFonts.slice(0, 2).join(", ") || "unavailable font"}). ${all ? "Nothing can be translated." : "Those boxes keep their text and are flagged for review."}`
        });
    } else {
        checks.push({ id: "fonts", state: "pass", title: "Fonts available for editing", detail: textCount ? "All fonts on the master can be edited." : "No text on the master." });
    }

    if (localize) {
        const pageText = master.texts.map(t => t.text).join("\n").toLowerCase();
        const notFound = localize.params.protected_strings.filter(s => !pageText.includes(s.toLowerCase()));
        const parts: string[] = [];
        let state = "pass" as Check["state"];
        const protectedCount = localize.params.protected_strings.length + (glossary?.do_not_translate.length ?? 0);
        parts.push(protectedCount ? `${protectedCount} protected term${protectedCount === 1 ? "" : "s"}` : "No protected terms");
        if (notFound.length) {
            state = "warn";
            parts.push(`not found on the page: ${notFound.slice(0, 3).join(", ")}`);
        }
        if (localize.params.glossary_id) {
            if (!glossary) {
                state = "fail";
                parts.push("the selected glossary no longer exists");
            } else {
                const gaps = glossary.terms.flatMap(term =>
                    localize.params.locales.filter(l => !term.translations[l]).map(l => `${term.source} (${localeName(l)})`)
                );
                parts.push(`glossary "${glossary.name}" with ${glossary.terms.length} term${glossary.terms.length === 1 ? "" : "s"}`);
                if (gaps.length) {
                    state = state === "fail" ? state : "warn";
                    parts.push(`no fixed translation for ${gaps.slice(0, 3).join(", ")}${gaps.length > 3 ? "..." : ""}; AI will translate those`);
                }
            }
        }
        checks.push({ id: "glossary", state, title: "Protected terms and glossary", detail: `${parts.join("; ")}.` });
    }

    if (theme) {
        const used = new Set(master.colors.map(c => c.hex));
        const froms = theme.params.tokens.map(t => normalizeHex(t.from)).filter(Boolean);
        const found = froms.filter(h => used.has(h as string)).length;
        checks.push(
            found
                ? { id: "palette", state: "pass", title: "Palette colours", detail: `${found} of ${froms.length} palette colours appear on the master.` }
                : {
                      id: "palette",
                      state: "warn",
                      title: "Palette colours",
                      detail: "None of the palette's colours appear on the master, so colours will not change. Check the palette's \"Color in master\" values."
                  }
        );
    }
    return checks;
}

/** Preflight: validates the plan against the current document before anything is created. */
export function PreflightScreen() {
    const flow = useFlow();
    const { sandbox } = useAddOn();
    const [checks, setChecks] = useState<Check[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [starting, setStarting] = useState(false);
    const [validation, setValidation] = useState<ValidationResult | null>(null);

    const runChecks = useCallback(async () => {
        if (!flow.plan || !flow.master) return;
        setChecks(null);
        setError(null);
        try {
            const master = await sandbox.readMaster(flow.master.pageId);
            flow.setMaster(master);
            const result = await flowforge.validate(flow.plan.pipeline, master.pageCount);
            setValidation(result);
            const fonts = await sandbox.checkFonts(master.texts.flatMap(t => t.fonts));
            const glossaryId = findStep(result.pipeline, "localize_copy")?.params.glossary_id;
            const glossary = glossaryId ? flow.glossaries.find(g => g.id === glossaryId) ?? null : null;
            setChecks(buildChecks(master, result, fonts, glossary));
        } catch (e) {
            setError(e instanceof Error && !("kind" in e) ? "Couldn't read the master page. Open the document and try again." : errorMessage(e));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sandbox, flow.plan?.pipeline, flow.master?.pageId, flow.glossaries]);

    useEffect(() => {
        void runChecks();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const failing = checks?.some(c => c.state === "fail") ?? true;

    const start = async () => {
        if (!flow.plan || !flow.master || !validation) return;
        setStarting(true);
        setError(null);
        try {
            const run = await flowforge.runs.create({
                pipeline: flow.plan.pipeline,
                pipeline_id: flow.saved?.id ?? null,
                pipeline_version: flow.saved?.version ?? null,
                master_page_id: flow.master.pageId,
                document_id: null,
                context: { page_count: flow.master.pageCount }
            });
            runStart.runId = run.run_id;
            flow.setRun(run, toUiOutputs(run));
            flow.go("run");
        } catch (e) {
            setError(errorMessage(e));
        } finally {
            setStarting(false);
        }
    };

    return (
        <AppShell
            title="Preflight"
            onBack={flow.back}
            onReconnect={runChecks}
            footer={
                <div className="ff-footer-row">
                    <Button variant="secondary" treatment="outline" onClick={flow.back}>
                        Edit plan
                    </Button>
                    <Button variant="accent" disabled={failing || starting || !checks} onClick={start}>
                        Run
                    </Button>
                </div>
            }
        >
            <p className="muted">FlowForge checks the plan against this document before it creates anything.</p>
            {error ? <StatusBanner kind="error" message={error} onRetry={runChecks} /> : null}
            {!checks && !error ? (
                <ul className="ff-checks">
                    <CheckRow state="pending" title="Checking the plan and the master page..." />
                </ul>
            ) : null}
            {checks ? (
                <>
                    <ul className="ff-checks">
                        {checks.map(c => (
                            <CheckRow key={c.id} state={c.state} title={c.title} detail={c.detail} />
                        ))}
                    </ul>
                    {validation ? (
                        <div className="ff-card">
                            <div className="ff-card__eyebrow">
                                {validation.output_count} page{validation.output_count === 1 ? "" : "s"} will be created
                            </div>
                            <ul className="ff-names">
                                {validation.outputs.slice(0, 6).map(o => (
                                    <li key={o.key} className="ff-ellipsis">
                                        {o.name} <span className="ff-dim">{o.format ? `${o.format.width} x ${o.format.height}` : "same size"}</span>
                                    </li>
                                ))}
                                {validation.outputs.length > 6 ? <li className="ff-dim">and {validation.outputs.length - 6} more</li> : null}
                            </ul>
                        </div>
                    ) : null}
                    {failing ? <StatusBanner kind="error" message="Fix the problems marked above, then check again." /> : null}
                    {!failing ? <p className="ff-dim">The master page stays unchanged. New pages are added after it.</p> : null}
                </>
            ) : null}
        </AppShell>
    );
}
