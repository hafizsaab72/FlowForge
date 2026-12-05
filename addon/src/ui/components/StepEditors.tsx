// Inline parameter editors for each pipeline step. Native form controls styled with Spectrum tokens
// (keeps the bundle small); every control has a visible label.
import { ActionButton } from "@swc-react/action-button";
import React, { useEffect, useState } from "react";
import type { MasterContext } from "../../models/DocumentSandboxApi";
import { normalizeHex } from "../../models/logic";
import {
    DEFAULT_PRIORITY,
    FORMAT_PRESETS,
    LOCALES,
    ROLES,
    TONES,
    type FormatSpec,
    type Glossary,
    type OutputSpec,
    type Palette,
    type Role,
    type Step,
    type Strategy,
    type Tone
} from "../../models/pipeline";
import { Swatch } from "./common";

interface EditorProps<S extends Step> {
    step: S;
    onChange: (step: S) => void;
}

const uid = (() => {
    let n = 0;
    return (prefix: string) => `${prefix}-${++n}`;
})();

function useId(prefix: string) {
    const [id] = useState(() => uid(prefix));
    return id;
}

function toggle<T>(list: T[], value: T, on: boolean): T[] {
    return on ? (list.includes(value) ? list : [...list, value]) : list.filter(v => v !== value);
}

/** Text input that commits on blur/Enter, so typing is never reformatted mid-word. */
function CommitInput({
    value,
    onCommit,
    id,
    placeholder,
    ariaLabel
}: {
    value: string;
    onCommit: (value: string) => void;
    id?: string;
    placeholder?: string;
    ariaLabel?: string;
}) {
    const [text, setText] = useState(value);
    useEffect(() => setText(value), [value]);
    return (
        <input
            id={id}
            className="ff-input"
            value={text}
            placeholder={placeholder}
            aria-label={ariaLabel}
            onChange={e => setText(e.target.value)}
            onBlur={() => text !== value && onCommit(text)}
            onKeyDown={e => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
        />
    );
}

export function LocalizeEditor({
    step,
    onChange,
    glossaries
}: EditorProps<Extract<Step, { type: "localize_copy" }>> & { glossaries: Glossary[] }) {
    const p = step.params;
    const toneId = useId("tone");
    const glossaryId = useId("glossary");
    const protectedId = useId("protected");
    const set = (params: Partial<typeof p>) => onChange({ ...step, params: { ...p, ...params } });
    return (
        <div className="ff-editor">
            <fieldset className="ff-fieldset">
                <legend className="ff-field__label">Languages</legend>
                <div className="ff-checkgrid">
                    {LOCALES.map(locale => (
                        <label key={locale.code} className="ff-check-label">
                            <input
                                type="checkbox"
                                checked={p.locales.includes(locale.code)}
                                onChange={e => set({ locales: toggle(p.locales, locale.code, e.target.checked) })}
                            />
                            {locale.name}
                        </label>
                    ))}
                </div>
            </fieldset>
            <div className="ff-row">
                <div className="ff-field">
                    <label className="ff-field__label" htmlFor={toneId}>
                        Tone
                    </label>
                    <select id={toneId} className="ff-input" value={p.tone} onChange={e => set({ tone: e.target.value as Tone })}>
                        {TONES.map(t => (
                            <option key={t.id} value={t.id}>
                                {t.label}
                            </option>
                        ))}
                    </select>
                </div>
                <div className="ff-field">
                    <label className="ff-field__label" htmlFor={glossaryId}>
                        Glossary
                    </label>
                    <select
                        id={glossaryId}
                        className="ff-input"
                        value={p.glossary_id ?? ""}
                        onChange={e => set({ glossary_id: e.target.value || null })}
                    >
                        <option value="">None</option>
                        {glossaries.map(g => (
                            <option key={g.id} value={g.id}>
                                {g.name}
                            </option>
                        ))}
                    </select>
                </div>
            </div>
            <div className="ff-field">
                <label className="ff-field__label" htmlFor={protectedId}>
                    Protected terms
                </label>
                <CommitInput
                    id={protectedId}
                    value={p.protected_strings.join(", ")}
                    placeholder="Product names, slogans (comma separated)"
                    onCommit={text =>
                        set({
                            protected_strings: [...new Set(text.split(",").map(s => s.trim()).filter(Boolean))]
                        })
                    }
                />
                <span className="ff-field__hint">Kept exactly as written in every language.</span>
            </div>
        </div>
    );
}

export function ThemeEditor({
    step,
    onChange,
    palettes,
    master
}: EditorProps<Extract<Step, { type: "apply_brand_theme" }>> & { palettes: Palette[]; master: MasterContext | null }) {
    const p = step.params;
    const paletteId = useId("palette");
    const set = (params: Partial<typeof p>) => onChange({ ...step, params: { ...p, ...params } });
    const palette = palettes.find(x => x.id === p.palette_id);
    const tokens = palette ? palette.tokens : p.tokens;
    const lockable = (master?.elements ?? []).filter(e => e.kind !== "other");
    return (
        <div className="ff-editor">
            <div className="ff-field">
                <label className="ff-field__label" htmlFor={paletteId}>
                    Palette
                </label>
                <select
                    id={paletteId}
                    className="ff-input"
                    value={p.palette_id ?? ""}
                    onChange={e => {
                        const id = e.target.value || null;
                        const chosen = palettes.find(x => x.id === id);
                        set({ palette_id: id, tokens: chosen ? chosen.tokens : p.tokens });
                    }}
                >
                    <option value="">Custom colours</option>
                    {palettes.map(x => (
                        <option key={x.id} value={x.id}>
                            {x.name}
                        </option>
                    ))}
                </select>
                {!palettes.length ? <span className="ff-field__hint">Add named palettes in Settings.</span> : null}
            </div>
            {palette ? (
                <ul className="ff-pairs ff-pairs--readonly">
                    {tokens.map(t => (
                        <li key={t.from}>
                            <Swatch hex={t.from} /> {t.from} <span aria-hidden="true">→</span> <Swatch hex={t.to} /> {t.to}
                        </li>
                    ))}
                </ul>
            ) : (
                <PairsEditor tokens={p.tokens} onChange={next => set({ tokens: next })} suggestions={master?.colors.map(c => c.hex) ?? []} />
            )}
            {lockable.length ? (
                <fieldset className="ff-fieldset">
                    <legend className="ff-field__label">Keep unchanged</legend>
                    <span className="ff-field__hint">Ticked elements keep their colours (for example a logo).</span>
                    <div className="ff-locklist">
                        {lockable.map(e => (
                            <label key={e.id} className="ff-check-label">
                                <input
                                    type="checkbox"
                                    checked={p.locked_node_ids.includes(e.id) || e.locked}
                                    disabled={e.locked}
                                    onChange={ev => set({ locked_node_ids: toggle(p.locked_node_ids, e.id, ev.target.checked) })}
                                />
                                <span className="ff-ellipsis">{e.label}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>
            ) : null}
        </div>
    );
}

export function PairsEditor({
    tokens,
    onChange,
    suggestions = []
}: {
    tokens: { from: string; to: string }[];
    onChange: (tokens: { from: string; to: string }[]) => void;
    suggestions?: string[];
}) {
    const update = (i: number, key: "from" | "to", value: string) =>
        onChange(tokens.map((t, j) => (j === i ? { ...t, [key]: normalizeHex(value) ?? value } : t)));
    const unused = suggestions.filter(hex => !tokens.some(t => normalizeHex(t.from) === hex));
    return (
        <div className="ff-pairs">
            <div className="ff-pairs__head" aria-hidden="true">
                <span>Color in master</span>
                <span>Use instead</span>
            </div>
            {tokens.map((t, i) => (
                <div key={i} className="ff-pair">
                    {(["from", "to"] as const).map(key => (
                        <span key={key} className="ff-pair__cell">
                            <input
                                type="color"
                                className="ff-color"
                                aria-label={key === "from" ? `Color in master ${i + 1}` : `Use instead ${i + 1}`}
                                value={normalizeHex(t[key]) ?? "#000000"}
                                onChange={e => update(i, key, e.target.value)}
                            />
                            <CommitInput
                                value={t[key]}
                                ariaLabel={key === "from" ? `Color in master ${i + 1} hex` : `Use instead ${i + 1} hex`}
                                onCommit={value => update(i, key, value)}
                            />
                        </span>
                    ))}
                    <ActionButton quiet size="s" label={`Remove colour pair ${i + 1}`} onClick={() => onChange(tokens.filter((_, j) => j !== i))}>
                        Remove
                    </ActionButton>
                </div>
            ))}
            <div className="ff-inline-actions">
                <ActionButton size="s" onClick={() => onChange([...tokens, { from: unused[0] ?? "#FFFFFF", to: "#0F1A2E" }])}>
                    Add colour pair
                </ActionButton>
                {unused.length && !tokens.length ? (
                    <ActionButton size="s" onClick={() => onChange(unused.slice(0, 8).map(hex => ({ from: hex, to: hex })))}>
                        Use colours from this page
                    </ActionButton>
                ) : null}
            </div>
        </div>
    );
}

export function AdaptEditor({ step, onChange }: EditorProps<Extract<Step, { type: "adapt_canvas" }>>) {
    const p = step.params;
    const strategyId = useId("strategy");
    const [custom, setCustom] = useState({ name: "", width: "", height: "" });
    const set = (params: Partial<typeof p>) => onChange({ ...step, params: { ...p, ...params } });
    const has = (f: FormatSpec) => p.formats.some(x => x.id === f.id);
    const customs = p.formats.filter(f => !FORMAT_PRESETS.some(x => x.id === f.id));
    const addCustom = () => {
        const width = Number(custom.width);
        const height = Number(custom.height);
        if (!width || !height) return;
        set({ formats: [...p.formats, { id: null, name: custom.name.trim() || `Custom ${width}x${height}`, width, height }] });
        setCustom({ name: "", width: "", height: "" });
    };
    return (
        <div className="ff-editor">
            <fieldset className="ff-fieldset">
                <legend className="ff-field__label">Formats</legend>
                <div className="ff-formatlist">
                    {FORMAT_PRESETS.map(f => (
                        <label key={f.id} className="ff-check-label">
                            <input
                                type="checkbox"
                                checked={has(f)}
                                onChange={e =>
                                    set({ formats: e.target.checked ? [...p.formats, f] : p.formats.filter(x => x.id !== f.id) })
                                }
                            />
                            <span>
                                {f.name} <span className="ff-dim">{f.width} x {f.height}</span>
                            </span>
                        </label>
                    ))}
                    {customs.map(f => (
                        <label key={`${f.name}-${f.width}-${f.height}`} className="ff-check-label">
                            <input type="checkbox" checked onChange={() => set({ formats: p.formats.filter(x => x !== f) })} />
                            <span>
                                {f.name} <span className="ff-dim">{f.width} x {f.height}</span>
                            </span>
                        </label>
                    ))}
                </div>
            </fieldset>
            <div className="ff-custom-size">
                <input className="ff-input" aria-label="Custom size name" placeholder="Custom name" value={custom.name} onChange={e => setCustom({ ...custom, name: e.target.value })} />
                <input className="ff-input ff-input--num" aria-label="Width in pixels" inputMode="numeric" placeholder="W" value={custom.width} onChange={e => setCustom({ ...custom, width: e.target.value.replace(/\D/g, "") })} />
                <input className="ff-input ff-input--num" aria-label="Height in pixels" inputMode="numeric" placeholder="H" value={custom.height} onChange={e => setCustom({ ...custom, height: e.target.value.replace(/\D/g, "") })} />
                <ActionButton size="s" onClick={addCustom}>
                    Add size
                </ActionButton>
            </div>
            <div className="ff-field">
                <label className="ff-field__label" htmlFor={strategyId}>
                    Layout
                </label>
                <select id={strategyId} className="ff-input" value={p.strategy} onChange={e => set({ strategy: e.target.value as Strategy })}>
                    <option value="cover_background">Background covers, content scales</option>
                    <option value="scale_fit">Scale everything to fit</option>
                </select>
            </div>
        </div>
    );
}

export function FitEditor({ step, onChange }: EditorProps<Extract<Step, { type: "fit_text" }>>) {
    const p = step.params;
    const minId = useId("min");
    const linesId = useId("lines");
    const set = (params: Partial<typeof p>) => onChange({ ...step, params: { ...p, ...params } });
    const priority: Role[] = p.priority.length ? p.priority : DEFAULT_PRIORITY;
    const moveUp = (i: number) => {
        if (i <= 0) return;
        const next = priority.slice();
        [next[i - 1], next[i]] = [next[i], next[i - 1]];
        set({ priority: next });
    };
    return (
        <div className="ff-editor">
            <div className="ff-row">
                <div className="ff-field">
                    <label className="ff-field__label" htmlFor={minId}>
                        Minimum text size (%)
                    </label>
                    <CommitInput
                        id={minId}
                        value={String(p.min_font_pct)}
                        onCommit={v => set({ min_font_pct: Math.min(100, Math.max(50, Math.round(Number(v) || 70))) })}
                    />
                </div>
                <div className="ff-field">
                    <label className="ff-field__label" htmlFor={linesId}>
                        Max lines
                    </label>
                    <CommitInput
                        id={linesId}
                        value={p.max_lines ? String(p.max_lines) : ""}
                        placeholder="No limit"
                        onCommit={v => {
                            const n = Math.round(Number(v));
                            set({ max_lines: v.trim() && n >= 1 ? Math.min(20, n) : null });
                        }}
                    />
                </div>
            </div>
            <div className="ff-field">
                <span className="ff-field__label">Fit order</span>
                <ol className="ff-priority">
                    {priority.map((role, i) => (
                        <li key={role}>
                            <span>{ROLES.find(r => r.id === role)?.label ?? role}</span>
                            <ActionButton quiet size="s" disabled={i === 0} label={`Move ${role} up`} onClick={() => moveUp(i)}>
                                Up
                            </ActionButton>
                        </li>
                    ))}
                </ol>
                <span className="ff-field__hint">Text that does not fit is reflowed, then its box grows, then it shrinks to the minimum.</span>
            </div>
        </div>
    );
}

export function CreateEditor({
    step,
    onChange,
    campaign,
    onCampaign,
    names
}: EditorProps<Extract<Step, { type: "create_outputs" }>> & {
    campaign: string;
    onCampaign: (value: string) => void;
    names: OutputSpec[];
}) {
    const campaignId = useId("campaign");
    const namingId = useId("naming");
    return (
        <div className="ff-editor">
            <div className="ff-row">
                <div className="ff-field">
                    <label className="ff-field__label" htmlFor={campaignId}>
                        Campaign name
                    </label>
                    <CommitInput id={campaignId} value={campaign} onCommit={onCampaign} />
                </div>
            </div>
            <div className="ff-field">
                <label className="ff-field__label" htmlFor={namingId}>
                    Page names
                </label>
                <CommitInput id={namingId} value={step.params.naming} onCommit={naming => onChange({ ...step, params: { naming } })} />
                <span className="ff-field__hint">Use {"{campaign}"}, {"{locale}"}, {"{format}"}, {"{index}"}, {"{width}"}, {"{height}"}.</span>
            </div>
            {names.length ? (
                <ul className="ff-names">
                    {names.slice(0, 4).map(o => (
                        <li key={o.key} className="ff-ellipsis">
                            {o.name}
                        </li>
                    ))}
                    {names.length > 4 ? <li className="ff-dim">and {names.length - 4} more</li> : null}
                </ul>
            ) : null}
        </div>
    );
}
