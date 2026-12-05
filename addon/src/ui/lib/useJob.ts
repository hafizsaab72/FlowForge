import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage } from "./api";

export type JobStatus = "idle" | "running" | "done" | "error" | "cancelled";

export interface JobState<T> {
    status: JobStatus;
    result: T | null;
    error: string | null;
    /** 0..1 when the job reports progress, null for indeterminate. */
    progress: number | null;
}

export interface Job<T> extends JobState<T> {
    /** Starts the job. The task receives an AbortSignal and a progress reporter. */
    run: (task: (signal: AbortSignal, setProgress: (value: number | null) => void) => Promise<T>) => Promise<void>;
    /** Aborts the in-flight request. Server work that already started may still finish. */
    cancel: () => void;
    reset: () => void;
}

const IDLE = { status: "idle", result: null, error: null, progress: null } as const;

/** Runs one cancellable async job at a time. Pair with <JobProgress>. */
export function useJob<T>(): Job<T> {
    const [state, setState] = useState<JobState<T>>(IDLE);
    const controller = useRef<AbortController | null>(null);

    useEffect(() => () => controller.current?.abort(), []);

    const run = useCallback<Job<T>["run"]>(async task => {
        controller.current?.abort();
        const own = new AbortController();
        controller.current = own;
        setState({ status: "running", result: null, error: null, progress: null });
        const setProgress = (progress: number | null) => {
            if (!own.signal.aborted) setState(s => ({ ...s, progress }));
        };
        try {
            const result = await task(own.signal, setProgress);
            if (own.signal.aborted) return;
            setState({ status: "done", result, error: null, progress: 1 });
        } catch (error) {
            if (own.signal.aborted || (error instanceof ApiError && error.kind === "aborted")) {
                setState({ status: "cancelled", result: null, error: null, progress: null });
                return;
            }
            setState({ status: "error", result: null, error: errorMessage(error), progress: null });
        } finally {
            if (controller.current === own) controller.current = null;
        }
    }, []);

    const cancel = useCallback(() => {
        controller.current?.abort();
        setState({ status: "cancelled", result: null, error: null, progress: null });
    }, []);

    const reset = useCallback(() => {
        controller.current?.abort();
        setState(IDLE);
    }, []);

    return { ...state, run, cancel, reset };
}
