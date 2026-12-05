import { BACKEND_URL } from "../config";

/**
 * Typed fetch client for the add-on backend.
 *
 * - Base URL comes from BACKEND_URL (baked in at build time).
 * - Sends `X-User-Id` from `currentUser.identity()` (wired in index.tsx via setUserIdProvider).
 * - Every call has a timeout and accepts an AbortSignal (for Cancel buttons).
 * - Network failures are retried (default once) with a short backoff; HTTP errors are not.
 * - Errors are thrown as ApiError with a user-friendly `message`, safe to show in the panel.
 *
 * Backend error shape: { "error": { "code": "quota_exceeded", "message": "Friendly text" } }
 */

export type ApiErrorKind = "network" | "timeout" | "aborted" | "http";

export class ApiError extends Error {
    readonly kind: ApiErrorKind;
    readonly status: number;
    readonly code: string;

    constructor(kind: ApiErrorKind, message: string, status = 0, code: string = kind) {
        super(message);
        this.name = "ApiError";
        this.kind = kind;
        this.status = status;
        this.code = code;
    }

    /** True when trying again later may succeed (offline, timeout, 5xx, 429). */
    get retryable(): boolean {
        return this.kind === "network" || this.kind === "timeout" || this.status >= 500 || this.status === 429;
    }
}

export interface RequestOptions {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    /** JSON-serialisable body, or FormData for uploads. */
    body?: unknown;
    signal?: AbortSignal;
    /** Default 30 s. AI jobs usually need more: pass e.g. 120_000. */
    timeoutMs?: number;
    /** Retries on network errors only. Default 1. */
    retries?: number;
    headers?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 1;

let userIdProvider: (() => Promise<string>) | null = null;

/** Called once at startup with a function that returns the current user's ID. */
export function setUserIdProvider(provider: () => Promise<string>): void {
    userIdProvider = provider;
}

const FRIENDLY_STATUS: Record<number, string> = {
    400: "That request could not be processed. Please check your input and try again.",
    401: "We couldn't confirm who you are. Please reopen the add-on and try again.",
    403: "This action isn't allowed for your account.",
    404: "That item could not be found.",
    408: "The server took too long to respond. Please try again.",
    413: "That file is too large. Please choose a smaller one.",
    422: "That content can't be processed. Please change it and try again.",
    429: "You've reached today's limit. Please try again tomorrow."
};

function friendlyMessageFor(status: number): string {
    if (FRIENDLY_STATUS[status]) return FRIENDLY_STATUS[status];
    if (status >= 500) return "Something went wrong on our side. Please try again in a moment.";
    return "Something went wrong. Please try again.";
}

const MESSAGES = {
    network: "Can't reach the server. Check your internet connection and try again.",
    timeout: "This is taking longer than expected. Please try again.",
    aborted: "Cancelled."
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function toHttpError(response: Response): Promise<ApiError> {
    let code = `http_${response.status}`;
    let message = friendlyMessageFor(response.status);
    try {
        const data = await response.json();
        const error = data?.error;
        if (error && typeof error.message === "string" && error.message.trim()) {
            message = error.message;
        }
        if (error && typeof error.code === "string") {
            code = error.code;
        }
    } catch {
        // Non-JSON error body: keep the generic friendly message.
    }
    return new ApiError("http", message, response.status, code);
}

async function attempt<T>(url: string, options: RequestOptions): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const onUserAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onUserAbort, { once: true });

    try {
        const headers: Record<string, string> = { Accept: "application/json", ...options.headers };
        if (userIdProvider) {
            headers["X-User-Id"] = await userIdProvider();
        }
        let body: BodyInit | undefined;
        if (options.body instanceof FormData) {
            body = options.body;
        } else if (options.body !== undefined) {
            headers["Content-Type"] = "application/json";
            body = JSON.stringify(options.body);
        }

        let response: Response;
        try {
            response = await fetch(url, {
                method: options.method ?? (body ? "POST" : "GET"),
                headers,
                body,
                signal: controller.signal
            });
        } catch (error) {
            if (options.signal?.aborted) throw new ApiError("aborted", MESSAGES.aborted);
            if (timedOut) throw new ApiError("timeout", MESSAGES.timeout, 408);
            throw new ApiError("network", MESSAGES.network);
        }

        if (!response.ok) {
            throw await toHttpError(response);
        }
        if (response.status === 204) {
            return undefined as T;
        }
        return (await response.json()) as T;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onUserAbort);
    }
}

/** Low-level request. `path` is relative to BACKEND_URL, e.g. "/v1/meta". */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const url = `${BACKEND_URL}${path.startsWith("/") ? path : `/${path}`}`;
    const retries = options.retries ?? DEFAULT_RETRIES;
    for (let tryIndex = 0; ; tryIndex++) {
        try {
            return await attempt<T>(url, options);
        } catch (error) {
            const isNetwork = error instanceof ApiError && error.kind === "network";
            if (!isNetwork || tryIndex >= retries || options.signal?.aborted) throw error;
            await sleep(500 * (tryIndex + 1));
        }
    }
}

export const api = {
    get: <T>(path: string, options?: Omit<RequestOptions, "method" | "body">) =>
        request<T>(path, { ...options, method: "GET" }),
    post: <T>(path: string, body?: unknown, options?: Omit<RequestOptions, "method" | "body">) =>
        request<T>(path, { ...options, method: "POST", body: body ?? {} })
};

/** Shape of GET /v1/meta. */
export interface BackendMeta {
    name: string;
    version: string;
    provider: string;
    model: string;
}

/** Turns anything thrown into a message that is safe to show in the panel. */
export function errorMessage(error: unknown): string {
    if (error instanceof ApiError) return error.message;
    // Unexpected errors (usually from the document sandbox): keep a short technical detail so the
    // user can report it, and log the full error for debugging.
    console.error("[FlowForge] unexpected error", error);
    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const clean = detail.replace(/\s+/g, " ").trim().slice(0, 160);
    return clean ? `Something went wrong (${clean}). Please try again.` : "Something went wrong. Please try again.";
}
