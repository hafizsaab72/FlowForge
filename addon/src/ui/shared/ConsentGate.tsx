import { Button } from "@swc-react/button";
import { Link } from "@swc-react/link";
import { ProgressCircle } from "@swc-react/progress-circle";
import React, { useCallback, useEffect, useState } from "react";
import { CONSENT_KEY, PRIVACY_URL } from "../config";
import { useAddOn } from "../lib/sdk";
import { EmptyState } from "./EmptyState";

export type ConsentStatus = "loading" | "needed" | "granted" | "declined";

interface StoredConsent {
    granted: true;
    at: string;
}

// Every useConsent() instance with the same key hears grant/revoke, so a footer outside the gate stays in sync.
const consentListeners = new Set<(key: string, status: ConsentStatus) => void>();
const broadcast = (key: string, status: ConsentStatus) => consentListeners.forEach(listener => listener(key, status));

/** Reads/writes consent in the add-on's clientStorage (per user, per add-on). */
export function useConsent(key: string = CONSENT_KEY) {
    const { sdk } = useAddOn();
    const storage = sdk.instance.clientStorage;
    const [status, setStatus] = useState<ConsentStatus>("loading");

    useEffect(() => {
        const listener = (changedKey: string, next: ConsentStatus) => changedKey === key && setStatus(next);
        consentListeners.add(listener);
        return () => {
            consentListeners.delete(listener);
        };
    }, [key]);

    useEffect(() => {
        let active = true;
        storage
            .getItem(key)
            .then(value => {
                if (active) setStatus((value as StoredConsent | undefined)?.granted ? "granted" : "needed");
            })
            .catch(() => active && setStatus("needed"));
        return () => {
            active = false;
        };
    }, [storage, key]);

    const grant = useCallback(async () => {
        const value: StoredConsent = { granted: true, at: new Date().toISOString() };
        broadcast(key, "granted");
        try {
            await storage.setItem(key, value);
        } catch {
            // Storage can fail (quota, private mode). Consent still applies for this session.
        }
    }, [storage, key]);

    const decline = useCallback(() => setStatus("declined"), []);
    const askAgain = useCallback(() => setStatus("needed"), []);

    const revoke = useCallback(async () => {
        broadcast(key, "needed");
        try {
            await storage.removeItem(key);
        } catch {
            // Ignore: the in-memory status already reflects the change.
        }
    }, [storage, key]);

    return { status, grant, decline, askAgain, revoke };
}

export interface ConsentGateProps {
    /** Why content is sent, e.g. "generate captions for your design". */
    purpose: string;
    /** Exactly what leaves Adobe Express, e.g. ["A PNG image of the current page", "The text you type"]. */
    items: string[];
    /** Where it goes and how long it is kept. Write it per add-on; it must match the privacy policy. */
    retention: string;
    /** Storage key; bump the version when `items` changes. */
    consentKey?: string;
    children: React.ReactNode;
}

/**
 * Asks for explicit consent before any document content is sent to the server.
 * Renders children only once consent is granted; remembers the choice in clientStorage.
 */
export function ConsentGate({ purpose, items, retention, consentKey = CONSENT_KEY, children }: ConsentGateProps) {
    const { status, grant, decline, askAgain } = useConsent(consentKey);

    if (status === "loading") {
        return (
            <div className="center">
                <ProgressCircle indeterminate size="s" label="Loading" />
            </div>
        );
    }

    if (status === "granted") {
        return <>{children}</>;
    }

    if (status === "declined") {
        return (
            <EmptyState
                title="Nothing was sent"
                description={`To ${purpose}, this add-on needs your permission to send content to our server. You can change your mind at any time.`}
                action={{ label: "Review permission", onClick: askAgain }}
            />
        );
    }

    return (
        <section className="consent" aria-labelledby="consent-title">
            <h3 id="consent-title" className="consent__title">
                Before you start
            </h3>
            <p className="consent__text">To {purpose}, this add-on sends the following to our server:</p>
            <ul className="consent__list">
                {items.map(item => (
                    <li key={item}>{item}</li>
                ))}
            </ul>
            <p className="consent__text">{retention}</p>
            <p className="consent__text">
                <Link href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">
                    Privacy policy
                </Link>
            </p>
            <div className="consent__actions">
                <Button variant="secondary" treatment="outline" onClick={decline}>
                    Not now
                </Button>
                <Button variant="accent" onClick={grant}>
                    Allow and continue
                </Button>
            </div>
        </section>
    );
}
