// App-wide state for FlowForge: the master page, the draft plan, the library (palettes, glossaries,
// saved pipelines) and the current run. The draft is persisted in clientStorage because the panel is
// reset often (panel switches, resizes).
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { MasterContext } from "../models/DocumentSandboxApi";
import type { Glossary, Palette, Pipeline, Run, SavedPipelineSummary, ValidationResult } from "../models/pipeline";
import { DRAFT_KEY } from "./config";
import { flowforge, type PlanFields } from "./lib/flowforge";
import type { UiOutput } from "./lib/runner";
import { useAddOn } from "./lib/sdk";

export type Screen = "compose" | "plan" | "preflight" | "run" | "settings" | "history";

export interface PlanState {
    pipeline: Pipeline;
    validation: ValidationResult | null;
    source: "model" | "fallback" | "saved";
    notes: string[];
}

export interface SavedRef {
    id: string;
    name: string;
    version: number;
}

interface Draft {
    prompt: string;
    fields: PlanFields;
    plan: PlanState | null;
    saved: SavedRef | null;
}

export const EMPTY_FIELDS: PlanFields = { locales: null, formats: null, palette_id: null, tone: null };

interface FlowValue {
    screen: Screen;
    go: (screen: Screen) => void;
    back: () => void;
    prompt: string;
    setPrompt: (value: string) => void;
    fields: PlanFields;
    setFields: (value: PlanFields) => void;
    master: MasterContext | null;
    setMaster: (value: MasterContext | null) => void;
    plan: PlanState | null;
    setPlan: (value: PlanState | null) => void;
    updatePipeline: (pipeline: Pipeline) => void;
    validating: boolean;
    saved: SavedRef | null;
    setSaved: (value: SavedRef | null) => void;
    palettes: Palette[];
    glossaries: Glossary[];
    savedPipelines: SavedPipelineSummary[];
    libraryError: string | null;
    reloadLibrary: () => Promise<void>;
    run: Run | null;
    outputs: UiOutput[];
    setRun: (run: Run | null, outputs: UiOutput[]) => void;
    setOutputs: (updater: (outputs: UiOutput[]) => UiOutput[]) => void;
}

const FlowContext = createContext<FlowValue | null>(null);

export function useFlow(): FlowValue {
    const value = useContext(FlowContext);
    if (!value) throw new Error("useFlow must be used inside <FlowProvider>.");
    return value;
}

export function FlowProvider({ children }: { children: React.ReactNode }) {
    const { sdk } = useAddOn();
    const storage = sdk.instance.clientStorage;
    const [history, setHistory] = useState<Screen[]>(["compose"]);
    const [prompt, setPrompt] = useState("");
    const [fields, setFields] = useState<PlanFields>(EMPTY_FIELDS);
    const [master, setMaster] = useState<MasterContext | null>(null);
    const [plan, setPlanState] = useState<PlanState | null>(null);
    const [saved, setSaved] = useState<SavedRef | null>(null);
    const [validating, setValidating] = useState(false);
    const [palettes, setPalettes] = useState<Palette[]>([]);
    const [glossaries, setGlossaries] = useState<Glossary[]>([]);
    const [savedPipelines, setSavedPipelines] = useState<SavedPipelineSummary[]>([]);
    const [libraryError, setLibraryError] = useState<string | null>(null);
    const [run, setRunState] = useState<Run | null>(null);
    const [outputs, setOutputsState] = useState<UiOutput[]>([]);
    const restored = useRef(false);
    const validateSeq = useRef(0);

    // Restore the unsent draft once.
    useEffect(() => {
        storage
            .getItem(DRAFT_KEY)
            .then(value => {
                const draft = value as Draft | undefined;
                if (draft && typeof draft.prompt === "string") {
                    setPrompt(draft.prompt);
                    setFields({ ...EMPTY_FIELDS, ...draft.fields });
                    setPlanState(draft.plan ?? null);
                    setSaved(draft.saved ?? null);
                }
            })
            .catch(() => undefined)
            .finally(() => {
                restored.current = true;
            });
    }, [storage]);

    // Persist the draft (debounced).
    useEffect(() => {
        if (!restored.current) return;
        const timer = setTimeout(() => {
            const draft: Draft = { prompt, fields, plan, saved };
            storage.setItem(DRAFT_KEY, draft).catch(() => undefined);
        }, 400);
        return () => clearTimeout(timer);
    }, [storage, prompt, fields, plan, saved]);

    const reloadLibrary = useCallback(async () => {
        const [p, g, s] = await Promise.allSettled([
            flowforge.palettes.list(),
            flowforge.glossaries.list(),
            flowforge.listSaved()
        ]);
        if (p.status === "fulfilled") setPalettes(p.value.items);
        if (g.status === "fulfilled") setGlossaries(g.value.items);
        if (s.status === "fulfilled") setSavedPipelines(s.value.items);
        const failed = [p, g, s].find(r => r.status === "rejected") as PromiseRejectedResult | undefined;
        setLibraryError(failed ? (failed.reason as Error)?.message ?? "Could not load your library." : null);
    }, []);

    const revalidate = useCallback(
        (pipeline: Pipeline, pageCount: number) => {
            const seq = ++validateSeq.current;
            setValidating(true);
            flowforge
                .validate(pipeline, pageCount)
                .then(validation => {
                    if (seq !== validateSeq.current) return;
                    setPlanState(current => (current ? { ...current, validation } : current));
                })
                .catch(() => undefined)
                .finally(() => {
                    if (seq === validateSeq.current) setValidating(false);
                });
        },
        []
    );

    const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
    const updatePipeline = useCallback(
        (pipeline: Pipeline) => {
            setPlanState(current => (current ? { ...current, pipeline } : { pipeline, validation: null, source: "saved", notes: [] }));
            if (debounce.current) clearTimeout(debounce.current);
            debounce.current = setTimeout(() => revalidate(pipeline, master?.pageCount ?? 1), 350);
        },
        [revalidate, master]
    );

    const setPlan = useCallback(
        (value: PlanState | null) => {
            setPlanState(value);
            if (value && !value.validation) revalidate(value.pipeline, master?.pageCount ?? 1);
        },
        [revalidate, master]
    );

    const value = useMemo<FlowValue>(
        () => ({
            screen: history[history.length - 1],
            go: screen => setHistory(h => (h[h.length - 1] === screen ? h : [...h, screen])),
            back: () => setHistory(h => (h.length > 1 ? h.slice(0, -1) : h)),
            prompt,
            setPrompt,
            fields,
            setFields,
            master,
            setMaster,
            plan,
            setPlan,
            updatePipeline,
            validating,
            saved,
            setSaved,
            palettes,
            glossaries,
            savedPipelines,
            libraryError,
            reloadLibrary,
            run,
            outputs,
            setRun: (next, nextOutputs) => {
                setRunState(next);
                setOutputsState(nextOutputs);
            },
            setOutputs: updater => setOutputsState(updater)
        }),
        [history, prompt, fields, master, plan, setPlan, updatePipeline, validating, saved, palettes, glossaries, savedPipelines, libraryError, reloadLibrary, run, outputs]
    );

    return <FlowContext.Provider value={value}>{children}</FlowContext.Provider>;
}
