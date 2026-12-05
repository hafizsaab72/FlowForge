import React, { createContext, useContext } from "react";
import type addOnUISdk from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import type { DocumentSandboxApi } from "../../models/DocumentSandboxApi";

/** The Adobe Express UI SDK object (the real one in Express, a mock in the QA harness). */
export type AddOnSdk = typeof addOnUISdk;

export interface AddOnContextValue {
    sdk: AddOnSdk;
    /** Proxy to the document sandbox API exposed in src/sandbox/code.ts. */
    sandbox: DocumentSandboxApi;
}

const AddOnContext = createContext<AddOnContextValue | null>(null);

export function AddOnProvider({ value, children }: { value: AddOnContextValue; children: React.ReactNode }) {
    return <AddOnContext.Provider value={value}>{children}</AddOnContext.Provider>;
}

/** Access the SDK and sandbox proxy from any component under <AddOnProvider>. */
export function useAddOn(): AddOnContextValue {
    const value = useContext(AddOnContext);
    if (!value) {
        throw new Error("useAddOn must be used inside <AddOnProvider>.");
    }
    return value;
}
