#!/usr/bin/env bash
# N1/N3 real-machine verification (docs/NEXT_STEPS_PLAN.md).
#
# Runs the Docker stack in an ISOLATED Compose project
# (mmlhub-verify, own volumes, host port 14173 by default) so the
# normal mmlhub data on port 4173 is never touched, then checks:
#   build -> migrate -> create-admin -> up -> /readyz
#   worker external-network isolation (inspect + live fetch attempt)
#   HTTP smoke: admin login -> invite -> register -> original work
#     draft/compile/publish -> public list / WAV / trace
#     -> ear-copy public rejected (403) / unlisted allowed
#   logs contain neither the admin password nor the draft source
# Browser-only items (trace following, ear-copy UI wording) are
# printed as a checklist at the end; they cannot be automated here.
#
# Usage (from the repository root, e.g. in a local WSL environment):
#   export MML_VERIFY_ADMIN_PASSWORD='決めたパスワード'   # 8文字以上
#   bash scripts/verify-real-machine.sh
# The password is only for this throwaway verify instance; it is
# never printed. Do not paste it into chat/issues.
#
# Options:
#   VERIFY_PORT=14173        host port for the verify instance
#   VERIFY_CADDY=1           also try the caddy profile with a local
#                            (localhost) certificate; needs ports
#                            80/443 free and no existing ./Caddyfile.
#                            Public-domain TLS stays unverified.
#   bash scripts/verify-real-machine.sh --down
#                            tear down ONLY the verify project
#                            (containers + its volumes) and exit.
set -u
cd "$(dirname "$0")/.."

PROJECT=mmlhub-verify
PORT="${VERIFY_PORT:-14173}"
export MML_HOST_PORT="$PORT" MML_BIND_ADDR=127.0.0.1
DC=(docker compose -p "$PROJECT")

if [ "${1:-}" = "--down" ]; then
  echo "== tearing down verify project ($PROJECT) only =="
  "${DC[@]}" --profile caddy --profile ops --profile backup down -v
  exit $?
fi

fail=0
ok()   { echo "[OK]   $*"; }
ng()   { echo "[FAIL] $*"; fail=1; }
info() { echo "[info] $*"; }

echo "== mmlhub real-machine verification (N1/N3) =="
info "project=$PROJECT port=$PORT (normal mmlhub data untouched)"
command -v docker >/dev/null || { ng "docker not found"; exit 1; }
docker compose version || { ng "docker compose not available"; exit 1; }
command -v curl >/dev/null || { ng "curl not found"; exit 1; }
command -v node >/dev/null || { ng "node not found (needed for HTTP smoke)"; exit 1; }
git rev-parse --short HEAD 2>/dev/null | sed 's/^/[info] git HEAD: /'

if [ -z "${MML_VERIFY_ADMIN_PASSWORD:-}" ] || [ "${#MML_VERIFY_ADMIN_PASSWORD}" -lt 8 ]; then
  ng "MML_VERIFY_ADMIN_PASSWORD を8文字以上で設定してください (export MML_VERIFY_ADMIN_PASSWORD='...')"
  exit 1
fi
# .env is shared via env_file; settings that would invalidate this
# check must not silently leak into the verify instance.
if [ -f .env ] && grep -Eq '^[[:space:]]*MML_DERIVATIVE_PUBLIC_ALLOWED=1' .env; then
  ng ".env に MML_DERIVATIVE_PUBLIC_ALLOWED=1 があります。耳コピ制約の検証にならないため中断します"
  exit 1
fi
if [ -f .env ] && grep -Eq '^[[:space:]]*MML_COOKIE_SECURE=1' .env; then
  info ".env に MML_COOKIE_SECURE=1 があります。http://127.0.0.1 ではブラウザログインできない場合があります"
fi

echo "== build =="
"${DC[@]}" build app worker && ok "build" || { ng "build"; exit 1; }

echo "== migrate =="
"${DC[@]}" --profile ops run --rm migrate && ok "migrate" || { ng "migrate"; exit 1; }

echo "== create-admin (verify instance only) =="
if MML_ADMIN_PASSWORD="$MML_VERIFY_ADMIN_PASSWORD" \
   "${DC[@]}" --profile ops run --rm -e MML_ADMIN_PASSWORD \
     ops node scripts/create-admin.ts --username verify-admin; then
  ok "create-admin"
else
  info "create-admin failed (already exists on a re-run is OK if login below passes)"
fi

echo "== up =="
"${DC[@]}" up -d app worker || { ng "up"; exit 1; }

echo "== /readyz (worker heartbeat) =="
ready=""
for i in $(seq 1 30); do
  if body="$(curl -fsS "http://127.0.0.1:$PORT/readyz" 2>/dev/null)"; then
    ready="$body"; break
  fi
  sleep 2
done
if [ -n "$ready" ]; then ok "/readyz: $ready"; else
  ng "/readyz did not become ready"; "${DC[@]}" ps; "${DC[@]}" logs --tail=30 app worker
fi

echo "== worker external-network isolation =="
wid="$("${DC[@]}" ps -q worker)"
if [ -n "$wid" ]; then
  mode="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$wid")"
  [ "$mode" = "none" ] && ok "worker NetworkMode=none" || ng "worker NetworkMode=$mode (expected none)"
  if "${DC[@]}" exec -T worker node -e \
      "fetch('https://example.com/',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0)).catch(()=>process.exit(1))"; then
    ng "worker could reach https://example.com (isolation broken)"
  else
    ok "worker cannot reach https://example.com"
  fi
else
  ng "worker container not found"
fi

echo "== HTTP smoke (login/invite/register/publish/WAV/trace/ear-copy) =="
if MML_VERIFY_BASE="http://127.0.0.1:$PORT" node <<'NODE'
const base = process.env.MML_VERIFY_BASE;
const adminPassword = process.env.MML_VERIFY_ADMIN_PASSWORD;
const sample = `#title Verify Smoke Original
#composer verify-real-machine (original)
#driver mucomDotNET
  @1
  4,6
  31,14, 3,10, 4,34,0,1,0
  31,10, 2, 9, 3, 0,0,1,0
  31,12, 2, 9, 4,18,0,1,3
  31,16, 3,10, 6,26,0,2,0
A C192 T120 @1 v12 o4 l4 cdefgab>c
D C192 T120 v12 o3 l2 c g
`;
function client() {
  const c = { cookies: new Map(), csrf: null };
  c.req = async (method, path, body) => {
    const headers = {};
    if (c.cookies.size) headers.cookie = [...c.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (c.csrf && method !== "GET") headers["x-csrf-token"] = c.csrf;
    let payload;
    if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
    const res = await fetch(base + path, { method, headers, body: payload });
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair] = sc.split(";"); const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      if (value === "" || /max-age=0/i.test(sc)) c.cookies.delete(name); else c.cookies.set(name, value);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null; try { json = JSON.parse(buf.toString("utf8")); } catch {}
    if (json?.csrfToken) c.csrf = json.csrfToken;
    return { status: res.status, json, buf };
  };
  c.get = (p) => c.req("GET", p);
  c.post = (p, b) => c.req("POST", p, b);
  c.put = (p, b) => c.req("PUT", p, b);
  return c;
}
function expect(cond, label, extra = "") {
  if (!cond) throw new Error(`${label} ${extra}`);
  console.log(`[OK]   ${label}`);
}
const admin = client(), user = client(), anon = client();
let r = await admin.post("/api/v1/auth/login", { username: "verify-admin", password: adminPassword });
expect(r.status === 200 && r.json.user.role === "admin", "admin login", `status=${r.status}`);
r = await admin.post("/api/v1/admin/invites", { reason: "real-machine verification" });
expect(r.status === 201 && r.json.code, "invite issued", `status=${r.status}`);
const inviteCode = r.json.code;
// Deterministic so re-runs against the same verify volumes can log in.
const userPassword = adminPassword + "-verify-user";
r = await user.post("/api/v1/auth/register", { username: "verify-user", password: userPassword, inviteCode });
if (r.status === 409 || r.status === 400) {
  // Re-run against the same verify volumes: log in instead.
  r = await user.post("/api/v1/auth/login", { username: "verify-user", password: userPassword });
}
expect(r.status === 201 || r.status === 200, "register (or login on re-run)", `status=${r.status}`);
r = await user.post("/api/v1/projects", { title: "Verify Smoke Original", workKind: "original", visibility: "public" });
expect(r.status === 201, "create original project", `status=${r.status}`);
const pid = r.json.project.id;
r = await user.put(`/api/v1/projects/${pid}/draft`, { source: sample });
expect(r.status === 200, "save draft", `status=${r.status}`);
r = await user.post("/api/v1/compile-jobs", { projectId: pid });
expect(r.status === 202, "queue draft compile (worker)", `status=${r.status}`);
const jobId = r.json.job.id;
let job = null;
for (let i = 0; i < 160; i++) {
  r = await user.get(`/api/v1/compile-jobs/${jobId}`);
  if (["succeeded", "failed", "cancelled"].includes(r.json.job.status)) { job = r.json.job; break; }
  await new Promise((res) => setTimeout(res, 250));
}
expect(job?.status === "succeeded", "draft compile succeeded via worker", JSON.stringify(job?.diagnostics ?? job));
r = await user.post(`/api/v1/projects/${pid}/publish`, { visibility: "public", changelog: "verify" });
expect(r.status === 201, "publish original as public", `status=${r.status}`);
r = await anon.get("/api/v1/projects?q=Verify%20Smoke");
expect(r.status === 200 && r.json.projects.some((p) => p.id === pid), "public list contains the work");
r = await anon.get(`/api/v1/projects/${pid}/versions/1/audio`);
expect(r.status === 200 && r.buf.toString("ascii", 0, 4) === "RIFF" && r.buf.length > 44,
  "WAV audio (RIFF)", `status=${r.status} bytes=${r.buf.length}`);
r = await anon.get(`/api/v1/projects/${pid}/versions/1/trace`);
expect(r.status === 200 && r.json.events.length > 0, "trace events present", `events=${r.json?.events?.length}`);
// Browser preview compile (editor button): queued preview job, must
// succeed in the app/worker deployment for logged-in and anon alike.
r = await user.post("/api/compile", { source: sample });
expect(r.status === 200 && (r.json.status === "success" || r.json.status === "warning")
  && r.json.trace?.events?.length > 0,
  "preview compile (logged-in) via worker", `status=${r.status} ${JSON.stringify(r.json?.diagnostics ?? r.json?.error ?? "")}`);
const previewWav = r.json.artifacts.find((a) => a.kind === "wav");
r = await user.get(previewWav.url);
expect(r.status === 200 && r.buf.toString("ascii", 0, 4) === "RIFF",
  "preview WAV artifact (RIFF)", `status=${r.status} bytes=${r.buf.length}`);
r = await anon.post("/api/compile", { source: sample });
expect(r.status === 200 && (r.json.status === "success" || r.json.status === "warning"),
  "preview compile (anonymous) via worker", `status=${r.status}`);
r = await user.post("/api/v1/projects", { title: "Verify Ear Copy", workKind: "ear_copy", visibility: "public" });
expect(r.status === 403 && r.json.error.code === "derivative_public_restricted",
  "ear-copy public rejected (403)", `status=${r.status}`);
r = await user.post("/api/v1/projects", { title: "Verify Ear Copy Unlisted", workKind: "ear_copy", visibility: "unlisted" });
expect(r.status === 201, "ear-copy unlisted allowed", `status=${r.status}`);
console.log(`[info] verify work URL: ${base}/#/works/${pid}`);
NODE
then ok "HTTP smoke"; else ng "HTTP smoke"; fi

echo "== logs: no password / no draft source =="
logs="$("${DC[@]}" logs --no-color app worker 2>/dev/null)"
if printf '%s' "$logs" | grep -Fq -- "$MML_VERIFY_ADMIN_PASSWORD"; then
  ng "admin password found in logs"
else ok "admin password not in logs"; fi
if printf '%s' "$logs" | grep -Fq "cdefgab"; then
  ng "draft source body found in logs"
else ok "draft source body not in logs"; fi
info "log lines: $(printf '%s\n' "$logs" | wc -l)"

if [ "${VERIFY_CADDY:-0}" = "1" ]; then
  echo "== caddy profile (localhost certificate only) =="
  if [ -e Caddyfile ]; then
    info "./Caddyfile already exists; not overwriting. Skipping caddy check."
  else
    cp Caddyfile.example Caddyfile
    if MML_DOMAIN=localhost "${DC[@]}" --profile caddy up -d caddy; then
      sleep 3
      if curl -kfsS https://127.0.0.1/healthz >/dev/null; then
        ok "caddy https://127.0.0.1/healthz (local cert; public TLS unverified)"
      else ng "caddy https check"; fi
    else ng "caddy up"; fi
    info "作成した ./Caddyfile は確認後に削除してください (rm Caddyfile)"
  fi
else
  info "caddy check skipped (VERIFY_CADDY=1 で localhost 証明書のみ確認可能。公開ドメインTLSは別途未確認)"
fi

cat <<EOF

== ブラウザ確認チェックリスト (N3、自動化できない項目) ==
http://127.0.0.1:$PORT/ を開き、verify-admin / 設定したパスワードでログイン:
[ ] 公開作品「Verify Smoke Original」を開き、再生できる
[ ] 再生中、トレースハイライトが音に遅れず追随する (長い曲でも)
[ ] シークしてもハイライト位置が合う。編集時の再描画が重くない
[ ] 新規作成で種別「耳コピ」を選ぶと、一般公開不可の説明
    (限定公開でも原曲の権利問題は解消しない旨、ライセンスは
     投稿者の権利範囲に限る旨、CC許諾は原則取り消せない旨) が出て、
    公開範囲が限定公開へ寄る
[ ] 画面幅を狭めても崩れない (任意: 別ブラウザでも確認)

結果はこの出力全体 ([OK]/[FAIL] 行とチェックリストの結果) を
貼り返してください。パスワードは貼らないでください。
検証用インスタンスの後片付け (通常データには影響しません):
  bash scripts/verify-real-machine.sh --down
EOF

[ "$fail" -eq 0 ] && echo "== RESULT: automated checks passed ==" || echo "== RESULT: FAILURES above =="
exit "$fail"
