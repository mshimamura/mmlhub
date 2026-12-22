/**
 * Minimal local API + static server for the Phase 3 Editor/Player
 * (docs/09_ROADMAP.md Phase 3, ADR-0008).
 *
 * No external dependencies: Node's http module only. This is a local
 * development server; it binds to 127.0.0.1 by default and must not
 * be exposed as-is.
 *
 * Phase 4 (auth/projects, /api/v1/*, see phase4.ts) is mounted when
 * enabled: the main entry enables it by default (MML_PHASE4=0 keeps
 * the Phase 3-only editor) and refuses to start while database
 * migrations are unapplied — run `node scripts/migrate.ts` first.
 * createAppServer() without options keeps Phase 4 off unless
 * MML_PHASE4=1 or MML_DATA_DIR is set, so Phase 3 tests/tools are
 * unaffected.
 *
 * Routes:
 *   GET  /                       apps/web/index.html (and static assets)
 *   GET  /vendor/trace-sync.js   packages/trace/src/sync.ts with types
 *                                stripped, so the browser runs the exact
 *                                same synchronization logic as the tests
 *   GET  /api/samples            test-corpus sample list
 *   GET  /api/samples/:name      sample source (decoded to UTF-8)
 *   POST /api/compile            { source, files?: [{path, contentBase64}] }
 *                                -> CompileResult JSON with artifact
 *                                URLs added. Attached files are the
 *                                #voice/#pcm/#@pcm append files; path
 *                                validation and size limits are the
 *                                adapter's job (docs/03 §4, 06 §3).
 *   GET  /api/artifacts/:job/:f  compiled artifact download
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import {
  MucomDotNetAdapter,
  decodeShiftJis,
} from "../../../backends/mucomdotnet/src/index.ts";
import { loadConfig, type Phase4Config } from "./config.ts";
import { Phase4App } from "./phase4.ts";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const webRoot = join(repoRoot, "apps", "web");
const corpusDir = join(repoRoot, "tests", "corpus");
const artifactDir =
  process.env.MML_ARTIFACT_DIR ?? mkdtempSync(join(tmpdir(), "mml-web-artifacts-"));
const adapter = new MucomDotNetAdapter({ artifactDir });

// Source (<=256KB) + base64 attachments (adapter caps total at 4MB).
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wav": "audio/wav",
  ".vgm": "application/octet-stream",
  ".mub": "application/octet-stream",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

async function sendFile(res: ServerResponse, path: string, downloadName?: string): Promise<void> {
  const data = await readFile(path);
  const headers: Record<string, string> = {
    "content-type": MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
    "content-length": String(data.length),
  };
  if (downloadName) {
    headers["content-disposition"] = `attachment; filename="${downloadName}"`;
  }
  res.writeHead(200, headers);
  res.end(data);
}

/** Resolve `rel` inside `root`, rejecting traversal outside it. */
function inside(root: string, rel: string): string | null {
  const path = resolve(root, normalize(rel));
  return path === root || path.startsWith(root + sep) ? path : null;
}

let traceSyncJs: string | null = null;
async function getTraceSyncJs(): Promise<string> {
  if (traceSyncJs) return traceSyncJs;
  const ts = await readFile(join(repoRoot, "packages", "trace", "src", "sync.ts"), "utf8");
  // sync.ts imports types only; stripTypeScriptTypes removes them.
  traceSyncJs = stripTypeScriptTypes(ts);
  return traceSyncJs;
}

function sampleNames(): string[] {
  return readdirSync(corpusDir)
    .filter((n) => n.endsWith(".muc"))
    .sort();
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function handleCompile(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let payload: { source?: unknown; files?: unknown };
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8"));
  } catch (err) {
    sendJson(res, 400, { error: `invalid request: ${err instanceof Error ? err.message : err}` });
    return;
  }
  if (typeof payload.source !== "string") {
    sendJson(res, 400, { error: "source (string) is required" });
    return;
  }
  // Attached append files (#voice/#pcm/#@pcm): [{path, contentBase64}].
  // Content is passed via the adapter's prototype fileContents channel;
  // production resolves contentRef from server storage (docs/03 §4).
  const files: Array<{ path: string; contentRef: string }> = [];
  const fileContents: Record<string, Uint8Array> = {};
  if (payload.files !== undefined) {
    if (!Array.isArray(payload.files) || payload.files.length > 64) {
      sendJson(res, 400, { error: "files must be an array of at most 64 entries" });
      return;
    }
    for (const [i, f] of payload.files.entries()) {
      if (
        !f || typeof f !== "object" ||
        typeof (f as { path?: unknown }).path !== "string" ||
        typeof (f as { contentBase64?: unknown }).contentBase64 !== "string"
      ) {
        sendJson(res, 400, { error: `files[${i}] must be {path: string, contentBase64: string}` });
        return;
      }
      const entry = f as { path: string; contentBase64: string };
      const ref = `upload-${i}`;
      files.push({ path: entry.path, contentRef: ref });
      fileContents[ref] = Buffer.from(entry.contentBase64, "base64");
    }
  }
  const result = await adapter.compile({
    formatId: "mucom88-muc",
    source: payload.source,
    sourceEncoding: "utf-8",
    files,
    fileContents,
    options: {},
    outputKinds: ["mub", "vgm", "wav", "trace"],
  });
  sendJson(res, 200, {
    ...result,
    artifacts: result.artifacts.map((a) => ({
      ...a,
      url: `/api/artifacts/${a.storageRef.split(sep).join("/")}`,
    })),
  });
}

export interface AppServerOptions {
  /** Phase 4 config to mount /api/v1, false to force it off, or
   *  undefined to enable it only when MML_PHASE4=1 / MML_DATA_DIR set. */
  phase4?: Phase4Config | false;
}

export function createAppServer(options: AppServerOptions = {}) {
  let phase4: Phase4App | null = null;
  if (options.phase4) {
    phase4 = new Phase4App(options.phase4);
  } else if (
    options.phase4 === undefined &&
    (process.env.MML_PHASE4 === "1" || process.env.MML_DATA_DIR)
  ) {
    phase4 = new Phase4App(loadConfig());
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = decodeURIComponent(url.pathname);

      if (path === "/api/v1" || path.startsWith("/api/v1/")) {
        if (!phase4) {
          sendJson(res, 503, {
            error: {
              code: "phase4_disabled",
              message: "Phase 4 API is not enabled on this server",
            },
          });
          return;
        }
        // phase4 routing uses the raw pathname (it decodes segments
        // itself, so attachment paths keep their structure).
        await phase4.handle(req, res, url);
        return;
      }

      if (req.method === "POST" && path === "/api/compile") {
        await handleCompile(req, res);
        return;
      }
      if (req.method === "GET" && path === "/api/capabilities") {
        sendJson(res, 200, {
          formats: adapter.supportedFormats(),
          capabilities: adapter.capabilities(),
          backend: { id: adapter.id, version: adapter.version },
        });
        return;
      }
      if (req.method === "GET" && path === "/api/samples") {
        sendJson(res, 200, { samples: sampleNames() });
        return;
      }
      const sampleMatch = path.match(/^\/api\/samples\/([^/]+)$/);
      if (req.method === "GET" && sampleMatch) {
        const name = sampleMatch[1];
        if (!sampleNames().includes(name)) {
          sendJson(res, 404, { error: "unknown sample" });
          return;
        }
        const source = decodeShiftJis(await readFile(join(corpusDir, name)));
        sendJson(res, 200, { name, source });
        return;
      }
      const artifactMatch = path.match(/^\/api\/artifacts\/(.+)$/);
      if (req.method === "GET" && artifactMatch) {
        const file = inside(artifactDir, artifactMatch[1]);
        if (!file || !existsSync(file) || !(await stat(file)).isFile()) {
          sendJson(res, 404, { error: "unknown artifact" });
          return;
        }
        await sendFile(res, file, file.split(sep).pop());
        return;
      }
      if (req.method === "GET" && path === "/vendor/trace-sync.js") {
        const js = await getTraceSyncJs();
        res.writeHead(200, { "content-type": MIME[".js"] });
        res.end(js);
        return;
      }
      if (req.method === "GET") {
        const rel = path === "/" ? "index.html" : path.slice(1);
        const file = inside(webRoot, rel);
        if (file && existsSync(file) && (await stat(file)).isFile()) {
          await sendFile(res, file);
          return;
        }
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  if (phase4) server.on("close", () => phase4.close());
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST ?? "127.0.0.1";
  try {
    const phase4Enabled = process.env.MML_PHASE4 !== "0";
    const server = createAppServer(
      phase4Enabled ? { phase4: loadConfig() } : { phase4: false },
    );
    server.listen(port, host, () => {
      console.log(
        `MML Editor/Player: http://${host}:${port}/ (artifacts: ${artifactDir}, ` +
          `phase4: ${phase4Enabled ? "enabled" : "disabled"})`,
      );
    });
  } catch (err) {
    // Includes the unapplied-migration startup stop (PHASE4_DB_SCHEMA §4).
    console.error(err instanceof Error ? err.message : err);
    console.error(
      "Hint: run `node scripts/migrate.ts` to apply migrations, " +
        "or set MML_PHASE4=0 for the Phase 3 editor only.",
    );
    process.exit(1);
  }
}
