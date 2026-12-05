import { ProgressCircle } from "@swc-react/progress-circle";
import React, { useCallback, useEffect, useState } from "react";
import type { RunListItem } from "../../models/pipeline";
import { StatusBadge } from "../components/common";
import { errorMessage } from "../lib/api";
import { flowforge } from "../lib/flowforge";
import { toUiOutputs } from "../lib/runner";
import { AppShell, EmptyState, StatusBanner } from "../shared";
import { useFlow } from "../state";

function when(iso: string): string {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Run ledger: recent runs for this user; opening one shows its summary (with Retry failed). */
export function HistoryScreen() {
    const flow = useFlow();
    const [items, setItems] = useState<RunListItem[] | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setError(null);
        try {
            setItems((await flowforge.runs.list()).items);
        } catch (e) {
            setError(errorMessage(e));
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    const open = async (runId: string) => {
        try {
            const run = await flowforge.runs.get(runId);
            flow.setRun(run, toUiOutputs(run));
            flow.go("run");
        } catch (e) {
            setError(errorMessage(e));
        }
    };

    return (
        <AppShell title="Run history" onBack={flow.back} onReconnect={load}>
            <p className="muted">Your recent runs. Run records are kept for 90 days.</p>
            {error ? <StatusBanner kind="error" message={error} onRetry={load} /> : null}
            {!items && !error ? (
                <div className="center">
                    <ProgressCircle indeterminate size="s" label="Loading runs" />
                </div>
            ) : null}
            {items && !items.length ? <EmptyState title="No runs yet" description="Runs appear here after you click Run on a plan." /> : null}
            {items?.length ? (
                <ul className="ff-list">
                    {items.map(r => (
                        <li key={r.run_id} className="ff-list__item">
                            <button type="button" className="ff-list__button" onClick={() => open(r.run_id)}>
                                <span className="ff-list__main">
                                    <span className="ff-list__title">{when(r.created_at)}</span>
                                    <span className="ff-dim">
                                        {r.output_count} page{r.output_count === 1 ? "" : "s"} · {r.counts.complete} complete
                                        {r.counts.needs_review ? ` · ${r.counts.needs_review} to review` : ""}
                                        {r.counts.failed ? ` · ${r.counts.failed} failed` : ""}
                                    </span>
                                </span>
                                <StatusBadge status={r.status} />
                            </button>
                        </li>
                    ))}
                </ul>
            ) : null}
        </AppShell>
    );
}
