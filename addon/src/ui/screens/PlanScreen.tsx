import { ActionButton } from "@swc-react/action-button";
import { Button } from "@swc-react/button";
import React, { useEffect, useMemo, useState } from "react";
import {
    ACTION_HINTS,
    ACTION_LABELS,
    CANONICAL_ORDER,
    canMove,
    defaultStep,
    expandOutputs,
    findStep,
    insertStep,
    isFixed,
    issuesFor,
    localeName,
    moveStep,
    newStepId,
    roomInDocument,
    slugify,
    type Step
} from "../../models/pipeline";
import { IssueList } from "../components/common";
import { AdaptEditor, CreateEditor, FitEditor, LocalizeEditor, ThemeEditor } from "../components/StepEditors";
import { errorMessage } from "../lib/api";
import { flowforge } from "../lib/flowforge";
import { AiNotice, AppShell, EmptyState, StatusBanner } from "../shared";
import { useFlow } from "../state";

const sampleCache = new Map<string, string>();

/** Pipeline editor: ordered steps with inline parameters, dependency-aware reordering and a preview. */
export function PlanScreen() {
    const flow = useFlow();
    const { plan, master, palettes, glossaries, validating } = flow;
    const [saving, setSaving] = useState(false);
    const [saveName, setSaveName] = useState(flow.saved?.name ?? "");
    const [saveMsg, setSaveMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);
    const [sample, setSample] = useState<{ text: string; locale: string } | null>(null);
    const [sampleError, setSampleError] = useState(false);

    const pipeline = plan?.pipeline;
    const validation = plan?.validation ?? null;
    const outputs = useMemo(() => (validation?.ok ? validation.outputs : pipeline ? expandOutputs(pipeline) : []), [validation, pipeline]);
    const localize = pipeline ? findStep(pipeline, "localize_copy") : undefined;
    const adapt = pipeline ? findStep(pipeline, "adapt_canvas") : undefined;
    const headline = master?.texts.find(t => t.role === "headline" && t.editable) ?? master?.texts.find(t => t.editable);
    const firstLocale = localize?.params.locales[0];

    // Preview: translate the headline only, into the first language (cached).
    useEffect(() => {
        if (!headline || !firstLocale || !localize) {
            setSample(null);
            return;
        }
        const key = [firstLocale, localize.params.tone, localize.params.glossary_id, localize.params.protected_strings.join("|"), headline.text].join("::");
        const cached = sampleCache.get(key);
        if (cached) {
            setSample({ text: cached, locale: firstLocale });
            return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => {
            setSampleError(false);
            flowforge
                .translate(
                    {
                        locale: firstLocale,
                        tone: localize.params.tone,
                        glossary_id: localize.params.glossary_id,
                        protected_strings: localize.params.protected_strings,
                        items: [{ id: headline.id, text: headline.text, role: headline.role }]
                    },
                    { signal: controller.signal }
                )
                .then(res => {
                    const text = res.items[0]?.text ?? "";
                    sampleCache.set(key, text);
                    setSample({ text, locale: firstLocale });
                })
                .catch(() => !controller.signal.aborted && setSampleError(true));
        }, 600);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [headline, firstLocale, localize]);

    if (!plan || !pipeline) {
        return (
            <AppShell title="Review the plan" onBack={flow.back}>
                <EmptyState title="No plan yet" description="Describe your campaign first." action={{ label: "Back to New campaign", onClick: flow.back }} />
            </AppShell>
        );
    }

    const setSteps = (steps: Step[]) => flow.updatePipeline({ ...pipeline, steps });
    const changeStep = (step: Step) => setSteps(pipeline.steps.map(s => (s.id === step.id ? step : s)));
    const missing = CANONICAL_ORDER.filter(type => !pipeline.steps.some(s => s.type === type));
    const globalIssues = validation?.issues.filter(i => !i.step_id || !pipeline.steps.some(s => s.id === i.step_id)) ?? [];
    const errors = validation?.issues.filter(i => i.severity === "error").length ?? 0;
    const room = roomInDocument(master?.pageCount ?? 1);
    const count = validation?.output_count ?? outputs.length;

    const save = async () => {
        const name = saveName.trim();
        if (!name) return;
        setSaveMsg(null);
        try {
            const res = await flowforge.savePipeline(name, pipeline);
            flow.setSaved({ id: res.id, name: res.name, version: res.version });
            setSaveMsg({ kind: "success", text: `Saved as "${res.name}", version ${res.version}.` });
            setSaving(false);
            void flow.reloadLibrary();
        } catch (error) {
            setSaveMsg({ kind: "error", text: errorMessage(error) });
        }
    };

    return (
        <AppShell
            title="Review the plan"
            onBack={flow.back}
            onReconnect={() => flow.updatePipeline(pipeline)}
            footer={
                saving ? (
                    <div className="ff-save">
                        <label className="ff-field__label" htmlFor="ff-save-name">
                            Pipeline name
                        </label>
                        <input
                            id="ff-save-name"
                            className="ff-input"
                            maxLength={60}
                            value={saveName}
                            placeholder="Summer social"
                            onChange={e => setSaveName(e.target.value)}
                            onKeyDown={e => e.key === "Enter" && void save()}
                        />
                        <span className="ff-field__hint">Saving with an existing name creates a new version.</span>
                        <div className="ff-footer-row">
                            <Button variant="secondary" treatment="outline" onClick={() => setSaving(false)}>
                                Cancel
                            </Button>
                            <Button variant="accent" disabled={!saveName.trim()} onClick={save}>
                                Save
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className="ff-footer-row">
                        <Button variant="secondary" treatment="outline" onClick={() => setSaving(true)}>
                            Save pipeline
                        </Button>
                        <Button variant="accent" onClick={() => flow.go("preflight")} disabled={validating && !validation}>
                            Check
                        </Button>
                    </div>
                )
            }
        >
            {flow.saved ? (
                <p className="ff-dim">
                    Saved pipeline: {flow.saved.name} <span className="ff-version">v{flow.saved.version}</span>
                </p>
            ) : null}
            {plan.notes.map(note => (
                <StatusBanner key={note} kind="info" message={note} />
            ))}
            {plan.source === "fallback" ? (
                <StatusBanner kind="info" message="This plan was built with FlowForge's built-in rules. Check each step." />
            ) : null}
            {saveMsg ? <StatusBanner kind={saveMsg.kind} message={saveMsg.text} onDismiss={() => setSaveMsg(null)} /> : null}
            <IssueList issues={globalIssues} />

            <ol className="ff-steps">
                {pipeline.steps.map((step, index) => {
                    const fixed = isFixed(pipeline.steps, index);
                    const issues = issuesFor(validation, step.id);
                    return (
                        <li key={step.id} className={`ff-step${issues.some(i => i.severity === "error") ? " ff-step--error" : ""}`}>
                            <div className="ff-step__head">
                                <span className="ff-step__num">{index + 1}</span>
                                <div className="ff-step__title">
                                    <strong>{ACTION_LABELS[step.type]}</strong>
                                    <span className="ff-dim">{ACTION_HINTS[step.type]}</span>
                                </div>
                            </div>
                            <div className="ff-step__tools">
                                {fixed ? (
                                    <span className="ff-tag" title="Dependencies decide where this step goes">
                                        Fixed position
                                    </span>
                                ) : null}
                                <ActionButton quiet size="s" disabled={!canMove(pipeline.steps, index, -1)} onClick={() => setSteps(moveStep(pipeline.steps, index, -1))}>
                                    Move up
                                </ActionButton>
                                <ActionButton quiet size="s" disabled={!canMove(pipeline.steps, index, 1)} onClick={() => setSteps(moveStep(pipeline.steps, index, 1))}>
                                    Move down
                                </ActionButton>
                                {step.type !== "create_outputs" ? (
                                    <ActionButton quiet size="s" label={`Remove ${ACTION_LABELS[step.type]}`} onClick={() => setSteps(pipeline.steps.filter(s => s.id !== step.id))}>
                                        Remove
                                    </ActionButton>
                                ) : null}
                            </div>
                            {step.type === "localize_copy" ? <LocalizeEditor step={step} onChange={changeStep} glossaries={glossaries} /> : null}
                            {step.type === "apply_brand_theme" ? <ThemeEditor step={step} onChange={changeStep} palettes={palettes} master={master} /> : null}
                            {step.type === "adapt_canvas" ? <AdaptEditor step={step} onChange={changeStep} /> : null}
                            {step.type === "fit_text" ? <FitEditor step={step} onChange={changeStep} /> : null}
                            {step.type === "create_outputs" ? (
                                <CreateEditor
                                    step={step}
                                    onChange={changeStep}
                                    campaign={pipeline.campaign}
                                    onCampaign={value => flow.updatePipeline({ ...pipeline, campaign: slugify(value) || "campaign" })}
                                    names={outputs}
                                />
                            ) : null}
                            <IssueList issues={issues} />
                        </li>
                    );
                })}
            </ol>
            {missing.length ? (
                <div className="ff-addstep">
                    <span className="ff-field__label">Add a step</span>
                    <div className="ff-inline-actions">
                        {missing.map(type => (
                            <ActionButton key={type} size="s" onClick={() => setSteps(insertStep(pipeline.steps, defaultStep(type, newStepId(pipeline.steps))))}>
                                {ACTION_LABELS[type]}
                            </ActionButton>
                        ))}
                    </div>
                </div>
            ) : null}

            <section className="ff-card ff-preview" aria-labelledby="ff-preview-title">
                <h3 id="ff-preview-title" className="ff-section-title">
                    Preview
                </h3>
                <dl className="ff-dl">
                    <dt>Languages</dt>
                    <dd>{localize?.params.locales.length ? localize.params.locales.map(localeName).join(", ") : "Original language"}</dd>
                    <dt>Formats</dt>
                    <dd>
                        {adapt?.params.formats.length
                            ? adapt.params.formats.map(f => `${f.name} (${f.width} x ${f.height})`).join(", ")
                            : `Same size as the master${master ? ` (${Math.round(master.width)} x ${Math.round(master.height)})` : ""}`}
                    </dd>
                    {localize && headline ? (
                        <>
                            <dt>Sample headline</dt>
                            <dd className="ff-sample">
                                {sample ? (
                                    <>
                                        <span className="ff-dim">{localeName(sample.locale)}:</span> {sample.text}
                                    </>
                                ) : sampleError ? (
                                    <span className="ff-dim">Preview unavailable right now.</span>
                                ) : (
                                    <span className="ff-dim">Translating...</span>
                                )}
                            </dd>
                        </>
                    ) : null}
                    <dt>Pages to create</dt>
                    <dd>
                        <strong className="ff-count">{count}</strong>{" "}
                        <span className="ff-dim">
                            ({room} more fit in this document; an Adobe Express document holds up to 99 pages)
                        </span>
                    </dd>
                </dl>
                {validating ? <span className="ff-dim">Checking the plan...</span> : null}
                {!validating && validation && errors ? (
                    <span className="ff-error-text">
                        {errors} problem{errors === 1 ? "" : "s"} to fix before running.
                    </span>
                ) : null}
            </section>
            <AiNotice />
        </AppShell>
    );
}
