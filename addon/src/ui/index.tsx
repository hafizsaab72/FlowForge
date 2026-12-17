import addOnUISdk, { RuntimeType } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import React from "react";
import { createRoot } from "react-dom/client";
import type { DocumentSandboxApi } from "../models/DocumentSandboxApi";
import App from "./components/App";
import { setUserIdProvider } from "./lib/api";
import { getUserId } from "./lib/identity";
import { installCopyGuard } from "./lib/noCopy";
import { AddOnProvider } from "./lib/sdk";

// Panel text and images must not be copied or dragged onto the canvas.
installCopyGuard();

addOnUISdk.ready.then(async () => {
    const { runtime } = addOnUISdk.instance;
    if (!runtime.apiProxy) {
        throw new Error("Document sandbox proxy is not available.");
    }
    // Proxy to the APIs exposed by src/sandbox/code.ts (every call returns a Promise).
    const sandbox = (await runtime.apiProxy<DocumentSandboxApi>(
        RuntimeType.documentSandbox
    )) as unknown as DocumentSandboxApi;

    setUserIdProvider(() => getUserId(addOnUISdk));

    const container = document.getElementById("root");
    if (!container) throw new Error("#root element missing from index.html");
    createRoot(container).render(
        <AddOnProvider value={{ sdk: addOnUISdk, sandbox }}>
            <App />
        </AddOnProvider>
    );
});
