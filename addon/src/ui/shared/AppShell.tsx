import { ActionButton } from "@swc-react/action-button";
import { Link } from "@swc-react/link";
import React from "react";
import { ADDON_NAME, HELP_URL } from "../config";
import { OfflineBanner } from "./StatusBanner";

export interface AppShellProps {
    /** Screen title under the header. Optional. */
    title?: string;
    /** When set, shows a Back button in the header. Every flow beyond the first screen needs one. */
    onBack?: () => void;
    /** Called when the connection comes back after being offline (retry failed work here). */
    onReconnect?: () => void;
    /** Sticky footer content, e.g. the primary action. */
    footer?: React.ReactNode;
    children: React.ReactNode;
}

const BackIcon = () => (
    <span slot="icon" style={{ display: "inline-flex" }}>
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
            <path d="M11.5 3.5 6 9l5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
    </span>
);

/** Panel frame: header (add-on name, help link, optional Back), offline banner, scrollable content, footer. */
export function AppShell({ title, onBack, onReconnect, footer, children }: AppShellProps) {
    return (
        <div className="shell">
            <header className="shell__header">
                {onBack ? (
                    <ActionButton quiet size="s" onClick={onBack} label="Back">
                        <BackIcon />
                        Back
                    </ActionButton>
                ) : (
                    <span className="shell__name">{ADDON_NAME}</span>
                )}
                <Link href={HELP_URL} target="_blank" rel="noopener noreferrer" quiet className="shell__help">
                    Help
                </Link>
            </header>
            <OfflineBanner onReconnect={onReconnect} />
            <main className="shell__content">
                {title ? <h2 className="shell__title">{title}</h2> : null}
                {children}
            </main>
            {footer ? <footer className="shell__footer">{footer}</footer> : null}
        </div>
    );
}
