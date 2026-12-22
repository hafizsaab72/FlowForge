#!/usr/bin/env node
// Inspects the add-on package before submission. No dependencies.
// Usage: node scripts/check-package.mjs [path/to/dist.zip]   (default: addon/dist.zip)
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const zipPath = resolve(process.argv[2] ?? resolve(root, "addon/dist.zip"));
const MAX_BYTES = 50 * 1024 * 1024;
const ALLOWED_SANDBOX = ["allow-popups", "allow-popups-to-escape-sandbox", "allow-presentation", "allow-downloads"];

const errors = [];
const warnings = [];
const fail = message => errors.push(message);
const warn = message => warnings.push(message);

/** Minimal ZIP reader: central directory -> { name, method, data() }. */
function readZip(buffer) {
    let eocd = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new Error("not a zip file (no end-of-central-directory record)");
    const count = buffer.readUInt16LE(eocd + 10);
    let offset = buffer.readUInt32LE(eocd + 16);
    const entries = [];
    for (let i = 0; i < count; i++) {
        if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("corrupt central directory");
        const method = buffer.readUInt16LE(offset + 10);
        const compressedSize = buffer.readUInt32LE(offset + 20);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extraLength = buffer.readUInt16LE(offset + 30);
        const commentLength = buffer.readUInt16LE(offset + 32);
        const localOffset = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
        entries.push({
            name,
            method,
            data() {
                const localNameLength = buffer.readUInt16LE(localOffset + 26);
                const localExtraLength = buffer.readUInt16LE(localOffset + 28);
                const start = localOffset + 30 + localNameLength + localExtraLength;
                const raw = buffer.subarray(start, start + compressedSize);
                if (method === 0) return raw;
                if (method === 8) return inflateRawSync(raw);
                throw new Error(`unsupported compression method ${method} for ${name}`);
            }
        });
        offset += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

if (!existsSync(zipPath)) {
    console.error(`x ${zipPath} not found. Run "npm run package" in addon/ first.`);
    process.exit(1);
}

const size = statSync(zipPath).size;
if (size >= MAX_BYTES) fail(`package is ${(size / 1048576).toFixed(1)} MB; must be under 50 MB`);

let entries = [];
try {
    entries = readZip(readFileSync(zipPath));
} catch (error) {
    fail(`cannot read zip: ${error.message}`);
}
const names = entries.map(e => e.name).filter(n => !n.endsWith("/"));

for (const name of names) {
    const segments = name.split("/");
    if (segments.some(s => s.startsWith(".")) || segments.includes("__MACOSX")) fail(`hidden/system file in package: ${name}`);
    if (/harness|mockSdk|fakeSandbox/i.test(name)) fail(`QA harness file in package: ${name}`);
    if (name.endsWith(".map")) warn(`source map in package: ${name}`);
}

for (const entry of entries.filter(e => e.name.endsWith(".js"))) {
    if (/https?:\/\/(localhost|127\.0\.0\.1)/.test(entry.data().toString("utf8"))) {
        fail(`${entry.name} points at a local backend. Build with BACKEND_URL=https://<your-backend> npm run package`);
    }
}

const manifestEntry = entries.find(e => e.name === "manifest.json");
if (!manifestEntry) {
    fail("manifest.json must be at the root of the zip");
} else {
    let manifest = null;
    try {
        manifest = JSON.parse(manifestEntry.data().toString("utf8"));
    } catch (error) {
        fail(`manifest.json is not valid JSON: ${error.message}`);
    }
    if (manifest) {
        if (manifest.manifestVersion !== 2) fail(`manifestVersion must be 2 (found ${manifest.manifestVersion})`);
        if (manifest.requirements && "experimentalApis" in manifest.requirements) {
            fail("requirements.experimentalApis must not be present (submission fails)");
        }
        if (!/^[a-zA-Z0-9]+[a-zA-Z0-9 ]{2,44}$/.test(manifest.name ?? "")) {
            fail(`manifest name "${manifest.name}" must be 3-45 letters, digits or spaces`);
        }
        const apps = manifest.requirements?.apps ?? [];
        if (!apps.some(app => app.name === "Express")) fail("requirements.apps must include Express");
        if (!apps.every(app => Array.isArray(app.supportedDeviceClass))) {
            warn('requirements.apps[].supportedDeviceClass not set (expected ["desktop"])');
        }
        const entryPoints = manifest.entryPoints ?? [];
        if (!entryPoints.length) fail("manifest has no entryPoints");
        for (const ep of entryPoints) {
            if (ep.main && !names.includes(ep.main)) fail(`entry point main "${ep.main}" missing from package`);
            if (ep.documentSandbox && !names.includes(ep.documentSandbox)) {
                fail(`documentSandbox "${ep.documentSandbox}" missing from package`);
            }
            for (const value of ep.permissions?.sandbox ?? []) {
                if (!ALLOWED_SANDBOX.includes(value)) fail(`permissions.sandbox value not allowed: ${value}`);
            }
        }
        if (entryPoints[0] && entryPoints[0].type !== "panel") warn(`first entry point type is ${entryPoints[0].type}`);
    }
}

for (const message of warnings) console.warn(`! ${message}`);
if (errors.length) {
    for (const message of errors) console.error(`x ${message}`);
    console.error(`\ncheck-package: ${errors.length} problem(s) in ${zipPath}`);
    process.exit(1);
}
console.log(`check-package: OK (${names.length} files, ${(size / 1024).toFixed(0)} KB) ${zipPath}`);
