// Static server for the QA harness build (dist-harness/). No dependencies.
// Usage: node harness/serve.mjs   (PORT via HARNESS_PORT, default 5250)
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../dist-harness", import.meta.url)));
const port = Number(process.env.HARNESS_PORT ?? 5250);

const TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon"
};

if (!existsSync(join(root, "index.html"))) {
    console.error("dist-harness/index.html not found. Run `npm run harness` (it builds first).");
    process.exit(1);
}

const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let filePath = normalize(join(root, decodeURIComponent(url.pathname)));
    if (!filePath.startsWith(root)) {
        res.writeHead(403).end("Forbidden");
        return;
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(root, "index.html");
    }
    res.writeHead(200, {
        "Content-Type": TYPES[extname(filePath)] ?? "application/octet-stream",
        "Cache-Control": "no-store"
    });
    createReadStream(filePath).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
    console.log(`Harness running at http://localhost:${port}  (try ?theme=dark or ?consent=granted)`);
});
