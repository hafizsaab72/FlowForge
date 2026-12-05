#!/usr/bin/env node
// Scans user-facing text for terms the marketplace (or this project) does not allow.
//
// - addon/src/**/*.ts(x): only user-facing text is checked (string literals, template text,
//   JSX text and JSX attribute strings), parsed with the TypeScript compiler from addon/node_modules,
//   so code identifiers such as `grant()` or ADDON_NAME are ignored. Import paths are skipped.
// - addon/src/**/*.{html,json,css} and docs/**/*.{html,md,css}: whole file is checked.
// - The whole repository (excluding dependencies/build output) is checked for the funding programme name.
//
// Allow a specific line by adding the comment `wording-ok` on it.
// Usage: node scripts/check-wording.mjs
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const RULES = [
    { re: /\baddons?\b/i, why: 'say "add-on"' },
    { re: /\bplug-?ins?\b/i, why: 'say "add-on"' },
    { re: /\bpremium\b/i, why: '"Premium" is reserved by Adobe' },
    { re: new RegExp(Buffer.from("ZnVuZFxzK2ZvclxzK2Rlc2lnbg==", "base64").toString(), "i"), why: "do not mention the funding programme" },
    { re: /\bgrants?\b/i, why: "do not mention grants" },
    { re: /(?<!Adobe\s)\bExpress\b/, why: 'write "Adobe Express" in full', userTextOnly: true }
];
const REPO_WIDE = [{ re: new RegExp(Buffer.from("ZnVuZFxzK2ZvclxzK2Rlc2lnbg==", "base64").toString(), "i"), why: "do not mention the funding programme" }];

const SKIP_DIRS = new Set(["node_modules", ".venv", "dist", "dist-harness", ".git", "__pycache__", ".pytest_cache", ".ruff_cache", "data"]);
const SELF = fileURLToPath(import.meta.url);

function walk(dir, exts) {
    const out = [];
    let names = [];
    try {
        names = readdirSync(dir);
    } catch {
        return out;
    }
    for (const name of names) {
        const path = join(dir, name);
        const stat = statSync(path);
        if (stat.isDirectory()) {
            if (!SKIP_DIRS.has(name)) out.push(...walk(path, exts));
        } else if (!exts || exts.includes(extname(name))) {
            out.push(path);
        }
    }
    return out;
}

const problems = [];

function checkText(file, text, line, rules = RULES) {
    for (const rule of rules) {
        const match = text.match(rule.re);
        if (match) problems.push(`${relative(root, file)}:${line}: "${match[0]}" (${rule.why})`);
    }
}

function lineAllowed(lines, lineNumber) {
    return /wording-ok/.test(lines[lineNumber - 1] ?? "");
}

function checkWholeFile(file, rules = RULES) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((text, index) => {
        if (!/wording-ok/.test(text)) checkText(file, text, index + 1, rules);
    });
}

let ts;
try {
    ts = createRequire(join(root, "addon/package.json"))("typescript");
} catch {
    console.error('check-wording: TypeScript not found. Run "npm ci" in addon/ first.');
    process.exit(2);
}

function checkTsFile(file) {
    const source = readFileSync(file, "utf8");
    const lines = source.split(/\r?\n/);
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);

    const report = (node, text) => {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        if (!lineAllowed(lines, line + 1)) checkText(file, text, line + 1);
    };

    const isModuleSpecifier = node => {
        const parent = node.parent;
        if (!parent) return false;
        if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return true;
        if (ts.isExternalModuleReference?.(parent)) return true;
        if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return true;
        if (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
        if (ts.isModuleDeclaration(parent)) return true;
        return false;
    };

    const visit = node => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            if (!isModuleSpecifier(node)) report(node, node.text);
        } else if (ts.isTemplateExpression(node)) {
            report(node, [node.head.text, ...node.templateSpans.map(s => s.literal.text)].join(" "));
        } else if (ts.isJsxText(node)) {
            if (node.text.trim()) report(node, node.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
}

// 1. Add-on source
for (const file of walk(join(root, "addon/src"), [".ts", ".tsx"])) {
    if (file.endsWith(".d.ts")) continue;
    checkTsFile(file);
}
for (const file of walk(join(root, "addon/src"), [".html"])) checkWholeFile(file);
// JSON/CSS are config and styling: "Express" appears legitimately (e.g. manifest app name).
const CONFIG_RULES = RULES.filter(rule => !rule.userTextOnly);
for (const file of walk(join(root, "addon/src"), [".json", ".css"])) checkWholeFile(file, CONFIG_RULES);

// 2. Public docs site
for (const file of walk(join(root, "docs"), [".html", ".md", ".css"])) checkWholeFile(file);

// 3. Repo-wide: never mention the funding programme anywhere.
const TEXT_EXTS = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md", ".html", ".css", ".py", ".toml", ".txt", ".yml", ".yaml", ".example", ""];
for (const file of walk(root, TEXT_EXTS)) {
    if (file === SELF || file.endsWith("package-lock.json")) continue;
    if (statSync(file).size > 2_000_000) continue;
    checkWholeFile(file, REPO_WIDE);
}

const unique = [...new Set(problems)];
if (unique.length) {
    for (const problem of unique) console.error(`x ${problem}`);
    console.error(`\ncheck-wording: ${unique.length} problem(s). Fix the text or add "wording-ok" on the line.`);
    process.exit(1);
}
console.log("check-wording: OK");
