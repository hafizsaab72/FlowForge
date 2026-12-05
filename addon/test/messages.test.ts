import { describe, expect, it } from "vitest";
import { cancelledMessage, stoppingMessage } from "../src/ui/lib/messages";

describe("cancel messages", () => {
    it("names the page that is still being created", () => {
        expect(stoppingMessage("campaign-fr-story")).toContain('"campaign-fr-story" is already being created');
        expect(stoppingMessage(null)).toBe("Stopping. Nothing more will be added.");
    });

    it("says exactly what was created before the run stopped", () => {
        expect(cancelledMessage([])).toBe("Cancelled before any page was created. Nothing was added to your document.");
        expect(cancelledMessage(["a"])).toBe('Cancelled. 1 page was created before the run stopped and stays in your document: "a". Nothing else was added.');
        const many = cancelledMessage(["a", "b", "c", "d", "e"]);
        expect(many).toContain("5 pages were created");
        expect(many).toContain('"a", "b", "c" and 2 more');
    });
});
