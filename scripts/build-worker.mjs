// Build the Pages _worker.js bundle for direct-upload deploys.
//
// The direct-upload API does not compile the functions/ directory (the
// build stage stays idle and `uses_functions` comes back false), so a
// Functions-based deploy cannot be direct-uploaded. This script bundles
// the API router (functions/api/[[route]].js) together with the board
// HTML (index.html) into a single Worker module (_worker.js) that serves
// both the page and the API. It is only used for direct uploads; the
// Git-connected deploy path uses functions/ as-is (Pages compiles it
// during the build stage).
//
// Usage: node scripts/build-worker.mjs   -> writes /tmp/crown-worker.js
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const router = readFileSync(join(root, "functions", "api", "[[route]].js"), "utf8");
const html = readFileSync(join(root, "index.html"), "utf8");

let src = router.trimEnd();

// Embed the board HTML as a JSON string constant (safe escaping).
const htmlConst = "const INDEX_HTML = " + JSON.stringify(html) + ";\n";
src = src.replace(
  "const RULES_VERSION = 1;",
  "const RULES_VERSION = 1;\n\n" + htmlConst
);

// Convert the Pages Function entrypoint into a Worker module fetch handler.
const sig = "export async function onRequest(context) {";
if (!src.includes(sig)) throw new Error("onRequest signature not found in router");
src = src.replace(
  sig,
  `export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (pathname === "/" || pathname === "/index.html") {
      return new Response(INDEX_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (!pathname.startsWith("/api")) {
      return new Response("Not found.", { status: 404 });
    }
    const route = pathname === "/api" || pathname === "/api/" ? "" : pathname.slice(5);
    const method = request.method;`
);
src = src.replace(
  "  const { request, env, params } = context;\n  const route = params && params.route ? String(params.route) : \"\";\n  const method = request.method;",
  ""
);
// The final closing brace now closes fetch(); close the default export.
src += "\n};\n";

if (src.includes("onRequest")) throw new Error("onRequest reference left in worker source");
writeFileSync("/tmp/crown-worker.js", src);
console.log("worker bytes:", Buffer.byteLength(src));
console.log("html bytes:", Buffer.byteLength(html));
