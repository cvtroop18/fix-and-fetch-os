// Local dev/verification server: runs the real Worker code with a
// node:sqlite-backed D1 shim and serves public/ statics.
// Usage: ADMIN_PASSWORD=test123 SESSION_SECRET=dev node scripts/local-server.mjs [port]
import http from "node:http";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/worker.js";

const root = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const db = new DatabaseSync(process.env.LOCAL_DB || ":memory:");
const schema = await readFile(path.join(root, "schema.sql"), "utf8");
db.exec(schema);

class Stmt {
  constructor(sql) { this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
  async run() { const r = db.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: r.changes } }; }
}
const env = {
  DB: { prepare: (sql) => new Stmt(sql) },
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || "test123",
  SESSION_SECRET: process.env.SESSION_SECRET || "local-dev-secret",
  SHEET_ID: process.env.SHEET_ID || "",
  GOOGLE_SERVICE_ACCOUNT_JSON: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "",
  TURNSTILE_SECRET: process.env.TURNSTILE_SECRET || "",
  ADMIN_EMAIL: process.env.ADMIN_EMAIL || "",
};

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const port = Number(process.argv[2] || 8787);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (!url.pathname.startsWith("/api/")) {
    let file = url.pathname === "/" ? "/index.html" : url.pathname === "/admin" ? "/admin.html" : url.pathname;
    try {
      const data = await readFile(path.join(root, "public", file));
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(data);
      return;
    } catch (_) { /* fall through to worker */ }
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
  });
  const response = await worker.fetch(request, env);
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(Buffer.from(await response.arrayBuffer()));
});
server.listen(port, () => console.log(`Local server http://localhost:${port} (admin password: ${env.ADMIN_PASSWORD})`));
