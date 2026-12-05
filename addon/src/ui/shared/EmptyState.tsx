import { Button } from "@swc-react/button";
import React from "react";

export interface EmptyStateProps {
    title: string;
    description?: string;
    action?: { label: string; onClick: () => void };
    /** Optional illustration (inline SVG or <img>). A neutral default is shown when omitted. */
    illustration?: React.ReactNode;
}

const DefaultIllustration = () => (
    <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
        <rect x="10" y="14" width="44" height="36" rx="6" fill="none" stroke="currentColor" strokeWidth="2.5" />
        <circle cx="24" cy="28" r="4" fill="currentColor" />
        <path d="M14 46 28 34l8 7 6-5 8 8" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
    </svg>
);

/** Use instead of a blank area whenever a screen has nothing to show yet. */
export function EmptyState({ title, description, action, illustration }: EmptyStateProps) {
    return (
        <div className="empty">
            <div className="empty__art">{illustration ?? <DefaultIllustration />}</div>
            <h3 className="empty__title">{title}</h3>
            {description ? <p className="empty__text">{description}</p> : null}
            {action ? (
                <Button variant="accent" onClick={action.onClick}>
                    {action.label}
                </Button>
            ) : null}
        </div>
    );
}
