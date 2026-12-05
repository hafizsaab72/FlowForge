// Per-add-on settings. Every string here is user-facing: say "add-on" (never addon/plugin) and "Adobe Express" in full.

export const ADDON_NAME = "FlowForge";

/** Public help page (docs/help.html on GitHub Pages). Opens in a new tab (needs allow-popups). */
export const HELP_URL = "https://hafizsaab72.github.io/FlowForge/help.html";

/** Privacy policy shown next to the consent request. */
export const PRIVACY_URL = "https://hafizsaab72.github.io/FlowForge/privacy.html";

/** Backend base URL, baked in at build time from the BACKEND_URL env var. */
export const BACKEND_URL: string = __BACKEND_URL__;

export const APP_VERSION: string = __APP_VERSION__;

/**
 * Bump the version suffix whenever what you send to the server changes, so users are asked again.
 */
export const CONSENT_KEY = "consent.flowforge.v1";

/** clientStorage key for the unsent draft (prompt, options, plan). */
export const DRAFT_KEY = "flowforge.draft.v1";

export const SAMPLE_PROMPT =
    "Create Spanish and French versions. Make an Instagram Story and a LinkedIn post for each language. Use the Dark palette.";
