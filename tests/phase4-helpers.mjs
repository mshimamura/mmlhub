// Shared helpers for Phase 4 tests (T1-T3). Not a test itself.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../apps/api/src/config.ts";
import { applyMigrations, openDatabase } from "../apps/api/src/db.ts";
import { createAppServer } from "../apps/api/src/server.ts";

export function tempConfig(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mml-phase4-test-"));
  const config = loadConfig(
    {},
    {
      dataDir: dir,
      dbPath: join(dir, "app.sqlite"),
      blobDir: join(dir, "blobs"),
      ...overrides,
    },
  );
  return { dir, config };
}

export function migrate(config) {
  const db = openDatabase(config.dbPath);
  try {
    return applyMigrations(db);
  } finally {
    db.close();
  }
}

/** Run a callback against a short-lived direct DB connection
 *  (for arranging states the API cannot reach yet, e.g. T6 states). */
export function withDb(config, fn) {
  const db = openDatabase(config.dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export async function startServer(config) {
  const server = createAppServer({ phase4: config });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

export class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrfToken = null;
    this.lastSetCookies = [];
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(method, path, { body, headers = {}, csrf = true, rawBody } = {}) {
    const finalHeaders = { ...headers };
    if (this.cookies.size > 0) finalHeaders.cookie = this.cookieHeader();
    if (csrf && this.csrfToken && method !== "GET") {
      finalHeaders["x-csrf-token"] = this.csrfToken;
    }
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      finalHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: finalHeaders,
      body: payload,
    });
    this.lastSetCookies = res.headers.getSetCookie?.() ?? [];
    for (const setCookie of this.lastSetCookies) {
      const [pair] = setCookie.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === "" || /max-age=0/i.test(setCookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON response */
    }
    if (json?.csrfToken) this.csrfToken = json.csrfToken;
    return { status: res.status, json, text, headers: res.headers };
  }

  get(path, opts) {
    return this.request("GET", path, opts);
  }
  post(path, body, opts) {
    return this.request("POST", path, { body, ...opts });
  }
  patch(path, body, opts) {
    return this.request("PATCH", path, { body, ...opts });
  }
  put(path, body, opts) {
    return this.request("PUT", path, { body, ...opts });
  }
  delete(path, body, opts) {
    return this.request("DELETE", path, { body, ...opts });
  }
}
