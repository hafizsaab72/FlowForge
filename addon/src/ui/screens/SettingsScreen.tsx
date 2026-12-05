import { ActionButton } from "@swc-react/action-button";
import { Button } from "@swc-react/button";
import React, { useEffect, useState } from "react";
import { normalizeHex } from "../../models/logic";
import { LOCALES, type Glossary, type Palette } from "../../models/pipeline";
import { Swatch } from "../components/common";
import { PairsEditor } from "../components/StepEditors";
import { errorMessage } from "../lib/api";
import { flowforge } from "../lib/flowforge";
import { AppShell, EmptyState, StatusBanner } from "../shared";
import { useFlow } from "../state";

type Tab = "palettes" | "glossaries";
type PaletteDraft = { id: string | null; name: string; tokens: { from: string; to: string }[] };
type GlossaryDraft = { id: string | null; name: string; terms: { source: string; translations: Record<string, string> }[]; never: string };

/** Brand palettes and glossaries (CRUD in the backend), plus deleting everything stored for the user. */
export function SettingsScreen() {
    const flow = useFlow();
    const { palettes, glossaries, reloadLibrary, libraryError, master } = flow;
    const [tab, setTab] = useState<Tab>("palettes");
    const [palette, setPalette] = useState<PaletteDraft | null>(null);
    const [glossary, setGlossary] = useState<GlossaryDraft | null>(null);
    const [message, setMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null);
    const [confirm, setConfirm] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        void reloadLibrary();
    }, [reloadLibrary]);

    const act = async (fn: () => Promise<unknown>, success: string) => {
        setBusy(true);
        setMessage(null);
        try {
            await fn();
            await reloadLibrary();
            setMessage({ kind: "success", text: success });
            return true;
        } catch (error) {
            setMessage({ kind: "error", text: errorMessage(error) });
            return false;
        } finally {
            setBusy(false);
        }
    };

    const savePalette = async () => {
        if (!palette) return;
        const body = { name: palette.name.trim(), tokens: palette.tokens.map(t => ({ from: normalizeHex(t.from) ?? t.from, to: normalizeHex(t.to) ?? t.to })) };
        const ok = await act(
            () => (palette.id ? flowforge.palettes.update(palette.id, body) : flowforge.palettes.create(body)),
            `Palette "${body.name}" saved.`
        );
        if (ok) setPalette(null);
    };

    const saveGlossary = async () => {
        if (!glossary) return;
        const body = {
            name: glossary.name.trim(),
            terms: glossary.terms
                .filter(t => t.source.trim())
                .map(t => ({
                    source: t.source.trim(),
                    translations: Object.fromEntries(Object.entries(t.translations).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]))
                })),
            do_not_translate: glossary.never.split("\n").map(s => s.trim()).filter(Boolean)
        };
        const ok = await act(
            () => (glossary.id ? flowforge.glossaries.update(glossary.id, body) : flowforge.glossaries.create(body)),
            `Glossary "${body.name}" saved.`
        );
        if (ok) setGlossary(null);
    };

    const editPalette = (p: Palette) => setPalette({ id: p.id, name: p.name, tokens: p.tokens.map(t => ({ ...t })) });
    const editGlossary = (g: Glossary) =>
        setGlossary({ id: g.id, name: g.name, terms: g.terms.map(t => ({ source: t.source, translations: { ...t.translations } })), never: g.do_not_translate.join("\n") });

    const deleteAll = () =>
        act(async () => {
            await flowforge.deleteMyData();
            flow.setSaved(null);
        }, "Everything stored for your account was deleted.").then(() => setConfirm(null));

    const editing = palette || glossary;

    return (
        <AppShell title="Settings" onBack={editing ? () => (setPalette(null), setGlossary(null)) : flow.back} onReconnect={reloadLibrary}>
            {!editing ? (
                <div className="ff-tabs" role="tablist" aria-label="Settings sections">
                    <ActionButton selected={tab === "palettes"} role="tab" aria-selected={tab === "palettes"} onClick={() => setTab("palettes")}>
                        Palettes
                    </ActionButton>
                    <ActionButton selected={tab === "glossaries"} role="tab" aria-selected={tab === "glossaries"} onClick={() => setTab("glossaries")}>
                        Glossaries
                    </ActionButton>
                </div>
            ) : null}
            {libraryError && !editing ? <StatusBanner kind="error" message={libraryError} onRetry={reloadLibrary} /> : null}
            {message ? <StatusBanner kind={message.kind} message={message.text} onDismiss={() => setMessage(null)} /> : null}

            {palette ? (
                <section className="stack" aria-label="Edit palette">
                    <h3 className="ff-section-title">{palette.id ? "Edit palette" : "New palette"}</h3>
                    <div className="ff-field">
                        <label className="ff-field__label" htmlFor="ff-pal-name">
                            Name
                        </label>
                        <input id="ff-pal-name" className="ff-input" maxLength={60} value={palette.name} placeholder="Dark" onChange={e => setPalette({ ...palette, name: e.target.value })} />
                    </div>
                    <PairsEditor tokens={palette.tokens} onChange={tokens => setPalette({ ...palette, tokens })} suggestions={master?.colors.map(c => c.hex) ?? []} />
                    <div className="ff-footer-row">
                        <Button variant="secondary" treatment="outline" onClick={() => setPalette(null)}>
                            Cancel
                        </Button>
                        <Button variant="accent" disabled={busy || !palette.name.trim() || !palette.tokens.length} onClick={savePalette}>
                            Save
                        </Button>
                    </div>
                </section>
            ) : null}

            {glossary ? (
                <section className="stack" aria-label="Edit glossary">
                    <h3 className="ff-section-title">{glossary.id ? "Edit glossary" : "New glossary"}</h3>
                    <div className="ff-field">
                        <label className="ff-field__label" htmlFor="ff-glo-name">
                            Name
                        </label>
                        <input id="ff-glo-name" className="ff-input" maxLength={60} value={glossary.name} placeholder="Lumina brand terms" onChange={e => setGlossary({ ...glossary, name: e.target.value })} />
                    </div>
                    <div className="ff-field">
                        <label className="ff-field__label" htmlFor="ff-glo-never">
                            Never translate
                        </label>
                        <textarea id="ff-glo-never" className="ff-input ff-textarea" rows={3} value={glossary.never} placeholder={"Lumina\nOne term per line"} onChange={e => setGlossary({ ...glossary, never: e.target.value })} />
                    </div>
                    <span className="ff-field__label">Terms with fixed translations</span>
                    {glossary.terms.map((term, i) => (
                        <div key={i} className="ff-card ff-term">
                            <div className="ff-term__head">
                                <input
                                    className="ff-input"
                                    aria-label={`Term ${i + 1}`}
                                    placeholder="Shop now"
                                    value={term.source}
                                    onChange={e => setGlossary({ ...glossary, terms: glossary.terms.map((t, j) => (j === i ? { ...t, source: e.target.value } : t)) })}
                                />
                                <ActionButton quiet size="s" label={`Remove term ${i + 1}`} onClick={() => setGlossary({ ...glossary, terms: glossary.terms.filter((_, j) => j !== i) })}>
                                    Remove
                                </ActionButton>
                            </div>
                            <div className="ff-term__grid">
                                {LOCALES.map(l => (
                                    <label key={l.code} className="ff-term__cell">
                                        <span className="ff-dim">{l.name}</span>
                                        <input
                                            className="ff-input"
                                            aria-label={`${term.source || `Term ${i + 1}`} in ${l.name}`}
                                            value={term.translations[l.code] ?? ""}
                                            onChange={e =>
                                                setGlossary({
                                                    ...glossary,
                                                    terms: glossary.terms.map((t, j) => (j === i ? { ...t, translations: { ...t.translations, [l.code]: e.target.value } } : t))
                                                })
                                            }
                                        />
                                    </label>
                                ))}
                            </div>
                        </div>
                    ))}
                    <ActionButton size="s" onClick={() => setGlossary({ ...glossary, terms: [...glossary.terms, { source: "", translations: {} }] })}>
                        Add term
                    </ActionButton>
                    <div className="ff-footer-row">
                        <Button variant="secondary" treatment="outline" onClick={() => setGlossary(null)}>
                            Cancel
                        </Button>
                        <Button variant="accent" disabled={busy || !glossary.name.trim()} onClick={saveGlossary}>
                            Save
                        </Button>
                    </div>
                </section>
            ) : null}

            {!editing && tab === "palettes" ? (
                <section className="stack" aria-label="Palettes">
                    <p className="muted">A palette is a named set of colour pairs: the colour used in the master and the colour to use instead.</p>
                    {palettes.length ? (
                        <ul className="ff-list">
                            {palettes.map(p => (
                                <li key={p.id} className="ff-list__item">
                                    <div className="ff-list__main">
                                        <div className="ff-list__title">{p.name}</div>
                                        <div className="ff-swatches">
                                            {p.tokens.slice(0, 8).map(t => (
                                                <span key={t.from} className="ff-swatch-pair">
                                                    <Swatch hex={t.from} />
                                                    <Swatch hex={t.to} />
                                                </span>
                                            ))}
                                        </div>
                                    </div>
                                    {confirm === p.id ? (
                                        <span className="ff-inline-actions">
                                            <ActionButton size="s" onClick={() => act(() => flowforge.palettes.remove(p.id), "Palette deleted.").then(() => setConfirm(null))}>
                                                Delete
                                            </ActionButton>
                                            <ActionButton quiet size="s" onClick={() => setConfirm(null)}>
                                                Keep
                                            </ActionButton>
                                        </span>
                                    ) : (
                                        <span className="ff-inline-actions">
                                            <ActionButton size="s" onClick={() => editPalette(p)}>
                                                Edit
                                            </ActionButton>
                                            <ActionButton quiet size="s" label={`Delete ${p.name}`} onClick={() => setConfirm(p.id)}>
                                                Delete
                                            </ActionButton>
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <EmptyState title="No palettes yet" description='Create one, for example "Dark", to recolour variants in one step.' />
                    )}
                    <Button variant="accent" onClick={() => setPalette({ id: null, name: "", tokens: [] })}>
                        New palette
                    </Button>
                </section>
            ) : null}

            {!editing && tab === "glossaries" ? (
                <section className="stack" aria-label="Glossaries">
                    <p className="muted">Protect product names and legal lines, and fix how key phrases are translated.</p>
                    {glossaries.length ? (
                        <ul className="ff-list">
                            {glossaries.map(g => (
                                <li key={g.id} className="ff-list__item">
                                    <div className="ff-list__main">
                                        <div className="ff-list__title">{g.name}</div>
                                        <div className="ff-dim ff-ellipsis">
                                            {g.terms.length} term{g.terms.length === 1 ? "" : "s"} · {g.do_not_translate.length} never translated
                                        </div>
                                    </div>
                                    {confirm === g.id ? (
                                        <span className="ff-inline-actions">
                                            <ActionButton size="s" onClick={() => act(() => flowforge.glossaries.remove(g.id), "Glossary deleted.").then(() => setConfirm(null))}>
                                                Delete
                                            </ActionButton>
                                            <ActionButton quiet size="s" onClick={() => setConfirm(null)}>
                                                Keep
                                            </ActionButton>
                                        </span>
                                    ) : (
                                        <span className="ff-inline-actions">
                                            <ActionButton size="s" onClick={() => editGlossary(g)}>
                                                Edit
                                            </ActionButton>
                                            <ActionButton quiet size="s" label={`Delete ${g.name}`} onClick={() => setConfirm(g.id)}>
                                                Delete
                                            </ActionButton>
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <EmptyState title="No glossaries yet" description="Add terms that must never be translated, or must be translated a fixed way." />
                    )}
                    <Button variant="accent" onClick={() => setGlossary({ id: null, name: "", terms: [], never: "" })}>
                        New glossary
                    </Button>
                </section>
            ) : null}

            {!editing ? (
                <section className="ff-danger" aria-label="Your data">
                    <h3 className="ff-section-title">Your data</h3>
                    {confirm === "all" ? (
                        <>
                            <p>This permanently deletes your palettes, glossaries, saved pipelines, run history and usage counts. Pages in your documents are not affected.</p>
                            <div className="ff-inline-actions">
                                <ActionButton size="s" disabled={busy} onClick={deleteAll}>
                                    Delete everything
                                </ActionButton>
                                <ActionButton quiet size="s" onClick={() => setConfirm(null)}>
                                    Cancel
                                </ActionButton>
                            </div>
                        </>
                    ) : (
                        <ActionButton size="s" onClick={() => setConfirm("all")}>
                            Delete my saved data
                        </ActionButton>
                    )}
                </section>
            ) : null}
        </AppShell>
    );
}
