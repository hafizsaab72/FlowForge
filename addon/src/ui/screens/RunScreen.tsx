import { ActionButton } from "@swc-react/action-button";
import { Button } from "@swc-react/button";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { aggregateStatus, localeName, type Reason, type RunOutput } from "../../models/pipeline";
import { StatusBadge, statusLabel } from "../components/common";
import { errorMessage } from "../lib/api";
import { flowforge } from "../lib/flowforge";
import { cancelledMessage, stoppingMessage } from "../lib/messages";
import { executeRun, retryableKeys, type Suggestion, type UiOutput } from "../lib/runner";
import { useAddOn } from "../lib/sdk";
import { useJob } from "../lib/useJob";
import { AiNotice, AppShell, EmptyState, JobProgress, StatusBanner } from "../shared";
import { useFlow } from "../state";
import { runStart } from "./PreflightScreen";

/** Marker for "the master page could not be read", turned into a friendly message below. */
const MASTER_UNREADABLE = "master page unreadable";

/** Runs the approved plan output by output, then shows the run summary. */
export function RunScreen() {
    const flow = useFlow();
    const { sandbox } = useAddOn();
    const { run, outputs } = flow;
    const job = useJob<void>();
    const [label, setLabel] = useState("Starting...");
    const [notice, setNotice] = useState<{ kind: "info" | "error" | "offline"; text: string } | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    // Cancel is honoured between pages: the page being built in the sandbox always finishes.
    const [stopping, setStopping] = useState(false);
    const inFlight = useRef<string | null>(null);
    const outputsRef = useRef(outputs);
    outputsRef.current = outputs;

    const execute = useCallback(
        (keys: string[]) => {
            if (!run || !keys.length) return;
            setNotice(null);
            setStopping(false);
            inFlight.current = null;
            const before = new Set(outputsRef.current.filter(o => o.page_id).map(o => o.output_key));
            void job.run(async (signal, setProgress) => {
                const master = await sandbox.readMaster(run.master_page_id).catch(error => {
                    console.error("[FlowForge] reading the master page failed", error);
                    throw new Error(MASTER_UNREADABLE);
                });
                setProgress(0);
                const outcome = await executeRun(sandbox, run, master, keys, outputsRef.current, {
                    signal,
                    onProgress: (done, total, text) => {
                        inFlight.current = done < total ? text : null;
                        setProgress(total ? done / total : null);
                        setLabel(done < total ? `Creating page ${done + 1} of ${total}: ${text}` : "Finishing...");
                    },
                    onOutput: output => flow.setOutputs(list => list.map(o => (o.output_key === output.output_key ? output : o)))
                });
                flow.setRun(outcome.run ?? run, outcome.outputs);
                setStopping(false);
                inFlight.current = null;
                if (outcome.stoppedOffline) {
                    setNotice({ kind: "offline", text: "The connection dropped, so the run paused. Pages already created stay. It continues when you're back online, or click Retry failed." });
                } else if (outcome.cancelled) {
                    const created = outcome.outputs.filter(o => o.page_id && !before.has(o.output_key)).map(o => o.page_name || o.name);
                    setNotice({ kind: "info", text: cancelledMessage(created) });
                }
            });
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [run, sandbox, job.run]
    );

    // Start once, right after Preflight created the run.
    useEffect(() => {
        if (run && runStart.runId === run.run_id) {
            runStart.runId = null;
            execute(run.outputs.map(o => o.output_key));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [run?.run_id]);

    useEffect(() => {
        if (job.status === "error") {
            setStopping(false);
            setNotice({
                kind: "error",
                text:
                    job.error?.includes(MASTER_UNREADABLE)
                        ? "The run stopped: the master page could not be read. Open the document that holds it and click Retry failed."
                        : job.error ?? "The run stopped."
            });
        }
    }, [job.status, job.error]);

    if (!run) {
        return (
            <AppShell title="Run summary" onBack={flow.back}>
                <EmptyState title="No run selected" description="Run a plan, or open a past run from History." action={{ label: "Back", onClick: flow.back }} />
            </AppShell>
        );
    }

    const running = job.status === "running" || stopping;
    const cancel = () => {
        if (stopping) return;
        setStopping(true);
        setNotice({ kind: "info", text: stoppingMessage(inFlight.current) });
        job.cancel();
    };
    const retryKeys = retryableKeys(outputs);
    const counts = outputs.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o.status]: (acc[o.status] ?? 0) + 1 }), {});
    const runStatus = running ? "running" : run.status === "running" ? run.status : aggregateStatus(outputs.map(o => o.status));

    const goTo = async (o: RunOutput) => {
        if (!o.page_id) return;
        const res = await sandbox.goToPage(o.page_id).catch(() => ({ ok: false }));
        if (!res.ok) setNotice({ kind: "error", text: `The page "${o.name}" is no longer in this document.` });
    };

    const decide = async (output: UiOutput, suggestion: Suggestion, apply: boolean) => {
        const update = (patch: Partial<Suggestion>, out: Partial<UiOutput> = {}) =>
            flow.setOutputs(list =>
                list.map(o =>
                    o.output_key === output.output_key
                        ? { ...o, ...out, suggestions: o.suggestions.map(s => (s.nodeId === suggestion.nodeId ? { ...s, ...patch } : s)) }
                        : o
                )
            );
        if (!apply) {
            update({ state: "kept" });
            return;
        }
        if (!output.page_id) return;
        setBusy(suggestion.nodeId);
        try {
            const res = await sandbox.applyText({ pageId: output.page_id, nodeId: suggestion.nodeId, text: suggestion.shorter });
            if (!res.ok) {
                update({ state: "failed" });
                setNotice({ kind: "error", text: res.reason ?? "The shorter text could not be applied." });
                return;
            }
            // Update this role's size note: gone when the shorter text fits at a good size, otherwise the new size.
            const start = roleLabelStart(suggestion.role);
            let handled = false;
            const reasons: Reason[] = output.reasons.flatMap(r => {
                if (handled || r.code !== "text_overflow" || !r.message.toLowerCase().startsWith(start)) return [r];
                handled = true;
                if (res.fits) return [];
                return [{ ...r, message: r.message.replace(/\d+%/, `${res.fontPct ?? 100}%`) }];
            });
            const status = output.status === "needs_review" && res.fits && !reasons.length ? "complete" : output.status;
            const reported = await flowforge.runs
                .result(run.run_id, output.output_key, {
                    idempotency_key: output.idempotency_key,
                    status: status === "pending" || status === "running" ? "needs_review" : status,
                    page_id: output.page_id,
                    page_name: output.page_name,
                    reasons,
                    steps: output.steps
                })
                .catch(() => null);
            // The text is on the page either way, so it counts as applied even when it had to stay small.
            update({ state: "applied" }, { reasons, status: reported?.output.status ?? status });
            setNotice({
                kind: "info",
                text: res.fits
                    ? `Shorter text applied to "${output.page_name || output.name}".`
                    : `Shorter text applied to "${output.page_name || output.name}" at ${res.fontPct ?? "a reduced"}${res.fontPct ? "%" : ""} size. Check that it's easy to read.`
            });
        } catch (error) {
            update({ state: "failed" });
            setNotice({ kind: "error", text: errorMessage(error) });
        } finally {
            setBusy(null);
        }
    };

    return (
        <AppShell
            title={running ? "Creating pages" : "Run summary"}
            onBack={() => (running ? cancel() : flow.back())}
            onReconnect={notice?.kind === "offline" ? () => execute(retryableKeys(outputsRef.current)) : undefined}
            footer={
                running ? undefined : (
                    <div className="ff-footer-row">
                        {retryKeys.length ? (
                            <Button variant="secondary" treatment="outline" onClick={() => execute(retryKeys)}>
                                Retry failed
                            </Button>
                        ) : null}
                        <Button
                            variant="accent"
                            onClick={() => {
                                flow.setRun(null, []);
                                flow.go("compose");
                            }}
                        >
                            Done
                        </Button>
                    </div>
                )
            }
        >
            {job.status === "running" ? <JobProgress label={label} progress={job.progress} onCancel={cancel} /> : null}
            {notice ? (
                <StatusBanner
                    kind={notice.kind}
                    message={notice.text}
                    onDismiss={() => setNotice(null)}
                    onRetry={notice.kind !== "info" && retryKeys.length ? () => execute(retryKeys) : undefined}
                    retryLabel="Retry failed"
                />
            ) : null}
            <section className="ff-card ff-summary" aria-label="Run status">
                <div className="ff-summary__row">
                    <span className="ff-card__eyebrow">Run {run.run_id.replace(/^run_/, "")}</span>
                    <StatusBadge status={runStatus} />
                </div>
                <div className="ff-summary__counts">
                    {(["complete", "needs_review", "partial", "failed", "pending"] as const)
                        .filter(s => counts[s])
                        .map(s => (
                            <span key={s}>
                                <strong>{counts[s]}</strong> {statusLabel(s).toLowerCase()}
                            </span>
                        ))}
                </div>
                <span className="ff-dim">The master page was not changed.</span>
            </section>
            <ul className="ff-outputs">
                {outputs.map(o => (
                    <li key={o.output_key} className={`ff-output ff-output--${o.status}`}>
                        <button type="button" className="ff-output__head" onClick={() => goTo(o)} disabled={!o.page_id} title={o.page_id ? "Go to page" : undefined}>
                            <span className="ff-output__name ff-ellipsis">{o.page_name || o.name}</span>
                            <StatusBadge status={o.status} />
                        </button>
                        <div className="ff-dim">
                            {localeName(o.locale)} · {o.format ? `${o.format.name} ${o.format.width} x ${o.format.height}` : "same size"}
                            {o.page_id ? (
                                <>
                                    {" · "}
                                    <button type="button" className="ff-textlink" onClick={() => goTo(o)} aria-label={`Go to page ${o.page_name || o.name}`}>
                                        Go to page
                                    </button>
                                </>
                            ) : null}
                        </div>
                        {o.reasons.length ? (
                            <ul className="ff-reasons">
                                {o.reasons.slice(0, 6).map((r, i) => (
                                    <li key={`${r.code}-${i}`}>{r.message}</li>
                                ))}
                            </ul>
                        ) : null}
                        {o.suggestions
                            .filter(s => s.state !== "applied")
                            .map(s => (
                                <div key={s.nodeId} className="ff-suggestion">
                                    <div className="ff-card__eyebrow">Shorter text suggested ({s.role})</div>
                                    <p className="ff-suggestion__text">{s.shorter}</p>
                                    {!s.fits ? <p className="ff-dim">May still be slightly long.</p> : null}
                                    {s.state === "pending" ? (
                                        <div className="ff-inline-actions">
                                            <ActionButton size="s" disabled={busy === s.nodeId} onClick={() => decide(o, s, true)}>
                                                Use shorter text
                                            </ActionButton>
                                            <ActionButton quiet size="s" onClick={() => decide(o, s, false)}>
                                                Keep for review
                                            </ActionButton>
                                        </div>
                                    ) : (
                                        <p className="ff-dim">{s.state === "kept" ? "Kept for review." : "Could not apply."}</p>
                                    )}
                                </div>
                            ))}
                    </li>
                ))}
            </ul>
            <AiNotice />
        </AppShell>
    );
}

function roleLabelStart(role: string): string {
    return ({ headline: "headline", cta: "call to action", body: "body", legal: "legal", other: "other text" } as Record<string, string>)[role] ?? role;
}
