import type { AddOnSdk } from "./sdk";

const FALLBACK_KEY = "identity.fallback-id";

let cached: Promise<string> | null = null;

function randomId(): string {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Random per-install ID kept in clientStorage, used only if identity() is unavailable. */
async function fallbackId(sdk: AddOnSdk): Promise<string> {
    const storage = sdk.instance.clientStorage;
    try {
        const existing = await storage.getItem(FALLBACK_KEY);
        if (typeof existing === "string" && existing) return existing;
    } catch {
        // Storage unavailable: fall through to a session-only ID.
    }
    const id = `local-${randomId()}`;
    try {
        await storage.setItem(FALLBACK_KEY, id);
    } catch {
        // Session-only ID; quota counting will reset with the session.
    }
    return id;
}

/**
 * Returns the current user's ID for the X-User-Id header.
 * Uses `currentUser.identity().userId`. Never call `currentUser.userId()`: it is deprecated and
 * throws for new submissions. If identity() fails (older host, API still marked experimental in
 * the SDK types), falls back to a random per-install ID persisted in clientStorage.
 * The result is cached for the session.
 */
export function getUserId(sdk: AddOnSdk): Promise<string> {
    if (!cached) {
        cached = (async () => {
            try {
                const identity = await sdk.app.currentUser.identity();
                if (identity?.userId) return identity.userId;
            } catch (error) {
                console.warn("currentUser.identity() unavailable, using a per-install ID.", error);
            }
            return fallbackId(sdk);
        })();
    }
    return cached;
}
