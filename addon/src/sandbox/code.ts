import addOnSandboxSdk from "add-on-sdk-document-sandbox";
import { editor, fonts } from "express-document-sdk";
import type { DocumentSandboxApi, MasterContext } from "../models/DocumentSandboxApi";
import { findPage, readPage } from "./doc";
import { applyText, generateOutput, goToPage, retirePage } from "./generate";

// The document sandbox runs in a restricted JS runtime (no DOM, no fetch, no timers).
// Network work (planning, translation) happens in the panel; results are passed in here and applied
// synchronously. See src/sandbox/generate.ts for the Large Document Support rules this follows.

const { runtime } = addOnSandboxSdk.instance;

async function readMaster(pageId?: string): Promise<MasterContext> {
    const current = editor.context.currentPage;
    if (!pageId || pageId === current.id) return readPage(current);
    const page = findPage(pageId);
    if (!page) throw new Error("The master page is no longer in this document.");
    let context: MasterContext | null = null;
    await editor.documentRoot.pages.visitPages([page], active => {
        context = readPage(active);
    });
    if (!context) throw new Error("The master page could not be read.");
    return context;
}

async function checkFonts(postscriptNames: string[]) {
    const out: { postscriptName: string; available: boolean }[] = [];
    for (const name of [...new Set(postscriptNames)].slice(0, 50)) {
        try {
            const font = await fonts.fromPostscriptName(name);
            out.push({ postscriptName: name, available: !!font && font.availableForEditing });
        } catch {
            out.push({ postscriptName: name, available: false });
        }
    }
    return out;
}

const sandboxApi: DocumentSandboxApi = {
    readMaster,
    checkFonts,
    listPages: async () =>
        editor.documentRoot.pages.toArray().map(p => ({
            id: p.id,
            name: p.name ?? "",
            width: p.width,
            height: p.height,
            outputKey: p.addOnData.getItem("ff:out") ?? null
        })),
    generateOutput,
    applyText,
    retirePage,
    goToPage
};

runtime.exposeApi(sandboxApi);
