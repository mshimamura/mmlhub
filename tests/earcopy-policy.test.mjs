// Ear-copy posting policy, plan D initial stage (adopted 2026-12-24;
// docs/EARCOPY_POLICY_OPTIONS.md): arrangement/ear_copy works cannot
// be public (unlisted/private only) while
// MML_DERIVATIVE_PUBLIC_ALLOWED is off (default). Pre-existing public
// derivative works are suppressed for non-owners without rewriting
// stored visibility. Enabling the setting is the plan-B migration.
// Requires mucomDotNET tools in .tools/ (publish flow).
// Run: node tests/earcopy-policy.test.mjs
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { openDatabase } from "../apps/api/src/db.ts";
import { createUser, issueInvite } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig, withDb } from "./phase4-helpers.mjs";

const minimal = readFileSync(
  new URL("./corpus/01-minimal.muc", import.meta.url),
  "utf8",
);

async function setup(overrides = {}) {
  const { config } = tempConfig(overrides);
  migrate(config);
  let invite;
  const db = openDatabase(config.dbPath);
  try {
    await createUser(db, {
      username: "admin",
      password: "admin-password-1",
      role: "admin",
    });
    invite = issueInvite(db, null, 30).code;
  } finally {
    db.close();
  }
  const { server, base } = await startServer(config);
  const alice = new Client(base);
  const r = await alice.post("/api/v1/auth/register", {
    username: "alice",
    password: "alice-password-1",
    inviteCode: invite,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { config, server, base, alice, anon: new Client(base) };
}

async function makeAndPublish(alice, { title, workKind, visibility }) {
  const created = await alice.post("/api/v1/projects", { title, workKind });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const pid = created.json.project.id;
  const put = await alice.put(`/api/v1/projects/${pid}/draft`, {
    source: minimal,
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  const published = await alice.post(`/api/v1/projects/${pid}/publish`, {
    visibility,
  });
  return { pid, published };
}

/* ---------------- restricted (default) ---------------- */
{
  const { config, server, alice, anon } = await setup();
  try {
    let r = await alice.get("/api/v1/me");
    assert.equal(r.json.postingPolicy.derivativePublicAllowed, false);

    // Create: derivative + public rejected, other combos allowed.
    for (const workKind of ["ear_copy", "arrangement"]) {
      r = await alice.post("/api/v1/projects", {
        title: "Nope",
        workKind,
        visibility: "public",
      });
      assert.equal(r.status, 403, `${workKind} public create`);
      assert.equal(r.json.error.code, "derivative_public_restricted");
    }
    r = await alice.post("/api/v1/projects", {
      title: "Original Public",
      workKind: "original",
      visibility: "public",
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.project.publicVisibilityRestricted, false);
    const originalId = r.json.project.id;

    // Patch: widening a derivative work to public, and re-declaring
    // a public work as derivative, are both rejected.
    const ear = await makeAndPublish(alice, {
      title: "Ear Copy Unlisted",
      workKind: "ear_copy",
      visibility: "unlisted",
    });
    assert.equal(ear.published.status, 201, JSON.stringify(ear.published.json));
    const earToken = ear.published.json.unlistedToken;
    assert.ok(earToken, "unlisted publish issues a token");
    assert.equal(
      ear.published.json.project.publicVisibilityRestricted,
      true,
    );
    r = await alice.patch(`/api/v1/projects/${ear.pid}`, {
      visibility: "public",
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "derivative_public_restricted");
    r = await alice.patch(`/api/v1/projects/${originalId}`, {
      workKind: "ear_copy",
    });
    assert.equal(r.status, 403, "public original -> ear_copy rejected");
    // Unlisted derivative stays reachable by token, invisible without.
    assert.equal((await anon.get(`/api/v1/projects/${ear.pid}`)).status, 404);
    assert.equal(
      (
        await anon.get(`/api/v1/projects/${ear.pid}`, {
          headers: { "x-unlisted-token": earToken },
        })
      ).status,
      200,
    );
    r = await anon.get("/api/v1/projects");
    assert.ok(
      !r.json.projects.some((p) => p.id === ear.pid),
      "unlisted ear_copy not in public list",
    );

    // Publish directly to public is rejected before compiling.
    const created = await alice.post("/api/v1/projects", {
      title: "Ear Copy Publish Public",
      workKind: "arrangement",
    });
    const arrId = created.json.project.id;
    await alice.put(`/api/v1/projects/${arrId}/draft`, { source: minimal });
    r = await alice.post(`/api/v1/projects/${arrId}/publish`, {
      visibility: "public",
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "derivative_public_restricted");

    /* Pre-existing public derivative work (arranged in DB, as if
     * posted before the policy): suppressed for non-owners and in
     * lists, stored visibility untouched, owner warned via flag and
     * must narrow visibility to save. */
    const legacy = await makeAndPublish(alice, {
      title: "Legacy Public",
      workKind: "original",
      visibility: "public",
    });
    assert.equal(legacy.published.status, 201);
    assert.equal((await anon.get(`/api/v1/projects/${legacy.pid}`)).status, 200);
    withDb(config, (db) => {
      db.prepare("UPDATE projects SET work_kind = 'ear_copy' WHERE id = ?").run(
        legacy.pid,
      );
    });
    assert.equal(
      (await anon.get(`/api/v1/projects/${legacy.pid}`)).status,
      404,
      "pre-existing public ear_copy suppressed",
    );
    assert.equal(
      (await anon.get(`/api/v1/projects/${legacy.pid}/versions/1/source`)).status,
      404,
      "content suppressed too",
    );
    r = await anon.get("/api/v1/projects");
    assert.ok(!r.json.projects.some((p) => p.id === legacy.pid));
    r = await anon.get("/api/v1/users/alice");
    assert.ok(!r.json.projects.some((p) => p.id === legacy.pid));
    r = await alice.get(`/api/v1/projects/${legacy.pid}`);
    assert.equal(r.status, 200, "owner still sees it");
    assert.equal(r.json.project.visibility, "public", "stored value untouched");
    assert.equal(r.json.project.publicVisibilityRestricted, true);
    r = await alice.patch(`/api/v1/projects/${legacy.pid}`, {
      title: "Legacy Public (edit)",
    });
    assert.equal(r.status, 403, "cannot save as public ear_copy");
    r = await alice.patch(`/api/v1/projects/${legacy.pid}`, {
      visibility: "unlisted",
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.unlistedToken, "narrowing to unlisted issues token");
    assert.equal(
      (
        await anon.get(`/api/v1/projects/${legacy.pid}`, {
          headers: { "x-unlisted-token": r.json.unlistedToken },
        })
      ).status,
      200,
    );
    console.log("ear-copy policy restricted ok");
  } finally {
    server.close();
  }
}

/* ---------------- allowed (plan-B switch) ---------------- */
{
  const { server, alice, anon } = await setup({
    derivativePublicAllowed: true,
  });
  try {
    let r = await alice.get("/api/v1/me");
    assert.equal(r.json.postingPolicy.derivativePublicAllowed, true);
    const ear = await makeAndPublish(alice, {
      title: "Ear Copy Public Allowed",
      workKind: "ear_copy",
      visibility: "public",
    });
    assert.equal(ear.published.status, 201, JSON.stringify(ear.published.json));
    assert.equal(ear.published.json.project.publicVisibilityRestricted, false);
    assert.equal((await anon.get(`/api/v1/projects/${ear.pid}`)).status, 200);
    r = await anon.get("/api/v1/projects");
    assert.ok(r.json.projects.some((p) => p.id === ear.pid));
    console.log("ear-copy policy allowed ok");
  } finally {
    server.close();
  }
}

console.log("earcopy-policy.test.mjs: all ok");
