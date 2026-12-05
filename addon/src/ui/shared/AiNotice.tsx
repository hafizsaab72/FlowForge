import { Link } from "@swc-react/link";
import React from "react";
import { HELP_URL } from "../config";

export interface AiNoticeProps {
    /** "text" adds the accuracy reminder required for AI-generated text. */
    variant?: "text" | "image";
    compact?: boolean;
}

/** Generative AI disclosure. Show it wherever AI output is generated or displayed. */
export function AiNotice({ variant = "text", compact = false }: AiNoticeProps) {
    return (
        <aside className={`ai-notice${compact ? " ai-notice--compact" : ""}`} aria-label="Generative AI notice">
            <span className="ai-notice__badge">AI</span>
            <p className="ai-notice__text">
                This add-on uses generative AI.{" "}
                {variant === "text" ? "AI-generated text may be inaccurate — please review. " : "Please review results before using them. "}
                <Link href={HELP_URL} target="_blank" rel="noopener noreferrer" quiet>
                    Learn more
                </Link>
            </p>
        </aside>
    );
}
