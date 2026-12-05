import { ActionButton } from "@swc-react/action-button";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import React, { useCallback, useEffect, useState } from "react";
import { FORMAT_PRESETS, LOCALES, TONES, localeName, type Tone } from "../../models/pipeline";
import { BrandMark } from "../components/common";
import { SAMPLE_PROMPT } from "../config";
import { errorMessage } from "../lib/api";
import { flowforge } from "../lib/flowforge";
import { useAddOn } from "../lib/sdk";
import { useJob } from "../lib/useJob";
import { AiNotice, AppShell, ConsentGate, EmptyState, JobProgress, StatusBanner, useConsent } from "../shared";
import { EMPTY_FIELDS, useFlow } from "../state";

export const CONSENT_ITEMS = [
    "Your prompt and the options you choose",
    "Page structure for planning: page size, text box roles and lengths, colours used (no text, no images)",
    "The text in your master page's text boxes, to translate it and suggest shorter versions"
];

export const CONSENT_RETENTION =
    "Page text is processed to create your pages and is not stored. Your palettes, glossaries, saved pipelines and run records (no page text) are kept for your account; run records are deleted after 90 days. You can delete everything in Settings. AI requests go to our AI provider (Google Gemini, Anthropic or OpenAI, depending on how the server is set up).";

function toggle<T>(list: T[] | null, value: T, on: boolean): T[] | null {
    const base = list ?? [];
    const next = on ? [...base, value] : base.filter(v => v !== value);
    return next.length ? next : null;
}

/** First screen: describe the campaign, or open a saved pipeline. */
export function ComposeScreen() {
    const flow = useFlow();
    const { sandbox } = useAddOn();
    const { master, setMaster, prompt, setPrompt, fields, setFields, palettes, savedPipelines, reloadLibrary } = flow;
    const [readError, setReadError] = useState<string | null>(null);
    const [reading, setReading] = useState(false);
    const [more, setMore] = useState(() => !!(fields.locales || fields.formats || fields.palette_id || fields.tone));
    const [openError, setOpenError] = useState<string | null>(null);
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
    const job = useJob<void>();
    const consent = useConsent();

    const readCurrent = useCallback(async () => {
        setReading(true);
        setReadError(null);
        try {
            setMaster(await sandbox.readMaster());
        } catch {
            setReadError("Couldn't read the current page. Click a page in Adobe Express and try again.");
        } finally {
            setReading(false);
        }
    }, [sandbox, setMaster]);

    useEffect(() => {
        if (!master) void readCurrent();
        void reloadLibrary();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const buildPlan = () =>
        job.run(async signal => {
            // Re-read the chosen master by id: after a run the viewport shows the last generated page.
            const current = await sandbox.readMaster(master?.pageId);
            setMaster(current);
            const res = await flowforge.plan(prompt.trim() || "Create variants of this page.", fields, current, { signal });
            flow.setSaved(null);
            flow.setPlan({ pipeline: res.pipeline, validation: res.validation, source: res.source, notes: res.notes });
            flow.go("plan");
        });

    const openSaved = async (id: string) => {
        setOpenError(null);
        try {
            const [saved, current] = await Promise.all([flowforge.getSaved(id), sandbox.readMaster(master?.pageId)]);
            setMaster(current);
            flow.setSaved({ id: saved.id, name: saved.name, version: saved.version });
            flow.setPlan({ pipeline: saved.pipeline, validation: null, source: "saved", notes: [] });
            flow.go("plan");
        } catch (error) {
            setOpenError(errorMessage(error));
        }
    };

    const deleteSaved = async (id: string) => {
        setConfirmDelete(null);
        try {
            await flowforge.deleteSaved(id);
            await reloadLibrary();
        } catch (error) {
            setOpenError(errorMessage(error));
        }
    };

    const canBuild = prompt.trim().length > 0 || !!(fields.locales || fields.formats || fields.palette_id);

    return (
        <AppShell
            onReconnect={() => {
                void reloadLibrary();
                if (!master) void readCurrent();
            }}
            footer={
                job.status === "running" || consent.status !== "granted" ? undefined : (
                    <Button variant="accent" className="full-width" disabled={!canBuild || !master} onClick={buildPlan}>
                        Build plan
                    </Button>
                )
            }
        >
            <div className="ff-topbar">
                <span className="ff-brand">
                    <BrandMark /> Campaign variants from one master
                </span>
                <span className="ff-topbar__actions">
                    <ActionButton quiet size="s" onClick={() => flow.go("settings")}>
                        Settings
                    </ActionButton>
                    <ActionButton quiet size="s" onClick={() => flow.go("history")}>
                        History
                    </ActionButton>
                </span>
            </div>
            <ConsentGate purpose="plan and build your campaign pages" items={CONSENT_ITEMS} retention={CONSENT_RETENTION}>
                <div className="stack">
                    <h2 className="shell__title">New campaign</h2>
                    <section className="ff-card ff-master" aria-label="Master page">
                        {reading && !master ? (
                            <ProgressCircle indeterminate size="s" label="Reading the page" />
                        ) : master ? (
                            <>
                                <div>
                                    <div className="ff-card__eyebrow">Master page</div>
                                    <div className="ff-master__name">{master.pageName || "Current page"}</div>
                                    <div className="ff-dim">
                                        {Math.round(master.width)} x {Math.round(master.height)} · {master.texts.length} text box
                                        {master.texts.length === 1 ? "" : "es"} · {master.colors.length} colours
                                    </div>
                                </div>
                                <ActionButton size="s" onClick={readCurrent}>
                                    Use current page
                                </ActionButton>
                            </>
                        ) : (
                            <span className="ff-dim">No page read yet.</span>
                        )}
                    </section>
                    {readError ? <StatusBanner kind="error" message={readError} onRetry={readCurrent} /> : null}
                    {master?.isOutput ? (
                        <StatusBanner
                            kind="info"
                            message="This page was created by FlowForge. Open your original master page and click Use current page."
                        />
                    ) : null}
                    {master && !master.texts.length ? (
                        <StatusBanner kind="info" message="This page has no text boxes. FlowForge can still resize and recolour it." />
                    ) : null}
                    <p className="muted ff-lede">
                        Your master page is never changed. FlowForge adds new pages after it.
                    </p>
                    <div className="ff-field">
                        <label className="ff-field__label" htmlFor="ff-prompt">
                            Describe the campaign
                        </label>
                        <textarea
                            id="ff-prompt"
                            className="ff-input ff-textarea"
                            rows={4}
                            maxLength={2000}
                            value={prompt}
                            placeholder={SAMPLE_PROMPT}
                            onChange={e => setPrompt(e.target.value)}
                        />
                        <span className="ff-field__row">
                            <span className="ff-field__hint">Languages, formats and palette, in plain words.</span>
                            {!prompt ? (
                                <ActionButton quiet size="s" onClick={() => setPrompt(SAMPLE_PROMPT)}>
                                    Use example
                                </ActionButton>
                            ) : null}
                        </span>
                    </div>
                    <ActionButton quiet size="s" onClick={() => setMore(!more)} aria-expanded={more}>
                        {more ? "Fewer options" : "More options"}
                    </ActionButton>
                    {more ? (
                        <div className="ff-card stack">
                            <fieldset className="ff-fieldset">
                                <legend className="ff-field__label">Languages</legend>
                                <div className="ff-checkgrid">
                                    {LOCALES.map(l => (
                                        <label key={l.code} className="ff-check-label">
                                            <input
                                                type="checkbox"
                                                checked={!!fields.locales?.includes(l.code)}
                                                onChange={e => setFields({ ...fields, locales: toggle(fields.locales, l.code, e.target.checked) })}
                                            />
                                            {l.name}
                                        </label>
                                    ))}
                                </div>
                            </fieldset>
                            <fieldset className="ff-fieldset">
                                <legend className="ff-field__label">Formats</legend>
                                <div className="ff-formatlist">
                                    {FORMAT_PRESETS.map(f => (
                                        <label key={f.id} className="ff-check-label">
                                            <input
                                                type="checkbox"
                                                checked={!!fields.formats?.includes(f.id as string)}
                                                onChange={e => setFields({ ...fields, formats: toggle(fields.formats, f.id as string, e.target.checked) })}
                                            />
                                            <span>
                                                {f.name} <span className="ff-dim">{f.width} x {f.height}</span>
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </fieldset>
                            <div className="ff-row">
                                <div className="ff-field">
                                    <label className="ff-field__label" htmlFor="ff-palette">
                                        Palette
                                    </label>
                                    <select
                                        id="ff-palette"
                                        className="ff-input"
                                        value={fields.palette_id ?? ""}
                                        onChange={e => setFields({ ...fields, palette_id: e.target.value || null })}
                                    >
                                        <option value="">From the prompt</option>
                                        {palettes.map(p => (
                                            <option key={p.id} value={p.id}>
                                                {p.name}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div className="ff-field">
                                    <label className="ff-field__label" htmlFor="ff-tone">
                                        Tone
                                    </label>
                                    <select
                                        id="ff-tone"
                                        className="ff-input"
                                        value={fields.tone ?? ""}
                                        onChange={e => setFields({ ...fields, tone: (e.target.value || null) as Tone | null })}
                                    >
                                        <option value="">From the prompt</option>
                                        {TONES.map(t => (
                                            <option key={t.id} value={t.id}>
                                                {t.label}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </div>
                            <ActionButton quiet size="s" onClick={() => setFields(EMPTY_FIELDS)}>
                                Clear options
                            </ActionButton>
                        </div>
                    ) : null}
                    {job.status === "running" ? (
                        <JobProgress label="Building your plan..." progress={job.progress} onCancel={job.cancel} />
                    ) : null}
                    {job.status === "cancelled" ? (
                        <StatusBanner kind="info" message="Cancelled. No plan was made and nothing was added to your document." onDismiss={job.reset} />
                    ) : null}
                    {job.status === "error" && job.error ? (
                        <StatusBanner kind="error" message={job.error} onRetry={buildPlan} onDismiss={job.reset} />
                    ) : null}
                    {flow.plan && job.status !== "running" ? (
                        <StatusBanner
                            kind="info"
                            message="You have an unfinished plan."
                            retryLabel="Continue"
                            onRetry={() => flow.go("plan")}
                        />
                    ) : null}

                    <section className="stack" aria-labelledby="ff-saved-title">
                        <h3 id="ff-saved-title" className="ff-section-title">
                            Saved pipelines
                        </h3>
                        {openError ? <StatusBanner kind="error" message={openError} onDismiss={() => setOpenError(null)} /> : null}
                        {savedPipelines.length ? (
                            <ul className="ff-list">
                                {savedPipelines.map(s => (
                                    <li key={s.id} className="ff-list__item">
                                        <div className="ff-list__main">
                                            <div className="ff-list__title">
                                                {s.name} <span className="ff-version">v{s.version}</span>
                                            </div>
                                            <div className="ff-dim ff-ellipsis">
                                                {[s.summary.locales.map(localeName).join(", "), s.summary.formats.join(", "), s.summary.palette]
                                                    .filter(Boolean)
                                                    .join(" · ") || "Pipeline"}{" "}
                                                · {s.summary.output_count} page{s.summary.output_count === 1 ? "" : "s"}
                                            </div>
                                        </div>
                                        {confirmDelete === s.id ? (
                                            <span className="ff-inline-actions">
                                                <ActionButton size="s" onClick={() => deleteSaved(s.id)}>
                                                    Delete
                                                </ActionButton>
                                                <ActionButton quiet size="s" onClick={() => setConfirmDelete(null)}>
                                                    Keep
                                                </ActionButton>
                                            </span>
                                        ) : (
                                            <span className="ff-inline-actions">
                                                <ActionButton size="s" onClick={() => openSaved(s.id)} disabled={!master}>
                                                    Open
                                                </ActionButton>
                                                <ActionButton quiet size="s" label={`Delete ${s.name}`} onClick={() => setConfirmDelete(s.id)}>
                                                    Delete
                                                </ActionButton>
                                            </span>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <EmptyState
                                title="No saved pipelines yet"
                                description="After you review a plan, click Save pipeline to reuse it on your next campaign."
                            />
                        )}
                    </section>
                    <AiNotice />
                </div>
            </ConsentGate>
        </AppShell>
    );
}
