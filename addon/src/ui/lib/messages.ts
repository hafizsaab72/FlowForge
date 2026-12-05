// Run messages that must stay accurate (Adobe review rejects Cancel messages that overstate what stopped).
// Pure functions, unit-tested in test/messages.test.ts.

function list(names: string[]): string {
    const shown = names.slice(0, 3).map(n => `"${n}"`);
    const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
    return shown.join(", ") + more;
}

/** Shown right after Cancel is pressed, while the page already being built finishes in Adobe Express. */
export function stoppingMessage(inFlight: string | null): string {
    return inFlight
        ? `Stopping. "${inFlight}" is already being created in Adobe Express and will finish; nothing after it will be added.`
        : "Stopping. Nothing more will be added.";
}

/** Shown when a cancelled run has fully stopped: says exactly which pages were created in this run. */
export function cancelledMessage(createdThisRun: string[]): string {
    if (!createdThisRun.length) return "Cancelled before any page was created. Nothing was added to your document.";
    const n = createdThisRun.length;
    return `Cancelled. ${n} page${n === 1 ? " was" : "s were"} created before the run stopped and ${n === 1 ? "stays" : "stay"} in your document: ${list(createdThisRun)}. Nothing else was added.`;
}
