import { Button } from "@swc-react/button";
import { ProgressBar } from "@swc-react/progress-bar";
import React from "react";

export interface JobProgressProps {
    /** What is happening, e.g. "Generating ideas...". */
    label: string;
    /** 0..1 for determinate progress; null/undefined shows an indeterminate bar. */
    progress?: number | null;
    /** Aborts the request (see useJob().cancel). Required: every long job must be cancellable. */
    onCancel: () => void;
}

/** Progress bar with Cancel for long jobs and renditions. */
export function JobProgress({ label, progress, onCancel }: JobProgressProps) {
    const determinate = typeof progress === "number";
    return (
        <div className="job" aria-live="polite">
            <ProgressBar
                label={label}
                indeterminate={!determinate}
                progress={determinate ? Math.round(Math.min(Math.max(progress, 0), 1) * 100) : 0}
                className="job__bar"
            />
            <div className="job__row">
                <span className="job__hint">You can keep working in Adobe Express.</span>
                <Button size="s" variant="secondary" treatment="outline" onClick={onCancel}>
                    Cancel
                </Button>
            </div>
        </div>
    );
}

/** Shown after the user cancels. Explains that server-side work may still complete. */
export function JobCancelledNote({ onDismiss }: { onDismiss?: () => void }) {
    return (
        <div className="job job--cancelled" role="status">
            <p className="job__hint">
                Cancelled. Work that already reached our server may still finish, but nothing will be added to your
                document.
            </p>
            {onDismiss ? (
                <Button size="s" variant="secondary" treatment="outline" onClick={onDismiss}>
                    OK
                </Button>
            ) : null}
        </div>
    );
}
