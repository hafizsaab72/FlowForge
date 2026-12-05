import { Button } from "@swc-react/button";
import React, { useEffect, useState } from "react";
import { useOnline } from "../lib/useOnline";

export type StatusKind = "error" | "info" | "success" | "offline";

export interface StatusBannerProps {
    kind: StatusKind;
    message: string;
    /** Shows a Retry button. */
    onRetry?: () => void;
    retryLabel?: string;
    /** Shows a Dismiss button. */
    onDismiss?: () => void;
}

const ICONS: Record<StatusKind, string> = { error: "!", info: "i", success: "✓", offline: "✕" };

/** In-panel message. Use this instead of dialogs/alerts for errors, info and offline state. */
export function StatusBanner({ kind, message, onRetry, retryLabel = "Retry", onDismiss }: StatusBannerProps) {
    return (
        <div className={`banner banner--${kind}`} role={kind === "error" || kind === "offline" ? "alert" : "status"}>
            <span className="banner__icon" aria-hidden="true">
                {ICONS[kind]}
            </span>
            <p className="banner__message">{message}</p>
            {onRetry || onDismiss ? (
                <div className="banner__actions">
                    {onRetry ? (
                        <Button size="s" variant="secondary" treatment="outline" onClick={onRetry}>
                            {retryLabel}
                        </Button>
                    ) : null}
                    {onDismiss ? (
                        <Button size="s" variant="secondary" treatment="outline" onClick={onDismiss}>
                            Dismiss
                        </Button>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

/**
 * Shows an offline banner while navigator is offline, and a short "back online" note after
 * reconnecting. `onReconnect` lets the screen retry whatever failed.
 */
export function OfflineBanner({ onReconnect }: { onReconnect?: () => void }) {
    const [justReconnected, setJustReconnected] = useState(false);
    const online = useOnline(() => {
        setJustReconnected(true);
        onReconnect?.();
    });

    useEffect(() => {
        if (!justReconnected) return;
        const timer = setTimeout(() => setJustReconnected(false), 4000);
        return () => clearTimeout(timer);
    }, [justReconnected]);

    if (!online) {
        return (
            <StatusBanner
                kind="offline"
                message="You're offline. Your work is safe; we'll pick up again when the connection is back."
            />
        );
    }
    if (justReconnected) {
        return <StatusBanner kind="success" message="You're back online." onDismiss={() => setJustReconnected(false)} />;
    }
    return null;
}
