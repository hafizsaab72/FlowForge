// Keeps panel text and images from being copied or dragged out of the add-on onto the Adobe Express
// canvas (marketplace review requirement). Text the user types into a field can still be selected,
// copied and pasted inside the panel. CSS in shared.css makes the panel text non-selectable; this is
// the second layer for keyboard copy, the context menu and drag-and-drop.

/** True when the event comes from an editable field (input, textarea or contenteditable). */
export function isEditable(target: EventTarget | null): boolean {
    let el = target as (Element & { isContentEditable?: boolean }) | null;
    // Events from inside Spectrum components are retargeted to the host; walk up to be safe.
    while (el && el.nodeType === 1) {
        const tag = el.tagName.toLowerCase();
        if (tag === "input" || tag === "textarea" || el.isContentEditable) return true;
        el = el.parentElement;
    }
    return false;
}

/** Copy and cut are allowed only from an editable field. Returns true when the event was blocked. */
export function blockCopy(event: Pick<ClipboardEvent, "preventDefault"> & { target: EventTarget | null }, doc: Pick<Document, "activeElement">): boolean {
    if (isEditable(event.target) || isEditable(doc.activeElement)) return false;
    event.preventDefault();
    return true;
}

/** Nothing in the panel is meant to be dragged, so every drag is cancelled. */
export function blockDrag(event: Pick<DragEvent, "preventDefault">): true {
    event.preventDefault();
    return true;
}

export function installCopyGuard(doc: Document = document): () => void {
    const onCopy = (e: ClipboardEvent) => void blockCopy(e, doc);
    const onDrag = (e: DragEvent) => void blockDrag(e);
    doc.addEventListener("copy", onCopy, true);
    doc.addEventListener("cut", onCopy, true);
    doc.addEventListener("dragstart", onDrag, true);
    return () => {
        doc.removeEventListener("copy", onCopy, true);
        doc.removeEventListener("cut", onCopy, true);
        doc.removeEventListener("dragstart", onDrag, true);
    };
}
