import React from "react";
import type { Issue, OutputStatus, RunStatus } from "../../models/pipeline";

const STATUS_LABELS: Record<OutputStatus | RunStatus, string> = {
    pending: "Not started",
    running: "In progress",
    complete: "Complete",
    partial: "Partial",
    failed: "Failed",
    needs_review: "Needs review"
};

export function statusLabel(status: OutputStatus | RunStatus): string {
    return STATUS_LABELS[status] ?? status;
}

export function StatusBadge({ status }: { status: OutputStatus | RunStatus }) {
    return <span className={`ff-badge ff-badge--${status}`}>{statusLabel(status)}</span>;
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: string; children: React.ReactNode; htmlFor?: string }) {
    return (
        <div className="ff-field">
            <label className="ff-field__label" htmlFor={htmlFor}>
                {label}
            </label>
            {children}
            {hint ? <span className="ff-field__hint">{hint}</span> : null}
        </div>
    );
}

export function Swatch({ hex }: { hex: string }) {
    return <span className="ff-swatch" style={{ backgroundColor: hex }} aria-hidden="true" />;
}

export function IssueList({ issues }: { issues: Issue[] }) {
    if (!issues.length) return null;
    return (
        <ul className="ff-issues">
            {issues.map((issue, i) => (
                <li key={`${issue.code}-${i}`} className={`ff-issue ff-issue--${issue.severity}`}>
                    <span className="ff-issue__mark" aria-hidden="true">
                        {issue.severity === "error" ? "!" : "i"}
                    </span>
                    <span>{issue.message}</span>
                </li>
            ))}
        </ul>
    );
}

export function CheckRow({ state, title, detail }: { state: "pass" | "warn" | "fail" | "pending"; title: string; detail?: string }) {
    const mark = { pass: "✓", warn: "!", fail: "✕", pending: "…" }[state];
    return (
        <li className={`ff-check ff-check--${state}`}>
            <span className="ff-check__mark" aria-hidden="true">
                {mark}
            </span>
            <div>
                <div className="ff-check__title">{title}</div>
                {detail ? <div className="ff-check__detail">{detail}</div> : null}
            </div>
        </li>
    );
}

/** FlowForge mark: three offset cards (master to variants) in teal. */
export function BrandMark() {
    return (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
            <rect x="1.5" y="5.5" width="9" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <rect x="5.5" y="3.5" width="9" height="11" rx="2" fill="#2DD4A7" opacity="0.55" />
            <rect x="9.5" y="1.5" width="9" height="11" rx="2" fill="#2DD4A7" />
        </svg>
    );
}
