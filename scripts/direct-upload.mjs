// Direct-upload deploy for the Crown board via the Cloudflare API.
//
// Replicates wrangler's Pages direct-upload flow using the Cloudflare
// connector's `execute` (which runs JS with an authenticated
// `cloudflare.request`):
//   1. GET an upload token for the project (JWT, pages-build-maestro).
//   2. POST /pages/assets/check-missing with the files' MD5 hashes.
//   3. POST /pages/assets/upload the missing files (base64, KV-bulk shape).
//   4. POST /pages/assets/upsert-hashes to register them.
//   5. POST the deployment with a FormData manifest (path -> MD5).
//
// Usage: node scripts/direct-upload.mjs
//   (runs from the repo root; uploads index.html + functions/api/[[route]].js)
//
// NOTE (Dec 10, 2026): this flow completes at the API level — asset
// upload reports success, check-missing confirms the hashes are stored,
// the deployment is created with status success — but the resulting
// deployment serves 404 on every URL, including a trivial one-file
// control deploy. The Git-connected deploy (push to main, Pages builds
// functions/) is the known-good route and what this repo is set up for.
// Keep this script as the documented fallback and for diagnosis; do not
// rely on it until a direct-upload deployment is verified serving.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ACCOUNT_ID = "8b41281a3bb15cef7ed295a0cfc16c0c";
const PROJECT = "crown-challenge-board";

const FILES = [
  { path: "index.html", type: "text/html" },
  { path: "functions/api/[[route]].js", type: "application/javascript" },
];

const items = FILES.map((f) => {
  const buf = readFileSync(join(root, f.path));
  return {
    key: createHash("md5").update(buf).digest("hex"),
    value: buf.toString("base64"),
    base64: true,
    metadata: { contentType: f.type },
  };
});
const manifest = {};
FILES.forEach((f, i) => (manifest[f.path] = items[i].key));

const js =
  "async () => { " +
  "const tok = await cloudflare.request({method: \"GET\", path: `/accounts/${accountId}/pages/projects/" +
  PROJECT +
  "/upload-token`}); " +
  "const jwt = tok.result.jwt; const auth = {Authorization: \"Bearer \" + jwt}; " +
  "const check = await cloudflare.request({method: \"POST\", path: \"/pages/assets/check-missing\", headers: auth, body: {hashes: " +
  JSON.stringify(Object.values(manifest)) +
  "}}); " +
  "const missing = new Set(check.result || []); " +
  "const toUpload = " +
  JSON.stringify(items) +
  ".filter((it) => missing.has(it.key)); " +
  "let up = {skipped: true}; " +
  "if (toUpload.length) { up = await cloudflare.request({method: \"POST\", path: \"/pages/assets/upload\", headers: auth, body: toUpload}); " +
  "await cloudflare.request({method: \"POST\", path: \"/pages/assets/upsert-hashes\", headers: auth, body: {hashes: " +
  JSON.stringify(Object.values(manifest)) +
  "}}); } " +
  "const form = new FormData(); form.append(\"manifest\", " +
  JSON.stringify(JSON.stringify(manifest)) +
  "); " +
  "const res = await cloudflare.request({method: \"POST\", path: `/accounts/${accountId}/pages/projects/" +
  PROJECT +
  "/deployments`, body: form}); " +
  "const r = res.result || {}; return {missing: [...missing], upload: up, deployment: {id: r.id, url: r.url, latest_stage: r.latest_stage, success: res.success, errors: res.errors}}; }";

const args = { account_id: ACCOUNT_ID, code: js };
writeFileSync("/tmp/crown-direct-upload-args.json", JSON.stringify(args));
const out = execFileSync(
  "/opt/hatch/bin/cloudflare",
  ["execute", "--arguments-json", JSON.stringify(args)],
  { encoding: "utf8", timeout: 180000 }
);
console.log(out);
