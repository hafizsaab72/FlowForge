// Typed client for the FlowForge backend. All calls go through api.ts (timeouts, retries, friendly errors).
import type { MasterContext } from "../../models/DocumentSandboxApi";
import type {
    Glossary,
    Palette,
    Pipeline,
    PlanResponse,
    Reason,
    Run,
    RunListItem,
    RunOutput,
    RunStatus,
    SavedPipeline,
    SavedPipelineSummary,
    StepReport,
    Tone,
    ValidationResult
} from "../../models/pipeline";
import { api, request } from "./api";

type Opts = { signal?: AbortSignal };

export interface PlanFields {
    locales: string[] | null;
    formats: string[] | null;
    palette_id: string | null;
    tone: Tone | null;
}

/** Data minimisation: planning gets page structure only (roles and lengths), never the text itself. */
export function planContext(master: MasterContext) {
    return {
        page_width: Math.round(master.width),
        page_height: Math.round(master.height),
        page_count: master.pageCount,
        texts: master.texts.slice(0, 200).map(t => ({ id: t.id, role: t.role, chars: t.chars })),
        image_count: master.imageCount,
        colors: master.colors.slice(0, 64).map(c => c.hex),
        unsupported_count: master.unsupported.length
    };
}

export const flowforge = {
    plan: (prompt: string, fields: PlanFields, master: MasterContext, opts: Opts = {}) =>
        api.post<PlanResponse>(
            "/v1/pipelines/plan",
            { prompt, fields, context: planContext(master) },
            { signal: opts.signal, timeoutMs: 120_000 }
        ),
    validate: (pipeline: Pipeline, pageCount: number, opts: Opts = {}) =>
        api.post<ValidationResult>("/v1/pipelines/validate", { pipeline, context: { page_count: pageCount } }, opts),

    listSaved: (opts: Opts = {}) => api.get<{ items: SavedPipelineSummary[] }>("/v1/pipelines", opts),
    getSaved: (id: string, opts: Opts = {}) => api.get<SavedPipeline>(`/v1/pipelines/${encodeURIComponent(id)}`, opts),
    savePipeline: (name: string, pipeline: Pipeline, opts: Opts = {}) =>
        api.post<SavedPipeline>("/v1/pipelines", { name, pipeline }, opts),
    deleteSaved: (id: string) => request<void>(`/v1/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" }),

    translate: (
        body: {
            locale: string;
            tone: Tone;
            glossary_id: string | null;
            protected_strings: string[];
            items: { id: string; text: string; role: string }[];
        },
        opts: Opts = {}
    ) =>
        api.post<{ locale: string; items: { id: string; text: string; protected_ok: boolean; missing: string[] }[] }>(
            "/v1/translate",
            body,
            { signal: opts.signal, timeoutMs: 120_000 }
        ),
    shorten: (
        body: {
            locale: string;
            text: string;
            source_text: string | null;
            max_chars: number;
            role: string;
            protected_strings: string[];
            glossary_id: string | null;
        },
        opts: Opts = {}
    ) =>
        api.post<{ text: string; chars: number; fits: boolean; protected_ok: boolean; missing: string[] }>(
            "/v1/translate/shorten",
            body,
            { signal: opts.signal, timeoutMs: 90_000 }
        ),

    palettes: {
        list: () => api.get<{ items: Palette[] }>("/v1/palettes"),
        create: (body: Omit<Palette, "id" | "updated_at">) => api.post<Palette>("/v1/palettes", body),
        update: (id: string, body: Omit<Palette, "id" | "updated_at">) =>
            request<Palette>(`/v1/palettes/${encodeURIComponent(id)}`, { method: "PUT", body }),
        remove: (id: string) => request<void>(`/v1/palettes/${encodeURIComponent(id)}`, { method: "DELETE" })
    },
    glossaries: {
        list: () => api.get<{ items: Glossary[] }>("/v1/glossaries"),
        create: (body: Omit<Glossary, "id" | "updated_at">) => api.post<Glossary>("/v1/glossaries", body),
        update: (id: string, body: Omit<Glossary, "id" | "updated_at">) =>
            request<Glossary>(`/v1/glossaries/${encodeURIComponent(id)}`, { method: "PUT", body }),
        remove: (id: string) => request<void>(`/v1/glossaries/${encodeURIComponent(id)}`, { method: "DELETE" })
    },

    runs: {
        create: (body: {
            pipeline: Pipeline;
            pipeline_id: string | null;
            pipeline_version: number | null;
            master_page_id: string;
            document_id: null;
            context: { page_count: number };
        }) => api.post<Run>("/v1/runs", body),
        list: () => api.get<{ items: RunListItem[] }>("/v1/runs"),
        get: (runId: string) => api.get<Run>(`/v1/runs/${encodeURIComponent(runId)}`),
        claim: (runId: string, key: string) =>
            api.post<{ idempotency_key: string; proceed: boolean; status: RunOutput["status"]; page_id: string | null }>(
                `/v1/runs/${encodeURIComponent(runId)}/outputs/${encodeURIComponent(key)}/claim`
            ),
        result: (
            runId: string,
            key: string,
            body: {
                idempotency_key: string;
                status: "complete" | "partial" | "failed" | "needs_review";
                page_id: string | null;
                page_name: string | null;
                reasons: Reason[];
                steps: StepReport[];
            }
        ) =>
            api.post<{ output: RunOutput; run_status: RunStatus }>(
                `/v1/runs/${encodeURIComponent(runId)}/outputs/${encodeURIComponent(key)}/result`,
                body,
                { retries: 2 }
            ),
        finish: (runId: string, cancelled: boolean) =>
            api.post<Run>(`/v1/runs/${encodeURIComponent(runId)}/finish`, { cancelled }, { retries: 2 })
    },

    deleteMyData: () => request<void>("/v1/me", { method: "DELETE" })
};
