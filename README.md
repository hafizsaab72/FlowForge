# FlowForge

Plan and build campaign variants from a prompt.

FlowForge is an add-on for Adobe Express that turns one approved design into a set of campaign variants. Describe the job in plain language, for example "Spanish and French versions, each as an Instagram Story and a LinkedIn post, in our Dark palette". FlowForge turns that into a typed, step-by-step plan you can review and edit, checks it against your document, and then generates new pages from the master. The master page is never modified.

- Website and help: https://hafizsaab72.github.io/FlowForge/
- Support: mohammedhaffiz10@gmail.com
- Known limitations: [LIMITATIONS.md](LIMITATIONS.md)

## What it does

| Area | What happens | Where |
| --- | --- | --- |
| Prompt and context capture | The panel takes a free-text prompt plus optional languages, formats, palette and tone. The sandbox reads the master page: size, text boxes with inferred roles (headline, body, call to action, legal, other), images, colours and unsupported elements. Planning receives only roles, character counts, sizes and colours, never the page text. | `ComposeScreen`, `sandbox/doc.ts`, `lib/flowforge.ts#planContext` |
| Intent parser | `POST /v1/pipelines/plan` asks the LLM for JSON under a strict schema. The backend normalises and validates every step against a policy: known actions only, dependency order, supported locales (es, fr, de, it, pt, nl; others rejected with a reason), format presets or bounded custom sizes, and an output cap of 99 minus existing pages. Invalid output is retried once with feedback. If it is still invalid (twice), or the provider is down, a deterministic rule-based parser is used. | `backend/app/flowforge/{planner,policy,fallback}.py` |
| Pipeline editor | Ordered step cards with inline parameters. **Move up** / **Move down** are enabled only where dependencies allow, and Fit text and Create outputs show **Fixed position**. Steps can be added or removed. The Preview card shows formats, languages, a sample translated headline and the page count. **Save pipeline** stores a new version per name, per user. **Saved pipelines** → **Open** loads one. | `PlanScreen`, `StepEditors.tsx`, `models/pipeline.ts` |
| Preflight | Checks plan validity and required settings, the page cap, supported elements, fonts available for editing (`fonts.fromPostscriptName` + `availableForEditing`, `hasUnavailableFonts`), protected terms and the glossary, and palette colours found on the master. **Run** stays disabled while any check fails. | `PreflightScreen.tsx#buildChecks`, `sandbox/code.ts#checkFonts` |
| Execution runtime | `POST /v1/runs` stores an immutable snapshot of the approved plan (with its sha256) and one ledger row per output, with idempotency key `run_id:output_key`. Outputs run one at a time, with progress and Cancel: claim → translate (cached per language, with glossary and protected strings enforced by token masking) → one sandbox call that clones the master (`ActivePageNode.cloneInPlace()`), localizes with style preservation, maps palette tokens (skipping locked elements), sets the page size and re-lays out the content (cookbook `adaptPage`), fits text, renames the page and tags it → shorter-text suggestions for overflow → result reported to the ledger. | `lib/runner.ts`, `sandbox/generate.ts`, `backend/app/flowforge/ledger.py` |
| Fit strategy | Applied in order: reflow, adjust box (bounded by page margins, neighbours and any shape behind the text), shrink to `min_font_pct`, offer a shorter AI translation (applied only on **Use shorter text**), otherwise **Needs review**. A false success is never reported. | `models/logic.ts#runFitLadder`, `#growBox` |
| Run summary | Each output is marked Complete, Partial, Failed or Needs review, with reasons. Click an output to go to its page. **Retry failed** is safe: the ledger claim plus the page's own idempotency tag prevent duplicates. **History** lists past runs. | `RunScreen.tsx`, `HistoryScreen.tsx` |
| Glossaries and palettes | Full create, read, update and delete in the backend and UI. A glossary is terms with per-language translations plus a **Never translate** list. A palette is a named set of "Color in master → Use instead" pairs. **Delete my saved data** removes everything stored for the user. | `SettingsScreen.tsx`, `backend/app/routers/{glossaries,palettes,me}.py` |

## Architecture

```
Adobe Express
 ├─ Panel iframe (addon/src/ui)  React + Spectrum Web Components, 320 px, light/dark follow Adobe Express
 │    screens: Compose → Plan (editor) → Preflight → Run/summary · Settings · History
 │    lib/runner.ts  run loop: claim → translate → sandbox.generateOutput → shorten → report
 │    lib/flowforge.ts  typed backend client (X-User-Id = hashed Adobe user id)
 │         │ HTTPS + CORS                         ▲
 │         ▼                                      │ typed proxy (models/DocumentSandboxApi.ts)
 └─ Document sandbox (addon/src/sandbox)          │
      doc.ts       read master: text + roles, colours, unsupported elements (stable APIs only)
      generate.ts  visitPages([master]) → cloneInPlace → localize · theme · adapt · fit · rename
                   (one synchronous block per output, no node refs across awaits)

Backend (backend/, FastAPI, Python 3.12)
 ├─ routers/pipelines.py  /plan (LLM + policy + fallback) · /validate · /catalog · saved pipelines + versions
 ├─ routers/translate.py  /translate (glossary + protected strings) · /translate/shorten
 ├─ routers/glossaries.py, palettes.py   CRUD per user
 ├─ routers/runs.py       run ledger: runs + run_outputs, claim/result/finish, idempotency keys
 ├─ routers/me.py         export / delete everything for the user
 ├─ flowforge/policy.py   schema + policy validation (pure, unit-tested)
 ├─ llm.py                anthropic | openai | gemini | mock (complete_json with strict schemas)
 ├─ safety.py             blocklist + OpenAI moderation + optional classifier, fail closed
 ├─ quota.py · ratelimit.py   daily quota on AI calls · per-minute guards on writes and on the run ledger
 └─ store.py              SQLite or Postgres (SQLAlchemy Core)
```

```
addon/     the add-on (React + TypeScript + document sandbox), harness/ (QA, never packaged), test/ (vitest)
backend/   FastAPI service, tests (pytest), Dockerfile
docs/      GitHub Pages site (home, help, privacy, terms, refund, support)
scripts/   check-package.mjs, check-wording.mjs
```

## Feasibility (risk gates 1-4)

| Gate | Result | How |
| --- | --- | --- |
| 1. Access to the text and geometry the MVP needs | Met, with reduced scope | Text through `fullContent.text` and `characterStyleRanges`, deduplicated per text model. Geometry through `boundsInNode(artboard)`. The tree walk uses the stable `allChildren`; `allDescendants`/`allTextContent` are experimental and not used. Roles are inferred from font size, position, shapes behind the text and wording. Text on a path and circular text (read-only layouts) are left unchanged and flagged. |
| 2. Output pages at target sizes, with content carried across | Met | `ActivePageNode.cloneInPlace()` inside `visitPages([master])` copies the whole page. The master is only read, never changed (no node-level clone on the master). Then `page.width/height`, and a re-layout with `Node.resize` (cover for full-bleed backgrounds, uniform contain-scale otherwise) plus `setPositionInParent`. Groups with masks, grid layouts and unknown nodes are moved but not resized, and flagged. |
| 3. Panel and sandbox coordinate a multi-step run without blocking or corrupting the document | Met (design); needs a check in Adobe Express | Network work (translation) happens in the panel. Each output is one sandbox call, with all awaits before any node is touched and all edits in one synchronous `visitPages` callback. Outputs are tagged in page `addOnData` and recorded in the backend ledger, so retries never duplicate. Cancel takes effect between pages, and the message says exactly what was created. |
| 4. Text replacement, style preservation and layout checks | Met with stated limits | `replaceText` with two arguments for single-style text, and proportional style-run remapping plus paragraph style re-application for multi-style text. Protected strings are checked after translation. The fit ladder measures real bounds after each change. Two limits: the SDK does not say whether bounds update in the same tick after a style change, and linked text frames cannot be measured. Both are marked Needs review, never Complete. |

Reduced scope, all listed in [LIMITATIONS.md](LIMITATIONS.md):
- Latin-script languages only.
- Complex groups, masks and text on a path are copied unchanged and flagged.
- Linked frames are not fit-measured.
- Strokes and gradients are not recoloured.
- No publishing or media buying.
- CSV/JSON personalisation and A/B variants are deferred to "Next".
- Enterprise SSO and teams are deferred.

## Run locally

Requirements: Node 22+, Python 3.12, (optional) Docker.

```bash
cp .env.example .env              # defaults work: LLM_PROVIDER=mock needs no API key

# Backend
cd backend
python3.12 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
uvicorn app.main:app --reload --port 8000     # http://localhost:8000/health, /docs
pytest && ruff check . && ruff format --check .

# Add-on
cd ../addon
npm ci
npm run build && npm run typecheck && npm test
npm run harness                   # QA harness at http://localhost:5250
```

Or run the backend in Docker: `docker compose up --build`.

With `LLM_PROVIDER=mock`, the whole flow works offline from any AI provider:
- Planning uses the rule-based parser, through the `pipelines.plan` mock.
- Translation returns pseudo-translations such as `[es] Summer Sale` (glossary terms and protected strings are still enforced).
- Shortening drops words from the end.

### QA harness

`npm run harness` builds the panel with a mocked Adobe Express SDK and a realistic in-memory document (`addon/harness/fakeSandbox.ts`). It serves it at http://localhost:5250, framed at the 320 px panel width.
- The fake document holds the sample master from `sample-prompts.md`.
- It uses the same pure logic as the real sandbox: adapt plan, fit ladder, colour mapping, role inference.
- A strip to the right draws every page, so you can see that the master stays unchanged and that outputs are added after it.

URL options:
- `?theme=dark`
- `?consent=granted`
- `?userId=abc`
- `?frame=full`
- `?pages=97` starts with 97 pages, to test the 99-page cap.
- `?lockedFont=1` makes the legal line use a font that is not available for editing.

Build against a backend on another port: `BACKEND_URL=http://localhost:8002 npm run harness:build && HARNESS_PORT=5252 node harness/serve.mjs`. Add the harness origin to `ALLOWED_ORIGINS`.

Suggested walkthrough:
1. Settings → Palettes → **New palette** "Dark" (use **Use colours from this page**, then set the "Use instead" colours).
2. Glossaries → **New glossary**: "Lumina" in Never translate, and "Shop now" with es "Compra ya", fr "Acheter", de "Jetzt kaufen".
3. Back to New campaign → **Use example** → **Build plan** → **Save pipeline** → **Check** → **Run**.
4. Try prompt B from `submission-kits/flowforge/sample-prompts.md` for the needs-review and **Use shorter text** flow.

## Sideload into Adobe Express

1. In Adobe Express, open **Settings → Add-on Development** and turn it on (first time only).
2. Open https://www.adobe.com/go/addon-cli for setup details.
3. In `addon/`, run `npm run start`. The first run creates a local HTTPS certificate for https://localhost:5241, which you need to approve.
4. In Adobe Express, open the **Add-ons** panel, connect to `https://localhost:5241` with the add-on testing option, and open FlowForge.

Keep `ALLOWED_ORIGINS` including `https://localhost:5241` while testing locally. Test every flow in the Large Document Support test environment linked from the Adobe developer docs, including switching pages during a run.

## Deploy the backend

The backend is a standard Docker image: `backend/Dockerfile`, listens on `$PORT`. The entrypoint starts as root only to fix ownership of a mounted `/app/data` (Render and Docker volumes mount root-owned), then drops to the unprivileged `app` user.

**Render:**
1. Create a Blueprint from `render.yaml`. It uses the free plan, Google Gemini (`gemini-3.5-flash-lite`, then `gemini-3.1-flash-lite` when the first is busy) and FlowForge's add-on origin. Render asks only for the secrets marked `sync: false`: `GEMINI_API_KEY` (required) and `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` (leave blank unless you switch provider; an OpenAI key also turns on OpenAI moderation).
2. `SAFETY_CLASSIFIER` is preset to `on`. Safety fails closed: in production with a real provider, AI text checks refuse with 503 unless `OPENAI_API_KEY` is set (moderation) or `SAFETY_CLASSIFIER=on`.
3. `REVIEWER_UNLIMITED` is preset to `*` (no daily limit) for the marketplace review. Set it to empty after approval.
4. Free plan: the service sleeps after 15 minutes idle, so the first request after a quiet period can take up to a minute. There is no persistent disk, so SQLite data (palettes, glossaries, saved pipelines, run records, quota counts) resets on each deploy or restart. For long-term use, switch to `plan: starter` with the disk block commented in `render.yaml`, or set `DATABASE_URL` to Postgres.
5. Check `https://<service>.onrender.com/health`.
6. Gemini API free tier: Google may use requests to improve its products (paid tier: not used). The privacy policy says so; keep it accurate if you change provider or tier.

**Elsewhere:** `docker build -t flowforge-backend backend && docker run -p 8000:8000 --env-file .env flowforge-backend`.

Then rebuild the add-on against the deployed URL: `BACKEND_URL=https://<your-backend> npm run package`.

### Configure ALLOWED_ORIGINS with the add-on ID

The panel runs on `https://<addonId>.wxp.adobe-addons.com`. Find the add-on ID in the Adobe Express developer console, then set `ALLOWED_ORIGINS=https://<addonId>.wxp.adobe-addons.com`. Add `https://localhost:5241` (and the harness origin) only on development backends.

## Package and submit

```bash
cd addon
BACKEND_URL=https://<your-backend> npm run package   # production build -> addon/dist.zip
node ../scripts/check-package.mjs                     # manifest at root, < 50 MB, no hidden files, no experimentalApis
node ../scripts/check-wording.mjs                     # banned user-facing terms
```

Upload `addon/dist.zip` in the Adobe Express developer console. The listing copy and reviewer notes are in `submission-kits/flowforge/listing.md`. Before submitting:
- Test light and dark themes.
- Test going offline and back online during a run.
- Test Cancel during a run.
- Test the consent flow and the AI notice.
- Test the 99-page cap (preflight blocks the run).
- Set `REVIEWER_UNLIMITED=*` for the review period.

Publish `docs/` with GitHub Pages (Settings → Pages → `docs/` folder).

## Environment variables

| Variable | Used by | Default | Description |
| --- | --- | --- | --- |
| `BACKEND_URL` | add-on build | `http://localhost:8000` | Backend base URL baked into the panel. Public. |
| `HARNESS_PORT` | harness | `5250` | Port for `npm run harness`. |
| `APP_NAME` | backend | `flowforge-backend` | Name in `/v1/meta` and logs. |
| `ENVIRONMENT` | backend | `development` | `production` hides `/docs` and requires a model-based safety check. |
| `PORT` | backend (Docker) | `8000` | Listen port. |
| `LLM_PROVIDER` | backend | `mock` | `mock`, `anthropic`, `openai` or `gemini`. |
| `LLM_MODEL` | backend | per provider | `claude-sonnet-5-5` (anthropic), `gpt-5.5` (openai), `gemini-3.5-flash-lite,gemini-3.1-flash-lite` (gemini; comma-separated models are tried in order). |
| `LLM_EFFORT` | backend | empty | Optional `low`/`medium`/`high`. |
| `LLM_TIMEOUT_SECONDS` | backend | `90` | LLM request timeout. |
| `ANTHROPIC_API_KEY` | backend | empty | Secret. Required for `anthropic`. |
| `OPENAI_API_KEY` | backend | empty | Secret. Required for `openai`; also enables moderation. |
| `GEMINI_API_KEY` | backend | empty | Secret. Required for `gemini` (Google AI Studio key). |
| `ALLOWED_ORIGINS` | backend | `https://localhost:5241,http://localhost:5250` | Comma-separated CORS origins. |
| `MAX_UPLOAD_MB` | backend | `10` | Request body limit. |
| `DATABASE_URL` | backend | `sqlite:///./data/app.db` | SQLite or Postgres URL. |
| `DAILY_QUOTA` | backend | `50` | AI requests (plan, translate, shorten) per user per UTC day. |
| `REVIEWER_UNLIMITED` | backend | empty | User IDs without limits, or `*`. |
| `RATE_LIMIT_PER_MINUTE` | backend | `60` | Per-user writes per minute on glossaries, palettes, saved pipelines, starting a run and delete-my-data. `0` turns it off. |
| `RUN_RATE_LIMIT_PER_MINUTE` | backend | `600` | Per-user run-ledger calls per minute (claim, result, finish: about two per output page). Each output page can also be claimed at most 10 times, and the latest 200 runs per user are kept. `0` turns the per-minute guard off. |
| `RUN_RETENTION_DAYS` | backend | `90` | Run records older than this are deleted at startup and on each new run. `0` keeps them. |
| `SAFETY_CLASSIFIER` | backend | `off` (`on` in render.yaml) | `on` adds an LLM safety check on input. |
| `BLOCKLIST_FILE` | backend | `app/blocklist.txt` | Custom blocklist path (plain terms or `sha256:` lines, see the file header). |

## Troubleshooting

| Problem | Fix |
| --- | --- |
| The panel says it can't reach the server | Check `BACKEND_URL` in the build, that `/health` answers, and that `ALLOWED_ORIGINS` contains the panel origin. |
| The plan uses the wrong page as master | FlowForge remembers the master you chose. Go to the master and click **Use current page**. Pages created by FlowForge are flagged if you pick one. |
| "Our content safety check isn't available" (503) | In production with a real provider, set `OPENAI_API_KEY` or `SAFETY_CLASSIFIER=on`. A configured check that errors also refuses on purpose. |
| Colours did not change | The palette's "Color in master" values must match the master exactly. Preflight shows how many match. |
| Many outputs are Needs review | Lower the minimum text size, give text boxes more room in the master, or approve the shorter suggestions. |
| Preflight says the document is full | Run fewer languages or formats at a time (99-page cap). |
| 429 `rate_limited` | Many saves (or run-ledger calls) in a minute. Wait a minute or raise `RATE_LIMIT_PER_MINUTE` / `RUN_RATE_LIMIT_PER_MINUTE`. |

## License

See [LICENSE](LICENSE).
