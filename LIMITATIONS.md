# Known limitations

What FlowForge 1.0 does not do, or does differently from the original product description, and why.

## Languages

- **Latin-script languages only:** Spanish, French, German, Italian, Portuguese and Dutch.
  - Requests for other languages are rejected with a reason in the plan. Examples: Japanese, Arabic, Russian, Polish.
  - **Why:** many template fonts lack the glyphs for non-Latin scripts. The Document API cannot substitute fonts per glyph, and the user may not be entitled to a font that has them (`fonts.fromPostscriptName` returns `undefined`).
  - Without the glyphs, translated text would render as missing characters, and the panel cannot detect that.
- **Translation quality is not guaranteed.**
  - Output is a machine draft. It is marked as possibly inaccurate wherever it appears.
  - Tone is a hint to the model, not a guarantee.

## Document elements

- **Supported and adapted:**
  - text boxes (auto width and auto height)
  - rectangles, ellipses, paths and prepackaged shapes
  - images in media containers
  - groups, masked groups and grid layouts (resized as one element)
- **Copied unchanged and flagged:** these are not translated or fitted, and preflight lists them.
  - **Text on a path and circular text** (magicFit / circular layouts). These layouts are read-only in the API.
  - **Unknown node types.**
  - **Deeply nested groups**, which may need a manual fix.
- **Linked (threaded) text frames are translated, but fit is not measured.**
  - They clip overflow, and the only API that reports visible text (`visibleRanges`) is experimental.
  - The output is marked *Needs review* instead.
- **Fonts the user cannot edit with:**
  - When text uses such a font (`hasUnavailableFonts()`), every text edit throws.
  - Those boxes keep the original text and are flagged. Preflight warns before the run.
- **Strokes and gradient fills are not recoloured.** Palette mapping covers solid fills, solid-colour shapes, text colours and the artboard background.
- **"Keep unchanged" (locked elements) protects colours only.**
  - Locked elements still move and scale with the new format, because a fixed-size logo would fall outside smaller canvases.
  - Elements locked in Adobe Express are always skipped by the palette step.
- **No platform safe zones.** Story and feed safe areas are not modelled. Layout uses uniform scaling plus a page margin.

## Layout and fit

- **Custom sizes are limited to 100 to 8000 px per side, with an aspect ratio up to 8:1.** Adobe Express does not publish its page size limits (`MIN_PAGE_DIMENSION`/`MAX_PAGE_DIMENSION` are undocumented), so these bounds are not verified against it. If Adobe Express refuses a size, that output is marked Partial with the reason.
- **Re-layout is rule-based.** Full-bleed backgrounds cover the new canvas. Everything else keeps its composition: one uniform scale for the whole design, centred, with edge artwork kept on its edge. There is no general constraint solver, so a wide format made from a tall master has empty space at the sides.
- **How text is fitted.**
  - A new page is built in its own `visitPages` call. Right after `cloneInPlace()` Adobe Express measures the copy's text at 72 ppi, so on print pages every text box would look too small (verified in Adobe Express on an A4 page at 300 ppi).
  - Text may use the free space around it, but never the space of other text or shapes. One-line text and two-line titles first try a slightly smaller size (down to 75%), then more lines, then shrinking to your minimum.
  - If that is not enough, text goes below the minimum instead of overlapping, and the output is marked *Needs review*.
- **"Minimum text size" is relative to the size after format adaptation.** It is not relative to the master's original size.
- **Shorter-text suggestions are shown only in the current run summary.**
  - They are not stored on the server, because that would mean storing page text.
  - Reopening a run from History shows its status and reasons, but not the old suggestions.

## Runs

- **Outputs are created one at a time.**
  - The original description mentions bounded concurrency across variants.
  - The document sandbox has no timers or threads, and Large Document Support allows only one active page edit at a time. Sequential execution keeps every edit in one synchronous block.
- **Cancel takes effect between pages.** A page being built finishes, and pages already created stay. There is no automatic rollback: `visitPages` has none, and removing pages is not guaranteed by the API.
- **Retry removes the old page or renames it.**
  - Retrying a partial output first tries to remove the earlier page.
  - If Adobe Express does not allow that, the page is renamed "(replaced)" and a fresh page is created.
- **Undo granularity is not controlled.** There is no stable transaction API, so one page may take several undo steps.
- **The 99-page cap is enforced.** Preflight blocks a run that would exceed it.

## Product scope (deferred to "Next" or later)

- **No automatic publishing, posting, scheduling or media buying.** FlowForge creates pages in your document. Exporting and posting use the normal Adobe Express tools. This matches the product boundary: document generation and review only.
- **CSV/JSON data-driven personalisation:** deferred to "Next".
- **A/B creative variants** (alternative headlines, offers or calls to action): deferred to "Next".
- **Triggered content operations** (CMS or workflow events): later stage.
- **Teams and enterprise:** deferred to the team tiers.
  - Not built: Enterprise SSO, shared workspaces, locked organisation pipelines, role controls, audit webhooks.
  - Pipelines are per user, with a version number for each save. There is no sharing or ownership transfer.
- **No paid tiers.** FlowForge is free, with a daily request limit per user (`DAILY_QUOTA`).
- **No visual verification of outputs.** Per-element renditions (`VisualNode.createRendition`) are experimental. Run summaries rely on the geometric checks above.

## Platform

- Desktop browsers only.
- An internet connection is required for planning and translation. If the connection drops, the run pauses and continues by itself when the connection is back (or with **Retry failed**).
- AI-generated text may be inaccurate. Review every page before you publish it.
