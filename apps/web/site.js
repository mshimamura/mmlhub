/**
 * Phase 4 T5 public UI (docs/PHASE4_TASKS.md T5, PHASE4_API.md).
 * Plain ES module, no framework/CDN (ADR-0008 continuation).
 *
 * Hash routing: the static server has no SPA fallback, and an
 * unlisted token in the URL fragment is not sent to the server when
 * the page loads. API calls pass the token via X-Unlisted-Token
 * header (never ?token=), so it stays out of server logs; downloads
 * and token-protected audio are fetched as blobs for the same reason
 * (an <audio> element cannot set headers).
 *
 * XSS: user-controlled text (titles, descriptions, usernames, claim
 * text, ...) is only ever inserted via textContent / DOM APIs.
 * innerHTML is not used in this file at all. Source display goes
 * through the editor layers in app.js, which escape HTML.
 *
 * Viewing / download / reuse are separate concepts (A7): the UI
 * states this explicitly wherever downloads are offered. Reuse is
 * governed by the work's license, not by download availability.
 */

const $ = (id) => document.getElementById(id);
const editorApi = () => globalThis.__mmlEditor;

/* ---------------- labels (A6/A12; ids are the API's provisional ids) -- */

const LICENSES = {
  "all-rights-reserved": {
    name: "All Rights Reserved（全権利留保）",
    url: null,
    note: "再利用は許可されていません。閲覧・再生・ダウンロードができても、複製・改変・再配布等はできません。",
  },
  "cc-by-4.0": {
    name: "CC BY 4.0",
    url: "https://creativecommons.org/licenses/by/4.0/deed.ja",
    note: "表示（クレジット）を条件に再利用できます。条件の詳細はライセンス本文を確認してください。",
  },
  "cc-by-sa-4.0": {
    name: "CC BY-SA 4.0",
    url: "https://creativecommons.org/licenses/by-sa/4.0/deed.ja",
    note: "表示と継承（同じライセンスでの公開）を条件に再利用できます。詳細はライセンス本文を確認してください。",
  },
  "cc-by-nc-4.0": {
    name: "CC BY-NC 4.0",
    url: "https://creativecommons.org/licenses/by-nc/4.0/deed.ja",
    note: "表示を条件に、非営利目的で再利用できます。詳細はライセンス本文を確認してください。",
  },
  "cc-by-nc-sa-4.0": {
    name: "CC BY-NC-SA 4.0",
    url: "https://creativecommons.org/licenses/by-nc-sa/4.0/deed.ja",
    note: "表示と継承を条件に、非営利目的で再利用できます。詳細はライセンス本文を確認してください。",
  },
  "cc0-1.0": {
    name: "CC0 1.0",
    url: "https://creativecommons.org/publicdomain/zero/1.0/deed.ja",
    note: "投稿者が権利を放棄する意思表示をした作品です。詳細はライセンス本文を確認してください。",
  },
};
const LICENSE_IDS = Object.keys(LICENSES);

const WORK_KINDS = {
  original: "オリジナル",
  arrangement: "アレンジ",
  ear_copy: "耳コピ（再現）",
};
const VISIBILITIES = {
  public: "公開",
  unlisted: "限定公開（トークンURL）",
  private: "非公開（自分のみ）",
};
// Ear-copy policy (plan D initial stage, docs/EARCOPY_POLICY_OPTIONS.md):
// arrangement/ear_copy works cannot be public; unlisted/private only.
// The server enforces this; the UI only explains and pre-empts it.
const DERIVATIVE_KINDS = new Set(["arrangement", "ear_copy"]);
const LICENSE_SCOPE_NOTICE =
  "ライセンス表示は投稿者自身の権利範囲に限られ、第三者（原曲等）の" +
  "権利を許諾するものではありません。CCライセンスで公開した" +
  "バージョンの許諾は、条件を守る受領者に対して原則取り消せません。";
function derivativePolicyNotice(restricted) {
  if (!restricted) return null;
  return el("p", {
    class: "warn",
    text: "現在の投稿ポリシー（段階導入の初期段階）では、アレンジ／" +
      "耳コピ作品は一般公開できません。限定公開（トークンURL）か" +
      "非公開で投稿してください。限定公開でも原曲の権利問題が" +
      "解消するわけではありません。" + LICENSE_SCOPE_NOTICE,
  });
}
const MODERATION = {
  normal: "通常",
  hidden_by_admin: "管理者により非公開化中",
  deleted_by_admin: "管理者により削除済み",
};
const CLAIM_STATUSES = {
  received: "受付",
  under_review: "審査中",
  action_taken: "対応済み",
  rejected: "却下",
  restored: "復旧済み",
};
// Mirrors CLAIM_TRANSITIONS in the API; the server re-validates.
const CLAIM_TRANSITIONS = {
  received: ["under_review", "action_taken", "rejected"],
  under_review: ["action_taken", "rejected", "restored"],
  action_taken: ["restored"],
  rejected: [],
  restored: [],
};

/* ---------------- DOM helpers (textContent only) ---------------------- */

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2), value);
    } else if (key === "disabled" || key === "hidden" || key === "checked" ||
               key === "required" || key === "readOnly" || key === "selected") {
      node[key] = Boolean(value);
    } else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}
const h2 = (text) => el("h2", { class: "view-title", text });
const p = (text, cls) => el("p", { class: cls ?? null, text });
const link = (href, text, cls) => el("a", { href, text, class: cls ?? null });

function field(labelText, input, hint) {
  const label = el("label", { class: "form-field" }, [labelText, input]);
  if (hint) label.append(el("span", { class: "muted form-hint", text: hint }));
  return label;
}
function textInput(attrs = {}) {
  return el("input", { type: "text", ...attrs });
}
function selectInput(options, value, attrs = {}) {
  const select = el("select", attrs);
  for (const [v, label] of options) {
    select.append(el("option", { value: v, text: label, selected: v === value }));
  }
  select.value = value;
  return select;
}
const licenseSelect = (value) =>
  selectInput(LICENSE_IDS.map((id) => [id, LICENSES[id].name]), value ?? "all-rights-reserved");
const workKindSelect = (value, { placeholder = false } = {}) =>
  selectInput(
    [...(placeholder ? [["", "（選択してください）"]] : []),
     ...Object.entries(WORK_KINDS)],
    value ?? "",
    { required: true },
  );
const visibilitySelect = (value) =>
  selectInput(Object.entries(VISIBILITIES), value ?? "private");

function fmtDate(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString("ja-JP");
}
function fmtBytes(n) {
  if (n === null || n === undefined) return "-";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/* ---------------- API client ------------------------------------------ */

class ApiFailure extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function csrfToken() {
  // Double-submit cookie (non-HttpOnly by design, T2 notes); the
  // login/register response also returns it, but the cookie is the
  // copy that survives a page reload.
  const match = document.cookie.match(/(?:^|;\s*)mml_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : null;
}

async function api(method, path, { body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET") {
    const csrf = csrfToken();
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  if (token) headers["x-unlisted-token"] = token;
  const res = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  if (!res.ok) {
    const err = json?.error;
    throw new ApiFailure(
      res.status,
      typeof err === "object" ? err.code : "http_error",
      typeof err === "object" ? err.message : (err ?? `HTTP ${res.status}`),
      json ?? {},
    );
  }
  return json;
}

/** Download via fetch so the unlisted token travels in a header and
 *  API errors (e.g. download_disabled) can be shown instead of
 *  navigating to a JSON error page. */
async function download(path, fallbackName, token) {
  const headers = {};
  if (token) headers["x-unlisted-token"] = token;
  const res = await fetch(path, { headers, credentials: "same-origin" });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const json = await res.json();
      if (json?.error?.message) message = json.error.message;
    } catch { /* keep status */ }
    throw new ApiFailure(res.status, "download_failed", message);
  }
  const disposition = res.headers.get("content-disposition") ?? "";
  const nameMatch = disposition.match(/filename="([^"]+)"/);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: nameMatch?.[1] ?? fallbackName });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function fetchBlobUrl(path, token) {
  const headers = {};
  if (token) headers["x-unlisted-token"] = token;
  const res = await fetch(path, { headers, credentials: "same-origin" });
  if (!res.ok) throw new ApiFailure(res.status, "fetch_failed", `HTTP ${res.status}`);
  return URL.createObjectURL(await res.blob());
}

function errorBox(err) {
  const message = err instanceof ApiFailure
    ? `${err.message}（${err.code}）`
    : String(err?.message ?? err);
  return el("p", { class: "error-box", role: "alert", text: `エラー: ${message}` });
}

/* ---------------- shared fragments ------------------------------------ */

function licenseDisplay(licenseId) {
  const license = LICENSES[licenseId];
  if (!license) return el("span", { text: licenseId ?? "（未設定）" });
  const wrap = el("span");
  wrap.append(license.url
    ? el("a", { href: license.url, target: "_blank", rel: "noopener noreferrer", text: license.name })
    : document.createTextNode(license.name));
  return wrap;
}

function workKindDisplay(workKind) {
  const label = WORK_KINDS[workKind] ?? workKind ?? "-";
  return el("span", {}, [
    `${label} `,
    el("span", { class: "muted", text: "（投稿者申告）" }),
  ]);
}

/** The A7 three-way distinction, shown wherever downloads appear. */
function rightsNotice(project, licenseId) {
  const downloadOn = Boolean(project.sourceDownloadEnabled);
  const rows = [
    ["閲覧・再生", "このページでソース閲覧・再生・トレース表示ができます。"],
    ["ダウンロード", downloadOn
      ? "投稿者の設定により、ソース／成果物のダウンロードが許可されています。"
      : "投稿者の設定により、ダウンロードは無効です（閲覧・再生はできます）。"],
    ["再利用許可", "ダウンロードできることは、再利用してよいことを意味しません。" +
      "再利用可否は下のライセンス表示で決まります。"],
  ];
  const box = el("section", { class: "rights-box", "aria-label": "閲覧・ダウンロード・再利用について" });
  box.append(el("h3", { text: "閲覧／ダウンロード／再利用許可について" }));
  const dl = el("dl", { class: "rights-list" });
  for (const [term, desc] of rows) {
    dl.append(el("dt", { text: term }), el("dd", { text: desc }));
  }
  box.append(dl);
  const license = LICENSES[licenseId];
  const licenseLine = el("p", {}, ["ライセンス: ", licenseDisplay(licenseId)]);
  if (license) licenseLine.append(el("span", { class: "muted", text: ` — ${license.note}` }));
  box.append(licenseLine);
  box.append(p(LICENSE_SCOPE_NOTICE, "muted"));
  if (project.workKind && project.workKind !== "original") {
    box.append(p(
      "この作品はアレンジ／耳コピとして申告されています。原曲の権利は" +
      "作品ライセンスの選択では解消しません。",
      "muted",
    ));
  }
  return box;
}

function projectCard(project, { showState = false } = {}) {
  const card = el("article", { class: "work-card" });
  const title = el("h3", { class: "work-title" }, [
    link(`#/works/${encodeURIComponent(project.id)}`, project.title),
  ]);
  card.append(title);
  const meta = el("p", { class: "muted work-meta" });
  meta.append(
    "作者: ",
    link(`#/users/${encodeURIComponent(project.owner.username)}`,
         project.owner.displayName
           ? `${project.owner.displayName} (@${project.owner.username})`
           : `@${project.owner.username}`),
    ` / 公開: ${fmtDate(project.publishedAt)}`,
  );
  if (project.latestVersionNumber) meta.append(` / v${project.latestVersionNumber}`);
  card.append(meta);
  const badges = el("p", { class: "work-badges" }, [
    el("span", { class: "badge", text: WORK_KINDS[project.workKind] ?? project.workKind ?? "-" }),
    " ",
    el("span", { class: "badge", text: LICENSES[project.licenseId]?.name ?? project.licenseId ?? "-" }),
  ]);
  if (showState) {
    badges.append(" ", el("span", {
      class: "badge",
      text: VISIBILITIES[project.visibility] ?? project.visibility,
    }));
    if (project.moderationState && project.moderationState !== "normal") {
      badges.append(" ", el("span", {
        class: "badge badge-warn",
        text: MODERATION[project.moderationState] ?? project.moderationState,
      }));
    }
    if (!project.publishedAt) {
      badges.append(" ", el("span", { class: "badge", text: "未公開（下書き）" }));
    }
    if (project.publicVisibilityRestricted && project.visibility === "public") {
      badges.append(" ", el("span", {
        class: "badge badge-warn",
        text: "投稿ポリシーにより外部には非表示（限定公開／非公開へ変更してください）",
      }));
    }
  }
  card.append(badges);
  if (project.description) {
    card.append(el("p", { class: "work-desc", text: project.description }));
  }
  return card;
}

function pager(baseHash, offset, limit, total, hasNext) {
  const nav = el("nav", { class: "pager", "aria-label": "ページ" });
  const sep = baseHash.includes("?") ? "&" : "?";
  if (offset > 0) {
    nav.append(link(`${baseHash}${sep}offset=${Math.max(0, offset - limit)}`, "← 前へ"));
  }
  nav.append(el("span", {
    class: "muted",
    text: total !== null && total !== undefined
      ? ` ${offset + 1}–${Math.min(offset + limit, total)} / 全${total}件 `
      : ` ${offset + 1}件目から `,
  }));
  if (hasNext) {
    nav.append(link(`${baseHash}${sep}offset=${offset + limit}`, "次へ →"));
  }
  return nav;
}

/* ---------------- app state / routing --------------------------------- */

let me = null;               // publicUser of the viewer, or null
let postingPolicy = { derivativePublicAllowed: false }; // from /api/v1/me
let phase4Available = true;  // false when the API answers 503
let routeSeq = 0;            // guards async renders against navigation
let currentDraft = null;     // { id, autosaveTimer, syncedAttachments:Set }
let workAudioBlobUrl = null; // revoked when leaving/replacing a work
const unlistedTokens = new Map(); // projectId -> token, memory only (never persisted)

const VIEWS = ["home", "auth", "work", "user", "me", "draft", "admin", "editor"];

/** Return the full editor (toolbar/panels) and the player stack to
 *  their home in the standalone editor view. */
function returnEditorHome() {
  const full = $("editor-full");
  if (full.parentElement !== $("editor-home")) $("editor-home").append(full);
  const mount = $("editor-mount-editor");
  const wrap = $("editor-wrap");
  const player = $("player-section");
  if (wrap.parentElement !== mount) mount.append(wrap, player);
}

/** Work page: only the source stack + player move (read-only). */
function moveEditorTo(mount) {
  returnEditorHome();
  if (mount) mount.append($("editor-wrap"), $("player-section"));
}

/** Draft page: the whole editor (toolbar, attachments, panels) moves,
 *  so local preview compile stays available while editing a draft. */
function moveFullEditorTo(mount) {
  returnEditorHome();
  if (mount) mount.append($("editor-full"));
}

/** Flush a pending draft autosave instead of dropping the last edits. */
function flushPendingAutosave() {
  if (!currentDraft?.autosaveTimer) return;
  clearTimeout(currentDraft.autosaveTimer);
  currentDraft.autosaveTimer = null;
  const draftId = currentDraft.id;
  const source = editorApi()?.getSource();
  if (source !== undefined) {
    api("PUT", `/api/v1/projects/${encodeURIComponent(draftId)}/draft`, {
      body: { source },
    }).catch(() => { /* navigation proceeds; explicit save surfaces errors */ });
  }
}

function showView(name) {
  for (const view of VIEWS) $(`view-${view}`).hidden = view !== name;
  if (name !== "work" && name !== "draft") {
    editorApi()?.stopPlayback();
    returnEditorHome();
    if (workAudioBlobUrl) {
      URL.revokeObjectURL(workAudioBlobUrl);
      workAudioBlobUrl = null;
    }
  }
  if (name === "editor") editorApi()?.restoreLocalEditor();
  if (name !== "draft") {
    flushPendingAutosave();
    currentDraft = null;
  }
}

function renderAuthArea() {
  const area = $("auth-area");
  area.replaceChildren();
  $("nav-me").hidden = !me;
  $("nav-admin").hidden = me?.role !== "admin";
  if (!phase4Available) {
    area.append(el("span", { class: "muted", text: "（投稿機能は無効）" }));
    return;
  }
  if (me) {
    area.append(
      link(`#/users/${encodeURIComponent(me.username)}`, `@${me.username}`),
      " ",
      el("button", {
        type: "button",
        text: "ログアウト",
        onclick: async () => {
          try { await api("POST", "/api/v1/auth/logout", { body: {} }); }
          catch { /* session may already be gone; clear locally anyway */ }
          me = null;
          renderAuthArea();
          navigate("#/");
        },
      }),
    );
  } else {
    area.append(link("#/login", "ログイン"), " / ", link("#/register", "登録（招待制）"));
  }
}

async function refreshMe() {
  try {
    const { user } = await api("GET", "/api/v1/me");
    me = user;
    phase4Available = true;
  } catch (err) {
    me = null;
    if (err instanceof ApiFailure && err.status === 503) phase4Available = false;
  }
  renderAuthArea();
}

function parseRoute() {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [pathPart, queryPart] = raw.split("?", 2);
  const segments = pathPart.split("/").filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  return { segments, query: new URLSearchParams(queryPart ?? "") };
}

async function route() {
  const seq = ++routeSeq;
  const { segments, query } = parseRoute();
  const [head, arg, sub] = segments;
  try {
    if (segments.length === 0) await renderHome(seq, query);
    else if (head === "login") renderAuth(seq, "login");
    else if (head === "register") renderAuth(seq, "register");
    else if (head === "editor") { showView("editor"); }
    else if (head === "works" && arg) await renderWork(seq, arg, query);
    else if (head === "users" && arg) await renderUser(seq, arg);
    else if (head === "me" && segments.length === 1) await renderMe(seq, query);
    else if (head === "me" && arg === "projects" && segments[3] === "edit") {
      await renderDraft(seq, segments[2]);
    } else if (head === "admin") await renderAdmin(seq);
    else {
      showView("home");
      $("view-home").replaceChildren(
        h2("見つかりません"),
        p("指定されたページはありません。"),
        link("#/", "新着一覧へ"),
      );
    }
  } catch (err) {
    if (seq !== routeSeq) return;
    const view = VIEWS.map((v) => $(`view-${v}`)).find((v) => !v.hidden) ?? $("view-home");
    view.append(errorBox(err));
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);

/** Navigate without double-rendering when the hash actually changes. */
function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

/* ---------------- home: new works + search ---------------------------- */

async function renderHome(seq, query) {
  showView("home");
  const view = $("view-home");
  const q = query.get("q") ?? "";
  const offset = Math.max(0, Number(query.get("offset") ?? 0) || 0);
  const limit = 20;

  const searchInput = textInput({
    value: q,
    placeholder: "タイトル・説明・作者で検索",
    "aria-label": "検索",
  });
  const form = el("form", {
    class: "search-form",
    onsubmit: (e) => {
      e.preventDefault();
      const value = searchInput.value.trim();
      navigate(value ? `#/?q=${encodeURIComponent(value)}` : "#/");
    },
  }, [searchInput, el("button", { type: "submit", text: "検索" })]);

  view.replaceChildren(
    h2(q ? `検索結果: ${q}` : "新着作品"),
    form,
    p("公開作品はログインなしで閲覧・再生できます。投稿には招待コードが必要です。", "muted"),
  );
  if (!phase4Available) {
    view.append(
      p("投稿・共有機能（Phase 4 API）はこのサーバーでは無効です。エディタは利用できます。", "warn"),
      link("#/editor", "エディタを開く"),
    );
    return;
  }
  const listBox = el("div", { class: "work-list" }, [p("読み込み中…", "muted")]);
  view.append(listBox);
  try {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (q) params.set("q", q);
    const data = await api("GET", `/api/v1/projects?${params}`);
    if (seq !== routeSeq) return;
    listBox.replaceChildren();
    if (!data.projects.length) {
      listBox.append(p(q ? "該当する公開作品はありません。" : "まだ公開作品はありません。"));
    }
    for (const project of data.projects) listBox.append(projectCard(project));
    const base = q ? `#/?q=${encodeURIComponent(q)}` : "#/";
    listBox.append(pager(base, offset, limit, data.total,
                         offset + data.projects.length < data.total));
  } catch (err) {
    if (seq === routeSeq) listBox.replaceChildren(errorBox(err));
  }
}

/* ---------------- auth: login / register (invite) --------------------- */

function renderAuth(seq, mode) {
  showView("auth");
  const view = $("view-auth");
  if (me) {
    view.replaceChildren(
      h2("ログイン中"),
      p(`@${me.username} としてログインしています。`),
      link("#/me", "マイページへ"),
    );
    return;
  }
  const isRegister = mode === "register";
  const username = textInput({ required: true, autocomplete: "username", maxlength: "32" });
  const password = el("input", {
    type: "password",
    required: true,
    autocomplete: isRegister ? "new-password" : "current-password",
  });
  const displayName = textInput({ maxlength: "100", autocomplete: "nickname" });
  const email = el("input", { type: "email", maxlength: "254", autocomplete: "email" });
  const inviteCode = textInput({ autocomplete: "off" });
  const status = el("p", { role: "status" });

  const form = el("form", {
    class: "form",
    onsubmit: async (e) => {
      e.preventDefault();
      status.replaceChildren();
      const body = { username: username.value.trim(), password: password.value };
      if (isRegister) {
        if (displayName.value.trim()) body.displayName = displayName.value.trim();
        if (email.value.trim()) body.email = email.value.trim();
        if (inviteCode.value.trim()) body.inviteCode = inviteCode.value.trim();
      }
      try {
        const data = await api(
          "POST",
          isRegister ? "/api/v1/auth/register" : "/api/v1/auth/login",
          { body },
        );
        me = data.user;
        phase4Available = true;
        renderAuthArea();
        navigate("#/me");
      } catch (err) {
        status.replaceChildren(errorBox(err));
      }
    },
  });
  form.append(field("ユーザー名", username,
    isRegister ? "英数字と _ . - 、3〜32文字。登録後に変更できません。" : null));
  if (isRegister) {
    form.append(field("表示名（任意）", displayName));
    form.append(field("メールアドレス（任意）", email,
      "本人以外には公開されません。パスワード再発行の自動化は未実装です。"));
  }
  form.append(field("パスワード", password,
    isRegister ? "8文字以上（サーバー設定により変わる場合があります）。" : null));
  if (isRegister) {
    form.append(field("招待コード", inviteCode,
      "登録は招待制です。管理者から受け取ったコードを入力してください（1回のみ使用可）。"));
  }
  form.append(el("button", {
    type: "submit",
    class: "primary",
    text: isRegister ? "登録する" : "ログイン",
  }), status);

  view.replaceChildren(
    h2(isRegister ? "登録（招待制）" : "ログイン"),
    form,
    isRegister
      ? p("アカウントをお持ちの方はログインしてください。", "muted")
      : p("登録には招待コードが必要です。", "muted"),
    link(isRegister ? "#/login" : "#/register", isRegister ? "ログインへ" : "登録へ"),
  );
  void seq;
}

/* ---------------- work page ------------------------------------------- */

async function renderWork(seq, id, query) {
  showView("work");
  const view = $("view-work");
  const token = query.get("token") || null;
  view.replaceChildren(h2("作品"), p("読み込み中…", "muted"));

  let project;
  try {
    ({ project } = await api("GET", `/api/v1/projects/${encodeURIComponent(id)}`, { token }));
  } catch (err) {
    if (seq !== routeSeq) return;
    view.replaceChildren(h2("作品が見つかりません"));
    if (err instanceof ApiFailure && err.status === 404) {
      view.append(p(
        "この作品は存在しないか、非公開・限定公開（トークンURLが必要）・" +
        "管理者による非公開化のいずれかです。限定公開の場合は、共有された" +
        "トークン付きURLから開いてください。",
      ));
    } else {
      view.append(errorBox(err));
    }
    view.append(link("#/", "新着一覧へ"));
    return;
  }
  if (seq !== routeSeq) return;

  const requestedVersion = Number(query.get("v") ?? 0) || null;
  const versionNumber = requestedVersion ?? project.latestVersionNumber;

  const head = el("div");
  head.append(el("h2", { class: "view-title", text: project.title }));
  const meta = el("p", { class: "muted" });
  meta.append(
    "作者: ",
    link(`#/users/${encodeURIComponent(project.owner.username)}`,
         project.owner.displayName
           ? `${project.owner.displayName} (@${project.owner.username})`
           : `@${project.owner.username}`),
    ` / 公開: ${fmtDate(project.publishedAt)} / 公開範囲: ${VISIBILITIES[project.visibility] ?? project.visibility}`,
  );
  head.append(meta);
  if (project.moderationState && project.moderationState !== "normal") {
    head.append(el("p", {
      class: "warn",
      text: `状態: ${MODERATION[project.moderationState] ?? project.moderationState}` +
        "（所有者・管理者にのみ表示されています）",
    }));
  }
  if (project.description) {
    head.append(el("p", { class: "work-desc", text: project.description }));
  }
  const kindLine = el("p", {}, ["種別申告: ", workKindDisplay(project.workKind)]);
  head.append(kindLine);
  if (project.isOwner) {
    head.append(el("p", {}, [
      link(`#/me/projects/${encodeURIComponent(project.id)}/edit`, "この作品の下書きを編集"),
    ]));
  }
  view.replaceChildren(head);

  if (!versionNumber) {
    view.append(p("まだ公開バージョンがありません（下書きのみ）。"));
    return;
  }

  // Version list + detail + source + trace. Trace/audio/source viewing
  // follow visibility only; downloads additionally follow the owner's
  // download setting (enforced by the API, mirrored in the UI).
  const base = `/api/v1/projects/${encodeURIComponent(id)}/versions/${versionNumber}`;
  let versions = [];
  let detail = null;
  let sourceData = null;
  let trace = null;
  let traceError = null;
  try {
    const [versionsRes, detailRes, sourceRes] = await Promise.all([
      api("GET", `/api/v1/projects/${encodeURIComponent(id)}/versions`, { token }),
      api("GET", base, { token }),
      api("GET", `${base}/source`, { token }),
    ]);
    versions = versionsRes.versions;
    detail = detailRes.version;
    sourceData = sourceRes;
  } catch (err) {
    if (seq !== routeSeq) return;
    view.append(errorBox(err));
    return;
  }
  try {
    trace = await api("GET", `${base}/trace`, { token });
  } catch (err) {
    traceError = err;
  }
  if (seq !== routeSeq) return;

  const versionLine = el("p", {}, [
    `バージョン v${detail.versionNumber}（${fmtDate(detail.createdAt)}）` +
    ` / backend: ${detail.backendId} ${detail.backendVersion}` +
    ` / ソース文字コード: ${detail.sourceEncoding}`,
  ]);
  if (versions.length > 1) {
    const select = selectInput(
      versions.map((v) => [String(v.versionNumber),
        `v${v.versionNumber}（${fmtDate(v.createdAt)}）`]),
      String(versionNumber),
      {
        "aria-label": "バージョン選択",
        onchange: (e) => {
          const params = new URLSearchParams();
          if (token) params.set("token", token);
          params.set("v", e.target.value);
          location.hash = `#/works/${encodeURIComponent(id)}?${params}`;
        },
      },
    );
    versionLine.append(" ", select);
  }
  view.append(versionLine);
  if (detail.changelog) {
    view.append(el("p", {}, ["変更メモ: ", detail.changelog]));
  }

  view.append(rightsNotice(project, detail.licenseId));

  // Player + read-only source with trace highlight (editor stack).
  const mount = el("div", { class: "editor-mount" });
  const traceNote = el("p", { class: "muted", role: "status" });
  view.append(el("h3", { text: "再生・ソース閲覧" }), traceNote, mount);
  moveEditorTo(mount);

  const sourceText = sourceData.source ?? decodeBase64Text(
    sourceData.sourceBase64, sourceData.sourceEncoding,
  );
  let audioUrl = `${base}/audio`;
  if (token) {
    // <audio> cannot send the token header; fetch as blob instead of
    // putting the token in a URL that would land in server logs.
    traceNote.textContent = "音声を読み込み中…";
    try {
      audioUrl = await fetchBlobUrl(audioUrl, token);
      if (seq !== routeSeq) { URL.revokeObjectURL(audioUrl); return; }
      workAudioBlobUrl = audioUrl;
    } catch (err) {
      if (seq !== routeSeq) return;
      audioUrl = null;
      traceNote.replaceChildren(errorBox(err));
    }
  }
  const traceApplied = editorApi().loadPublished({
    source: sourceText,
    trace,
    expectedSourceHash: detail.sourceHash,
    audioUrl,
  });
  if (trace && traceApplied) {
    traceNote.textContent =
      `トレース精度: ${trace.precision}` +
      (trace.precisionNotes?.length ? `（${trace.precisionNotes.join(" / ")}）` : "") +
      (trace.locationSemantics === "macro-definition"
        ? "。マクロ音符は定義位置をハイライトしています（呼出位置は保持されません）。"
        : "。");
  } else if (trace && !traceApplied) {
    traceNote.textContent =
      "トレースのソースハッシュがこのバージョンと一致しないため、ハイライトは表示しません。";
  } else {
    traceNote.textContent = traceError
      ? "このバージョンのトレースは取得できませんでした。再生とソース閲覧はできます。"
      : "トレースはありません。";
  }
  if (trace?.partLoops?.length && !trace.loop) {
    traceNote.append(el("span", {
      text: " パートごとにループ区間が異なるため、WAV全体のループ再生は提供しません。",
    }));
  }
  const audio = $("audio");
  let audioErrorShown = false;
  audio.onerror = () => {
    if (seq === routeSeq && audioUrl && !audioErrorShown) {
      audioErrorShown = true;
      traceNote.append(el("span", {
        class: "warn",
        text: " 音声の読み込みに失敗しました（生成に時間がかかる場合があります。再読み込みしてください）。",
      }));
    }
  };

  // Downloads (setting-dependent). Buttons stay visible but disabled
  // with the reason when downloads are off, so the distinction from
  // viewing/reuse is visible rather than hidden.
  const downloadBox = el("section", { class: "download-box" });
  downloadBox.append(el("h3", { text: "ダウンロード" }));
  downloadBox.append(p(
    "ダウンロードできることは、再利用してよいことを意味しません。" +
    "再利用可否は上のライセンス表示に従ってください。",
    "muted",
  ));
  const status = el("p", { role: "status" });
  const addDownload = (label, path, filename, enabled, disabledReason) => {
    const btn = el("button", {
      type: "button",
      text: label,
      disabled: !enabled,
      title: enabled ? "" : disabledReason,
      onclick: async () => {
        btn.disabled = true;
        status.replaceChildren();
        try {
          await download(path, filename, token);
        } catch (err) {
          status.replaceChildren(errorBox(err));
        } finally {
          btn.disabled = !enabled;
        }
      },
    });
    const row = el("p", {}, [btn]);
    if (!enabled && disabledReason) {
      row.append(el("span", { class: "muted", text: ` ${disabledReason}` }));
    }
    downloadBox.append(row);
  };
  const dlEnabled = Boolean(
    project.sourceDownloadEnabled || project.isOwner || me?.role === "admin",
  );
  const dlReason = "投稿者の設定によりダウンロードは無効です（閲覧・再生はできます）。";
  addDownload(
    detail.files?.length
      ? "ソース＋添付をダウンロード（zip）"
      : "ソースをダウンロード（main.muc）",
    `${base}/source/download`,
    "main.muc",
    dlEnabled,
    dlReason,
  );
  for (const artifact of detail.artifacts ?? []) {
    const enabled = dlEnabled && artifact.available !== false &&
      artifact.downloadEnabled !== false;
    addDownload(
      `${artifact.filename}（${artifact.kind}, ${fmtBytes(artifact.sizeBytes)}）`,
      `${base}/artifacts/${encodeURIComponent(artifact.kind)}`,
      artifact.filename,
      enabled,
      artifact.available === false
        ? "この成果物はこのバージョンでは生成できませんでした。"
        : dlReason,
    );
  }
  downloadBox.append(status);
  view.append(downloadBox);

  if (detail.files?.length) {
    const filesBox = el("section");
    filesBox.append(el("h3", { text: "添付ファイル（音色・PCM等）" }));
    const ul = el("ul");
    for (const file of detail.files) {
      ul.append(el("li", {
        text: `${file.path}（${fmtBytes(file.sizeBytes)}）`,
      }));
    }
    filesBox.append(ul);
    view.append(filesBox);
  }
}

function decodeBase64Text(base64, encoding) {
  const bytes = Uint8Array.from(atob(base64 ?? ""), (c) => c.charCodeAt(0));
  try {
    return new TextDecoder(encoding === "shift_jis" ? "shift_jis" : "utf-8")
      .decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
async function fileToBase64(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/* ---------------- user page ------------------------------------------- */

async function renderUser(seq, username) {
  showView("user");
  const view = $("view-user");
  view.replaceChildren(h2(`@${username}`), p("読み込み中…", "muted"));
  try {
    const data = await api("GET", `/api/v1/users/${encodeURIComponent(username)}`);
    if (seq !== routeSeq) return;
    const title = data.user.displayName
      ? `${data.user.displayName} (@${data.user.username})`
      : `@${data.user.username}`;
    view.replaceChildren(
      h2(title),
      p(`登録: ${fmtDate(data.user.createdAt)}`, "muted"),
      el("h3", { text: "公開作品" }),
    );
    if (!data.projects.length) view.append(p("公開作品はまだありません。"));
    const list = el("div", { class: "work-list" });
    for (const project of data.projects) list.append(projectCard(project));
    view.append(list);
  } catch (err) {
    if (seq !== routeSeq) return;
    view.replaceChildren(h2("ユーザーが見つかりません"), errorBox(err),
                         link("#/", "新着一覧へ"));
  }
}

/* ---------------- my page --------------------------------------------- */

async function renderMe(seq, query) {
  showView("me");
  const view = $("view-me");
  if (!me) {
    view.replaceChildren(
      h2("マイページ"),
      p("ログインが必要です。"),
      link("#/login", "ログインへ"),
    );
    return;
  }
  const offset = Math.max(0, Number(query.get("offset") ?? 0) || 0);
  const limit = 20;
  view.replaceChildren(h2("マイページ"), p("読み込み中…", "muted"));

  let projectsData;
  try {
    const [meRes, projectsRes] = await Promise.all([
      api("GET", "/api/v1/me"),
      api("GET", `/api/v1/me/projects?limit=${limit}&offset=${offset}`),
    ]);
    me = meRes.user;
    postingPolicy = meRes.postingPolicy ?? { derivativePublicAllowed: false };
    renderAuthArea();
    projectsData = projectsRes;
  } catch (err) {
    if (seq === routeSeq) view.replaceChildren(h2("マイページ"), errorBox(err));
    return;
  }
  if (seq !== routeSeq) return;

  view.replaceChildren(h2(`マイページ（@${me.username}）`));
  if (me.status === "posting_suspended") {
    view.append(el("p", {
      class: "warn",
      text: "現在、投稿・公開が停止されています。ログインと閲覧はできます。",
    }));
  }

  // Profile + password.
  const displayName = textInput({ value: me.displayName ?? "", maxlength: "100" });
  const email = el("input", { type: "email", value: me.email ?? "", maxlength: "254" });
  const profileStatus = el("p", { role: "status" });
  const profileForm = el("form", {
    class: "form",
    onsubmit: async (e) => {
      e.preventDefault();
      profileStatus.replaceChildren();
      try {
        const data = await api("PATCH", "/api/v1/me", {
          body: {
            displayName: displayName.value.trim() || null,
            email: email.value.trim() || null,
          },
        });
        me = data.user;
        profileStatus.append(el("span", { text: "保存しました。" }));
      } catch (err) {
        profileStatus.replaceChildren(errorBox(err));
      }
    },
  }, [
    field("表示名", displayName),
    field("メールアドレス", email, "本人以外には公開されません。"),
    el("button", { type: "submit", text: "プロフィールを保存" }),
    profileStatus,
  ]);

  const currentPassword = el("input", { type: "password", required: true, autocomplete: "current-password" });
  const newPassword = el("input", { type: "password", required: true, autocomplete: "new-password" });
  const passwordStatus = el("p", { role: "status" });
  const passwordForm = el("form", {
    class: "form",
    onsubmit: async (e) => {
      e.preventDefault();
      passwordStatus.replaceChildren();
      try {
        await api("POST", "/api/v1/me/password", {
          body: { currentPassword: currentPassword.value, newPassword: newPassword.value },
        });
        currentPassword.value = "";
        newPassword.value = "";
        passwordStatus.append(el("span", {
          text: "パスワードを変更しました（他のセッションは失効しました）。",
        }));
      } catch (err) {
        passwordStatus.replaceChildren(errorBox(err));
      }
    },
  }, [
    field("現在のパスワード", currentPassword),
    field("新しいパスワード", newPassword),
    el("button", { type: "submit", text: "パスワードを変更" }),
    passwordStatus,
  ]);

  const profileBox = el("section", {}, [
    el("h3", { text: "プロフィール" }),
    p(`ユーザー名: @${me.username}（変更不可） / 役割: ${me.role} / 登録: ${fmtDate(me.createdAt)}`, "muted"),
    profileForm,
    el("h3", { text: "パスワード変更" }),
    passwordForm,
  ]);
  view.append(profileBox);

  // New project.
  const newTitle = textInput({ required: true, maxlength: "200" });
  const newDescription = el("textarea", { rows: "3", maxlength: "5000" });
  const newWorkKind = workKindSelect("", { placeholder: true });
  const newVisibility = visibilitySelect("private");
  const newLicense = licenseSelect("all-rights-reserved");
  const newDownload = el("input", { type: "checkbox", checked: true });
  const newPolicyNotice = el("div");
  const syncNewPolicy = () => {
    const restricted = !postingPolicy.derivativePublicAllowed &&
      DERIVATIVE_KINDS.has(newWorkKind.value);
    newPolicyNotice.replaceChildren(
      ...(restricted ? [derivativePolicyNotice(true)] : []));
    if (restricted && newVisibility.value === "public") {
      newVisibility.value = "unlisted";
    }
  };
  newWorkKind.addEventListener("change", syncNewPolicy);
  newVisibility.addEventListener("change", syncNewPolicy);
  const newStatus = el("p", { role: "status" });
  const newForm = el("form", {
    class: "form",
    onsubmit: async (e) => {
      e.preventDefault();
      newStatus.replaceChildren();
      if (!newWorkKind.value) {
        newStatus.replaceChildren(errorBox(new Error("種別申告を選択してください。")));
        return;
      }
      try {
        const data = await api("POST", "/api/v1/projects", {
          body: {
            title: newTitle.value.trim(),
            description: newDescription.value,
            workKind: newWorkKind.value,
            visibility: newVisibility.value,
            licenseId: newLicense.value,
            sourceDownloadEnabled: newDownload.checked,
          },
        });
        if (data.unlistedToken) unlistedTokens.set(data.project.id, data.unlistedToken);
        navigate(`#/me/projects/${encodeURIComponent(data.project.id)}/edit`);
      } catch (err) {
        newStatus.replaceChildren(errorBox(err));
      }
    },
  }, [
    field("タイトル", newTitle),
    field("説明", newDescription),
    field("種別申告（必須）", newWorkKind,
      "オリジナル／アレンジ／耳コピを申告してください。原曲の権利はライセンス選択では解消しません。"),
    field("公開範囲", newVisibility,
      "公開はコンパイル成功後に有効になります。まず下書きとして作成されます。"),
    newPolicyNotice,
    field("ライセンス", newLicense,
      "既定は All Rights Reserved。" + LICENSE_SCOPE_NOTICE),
    el("label", { class: "form-field form-check" }, [
      newDownload,
      " ソース／成果物のダウンロードを許可する（閲覧・再生とは別設定。再利用可否はライセンスで決まります）",
    ]),
    el("button", { type: "submit", class: "primary", text: "下書きを作成して編集へ" }),
    newStatus,
  ]);
  view.append(el("section", {}, [el("h3", { text: "新しい作品" }), newForm]));

  // My projects.
  const listBox = el("section", {}, [el("h3", { text: "自分の作品" })]);
  if (!projectsData.projects.length) listBox.append(p("まだ作品がありません。"));
  for (const project of projectsData.projects) {
    const card = projectCard(project, { showState: true });
    const actions = el("p", { class: "work-actions" }, [
      link(`#/me/projects/${encodeURIComponent(project.id)}/edit`, "下書きを編集"),
    ]);
    if (project.publishedAt) {
      actions.append(" / ", link(`#/works/${encodeURIComponent(project.id)}`, "作品ページ"));
    }
    const deleteStatus = el("span", { role: "status" });
    actions.append(" / ", el("button", {
      type: "button",
      class: "danger",
      text: "削除",
      onclick: async () => {
        if (!confirm(`「${project.title}」を削除しますか？（ソフトデリートされ、猶予期間後に物理削除されます）`)) return;
        try {
          await api("DELETE", `/api/v1/projects/${encodeURIComponent(project.id)}`, { body: {} });
          route();
        } catch (err) {
          deleteStatus.replaceChildren(errorBox(err));
        }
      },
    }), deleteStatus);
    card.append(actions);
    listBox.append(card);
  }
  listBox.append(pager("#/me", offset, limit, null,
                       projectsData.projects.length === limit));
  view.append(listBox);
}

/* ---------------- draft editing -> compile -> publish ----------------- */

async function pollJob(jobId, statusEl, seq) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const { job } = await api("GET", `/api/v1/compile-jobs/${encodeURIComponent(jobId)}`);
    if (seq !== routeSeq) return job;
    statusEl.textContent = `ジョブ状態: ${job.status}`;
    if (["succeeded", "failed", "cancelled"].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error("ジョブの完了待ちがタイムアウトしました。");
}

function diagnosticsList(diagnostics) {
  const ul = el("ul", { class: "diagnostics" });
  if (!diagnostics?.length) {
    ul.append(el("li", { class: "muted", text: "診断はありません。" }));
    return ul;
  }
  for (const d of diagnostics) {
    const loc = d.sourceLocation;
    const label = loc ? `${loc.line}行${loc.column ?? "?"}列: ` : "";
    const li = el("li", {
      class: `diag-${d.severity}`,
      text: `[${d.severity}] ${label}${d.message}`,
    });
    if (loc) {
      li.classList.add("diag-loc");
      li.title = "クリックで該当位置へ移動";
      li.addEventListener("click", () => editorApi().jumpTo(loc.line, loc.column ?? 1));
    }
    ul.append(li);
  }
  return ul;
}

async function renderDraft(seq, id) {
  if (currentDraft && currentDraft.id !== id) flushPendingAutosave();
  showView("draft");
  const view = $("view-draft");
  if (!me) {
    view.replaceChildren(h2("下書き編集"), p("ログインが必要です。"),
                         link("#/login", "ログインへ"));
    return;
  }
  view.replaceChildren(h2("下書き編集"), p("読み込み中…", "muted"));

  let project;
  let draft;
  try {
    ({ project } = await api("GET", `/api/v1/projects/${encodeURIComponent(id)}`));
    ({ draft } = await api("GET", `/api/v1/projects/${encodeURIComponent(id)}/draft`));
  } catch (err) {
    if (seq !== routeSeq) return;
    view.replaceChildren(
      h2("下書きが見つかりません"),
      p("この下書きは存在しないか、あなたの作品ではありません。"),
      errorBox(err),
      link("#/me", "マイページへ"),
    );
    return;
  }
  if (seq !== routeSeq) return;

  currentDraft = { id, autosaveTimer: null, syncedAttachments: new Set() };

  const title = textInput({ value: project.title, required: true, maxlength: "200" });
  const description = el("textarea", { rows: "3", maxlength: "5000" });
  description.value = project.description ?? "";
  const workKind = workKindSelect(project.workKind);
  const visibility = visibilitySelect(project.visibility);
  const license = licenseSelect(draft.licenseId ?? project.licenseId);
  const downloadEnabled = el("input", {
    type: "checkbox",
    checked: Boolean(project.sourceDownloadEnabled),
  });
  const changelog = textInput({ maxlength: "2000", placeholder: "このバージョンの変更メモ（任意）" });
  const policyNotice = el("div");
  const syncPolicy = () => {
    const restricted = !project.derivativePublicAllowed &&
      DERIVATIVE_KINDS.has(workKind.value);
    const nodes = [];
    if (restricted) nodes.push(derivativePolicyNotice(true));
    if (restricted && visibility.value === "public") {
      nodes.push(el("p", {
        class: "warn",
        text: "この作品は現在「公開」設定ですが、投稿ポリシーにより" +
          "外部には表示されていません。保存するには公開範囲を" +
          "限定公開／非公開に変更してください（保存データ自体は" +
          "書き換えられていません）。",
      }));
    }
    policyNotice.replaceChildren(...nodes);
  };
  workKind.addEventListener("change", syncPolicy);
  visibility.addEventListener("change", syncPolicy);
  syncPolicy();
  const status = el("p", { role: "status" });
  const saveStatus = el("p", { class: "muted", role: "status" });
  const diagBox = el("div");
  const shareBox = el("div");

  const settingsForm = el("form", {
    class: "form",
    onsubmit: (e) => e.preventDefault(),
  }, [
    field("タイトル", title),
    field("説明", description),
    field("種別申告", workKind),
    field("公開範囲", visibility,
      "未公開の間は公開範囲を広げても外部には見えません。publish時に有効になります。"),
    policyNotice,
    field("ライセンス（次回publishに適用）", license,
      "既存バージョンのライセンスは変わりません。" + LICENSE_SCOPE_NOTICE),
    el("label", { class: "form-field form-check" }, [
      downloadEnabled,
      " ソース／成果物のダウンロードを許可する（閲覧・再生とは別。再利用可否はライセンスで決まります）",
    ]),
  ]);

  const mount = el("div", { class: "editor-mount" });
  const editorNote = p(
    "エディタ上部の「コンパイル」はブラウザ内プレビュー（再生・トレース確認）です。" +
    "下の「コンパイル確認」「publish」はサーバー側の下書きに対して実行されます。" +
    "エディタで選択した添付ファイルは、コンパイル確認／publish時に下書きへ同期されます。",
    "muted",
  );

  // Attachment list (server-side draft files).
  const filesBox = el("div");
  const renderFiles = (files) => {
    filesBox.replaceChildren(el("h3", { text: "下書きの添付ファイル" }));
    if (!files?.length) {
      filesBox.append(p("添付はありません。", "muted"));
      return;
    }
    const ul = el("ul");
    for (const file of files) {
      const li = el("li", {}, [
        `${file.path}（${fmtBytes(file.sizeBytes)}） `,
        el("button", {
          type: "button",
          text: "削除",
          onclick: async () => {
            try {
              await api(
                "DELETE",
                `/api/v1/projects/${encodeURIComponent(id)}/draft/files/` +
                  file.path.split("/").map(encodeURIComponent).join("/"),
                { body: {} },
              );
              const refreshed = await api(
                "GET", `/api/v1/projects/${encodeURIComponent(id)}/draft`,
              );
              renderFiles(refreshed.draft.files);
            } catch (err) {
              status.replaceChildren(errorBox(err));
            }
          },
        }),
      ]);
      ul.append(li);
    }
    filesBox.append(ul);
  };
  renderFiles(draft.files);

  const uploadFile = el("input", { type: "file" });
  const uploadPath = textInput({ placeholder: "相対パス（例: pcm/kick.wav）" });
  uploadFile.addEventListener("change", () => {
    if (uploadFile.files?.[0] && !uploadPath.value) {
      uploadPath.value = uploadFile.files[0].name;
    }
  });
  const uploadForm = el("form", {
    class: "form",
    onsubmit: async (e) => {
      e.preventDefault();
      const file = uploadFile.files?.[0];
      if (!file) return;
      status.replaceChildren();
      try {
        await api("POST", `/api/v1/projects/${encodeURIComponent(id)}/draft/files`, {
          body: {
            path: uploadPath.value.trim() || file.name,
            contentBase64: await fileToBase64(file),
          },
        });
        const refreshed = await api(
          "GET", `/api/v1/projects/${encodeURIComponent(id)}/draft`,
        );
        renderFiles(refreshed.draft.files);
        status.append(el("span", { text: "添付をアップロードしました。" }));
      } catch (err) {
        status.replaceChildren(errorBox(err));
      }
    },
  }, [
    field("添付ファイル", uploadFile),
    field("プロジェクト内相対パス", uploadPath,
      "サブディレクトリ可（.. や絶対パスは不可）。ソースの #voice/#pcm 参照と合わせてください。"),
    el("button", { type: "submit", text: "添付をアップロード" }),
  ]);

  async function saveSettingsAndSource() {
    const patched = await api("PATCH", `/api/v1/projects/${encodeURIComponent(id)}`, {
      body: {
        title: title.value.trim(),
        description: description.value,
        workKind: workKind.value,
        visibility: visibility.value,
        sourceDownloadEnabled: downloadEnabled.checked,
        licenseId: license.value,
      },
    });
    project = patched.project;
    if (patched.unlistedToken) showShareUrl(patched.unlistedToken);
    await api("PUT", `/api/v1/projects/${encodeURIComponent(id)}/draft`, {
      body: { source: editorApi().getSource(), licenseId: license.value },
    });
    saveStatus.textContent = `保存しました（${new Date().toLocaleTimeString("ja-JP")}）`;
  }

  async function syncEditorAttachments() {
    const files = editorApi().getAttachedFiles();
    for (const file of files) {
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (currentDraft?.syncedAttachments.has(key)) continue;
      await api("POST", `/api/v1/projects/${encodeURIComponent(id)}/draft/files`, {
        body: { path: file.name, contentBase64: await fileToBase64(file) },
      });
      currentDraft?.syncedAttachments.add(key);
    }
    if (files.length) {
      const refreshed = await api(
        "GET", `/api/v1/projects/${encodeURIComponent(id)}/draft`,
      );
      renderFiles(refreshed.draft.files);
    }
  }

  function showShareUrl(token) {
    unlistedTokens.set(id, token);
    const url = `${location.origin}${location.pathname}` +
      `#/works/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`;
    const input = textInput({ value: url, readOnly: true, class: "share-url" });
    shareBox.replaceChildren(
      el("p", {
        class: "warn",
        text: "限定公開URL（この画面でのみ表示されます。再発行すると旧URLは無効になります）:",
      }),
      input,
      el("button", {
        type: "button",
        text: "コピー",
        onclick: () => { input.select(); navigator.clipboard?.writeText(url); },
      }),
    );
  }

  const busy = (fn) => async () => {
    status.replaceChildren();
    diagBox.replaceChildren();
    try {
      await fn();
    } catch (err) {
      status.replaceChildren(errorBox(err));
      if (err instanceof ApiFailure && err.details?.job?.diagnostics) {
        diagBox.replaceChildren(
          el("h3", { text: "診断" }),
          diagnosticsList(err.details.job.diagnostics),
        );
      }
    }
  };

  const saveBtn = el("button", {
    type: "button",
    text: "設定と下書きを保存",
    onclick: busy(async () => {
      await saveSettingsAndSource();
      status.append(el("span", { text: "保存しました。" }));
    }),
  });

  const compileBtn = el("button", {
    type: "button",
    text: "コンパイル確認（サーバー）",
    onclick: busy(async () => {
      await saveSettingsAndSource();
      await syncEditorAttachments();
      const { job } = await api("POST", "/api/v1/compile-jobs", {
        body: { projectId: id },
      });
      const finished = await pollJob(job.id, status, seq);
      status.textContent = finished.status === "succeeded"
        ? "コンパイル成功（publishできます）。"
        : "コンパイル失敗。診断を確認してください。";
      diagBox.replaceChildren(el("h3", { text: "診断" }),
                              diagnosticsList(finished.diagnostics));
    }),
  });

  const publishBtn = el("button", {
    type: "button",
    class: "primary",
    text: "publish（公開バージョンを作成）",
    onclick: busy(async () => {
      if (!confirm(
        `「${title.value.trim()}」を ${VISIBILITIES[visibility.value]} で publish しますか？\n` +
        "コンパイル成功が必須で、成功時に不変バージョンが確定します。",
      )) return;
      await saveSettingsAndSource();
      await syncEditorAttachments();
      const data = await api("POST", `/api/v1/projects/${encodeURIComponent(id)}/publish`, {
        body: {
          visibility: visibility.value,
          licenseId: license.value,
          changelog: changelog.value.trim() || null,
          wait: false,
        },
      });
      if (data.unlistedToken) showShareUrl(data.unlistedToken);
      const finished = await pollJob(data.job.id, status, seq);
      diagBox.replaceChildren(el("h3", { text: "診断" }),
                              diagnosticsList(finished.diagnostics));
      if (finished.status !== "succeeded") {
        status.textContent =
          "publishできませんでした（コンパイル失敗）。バージョンも公開範囲も変更されていません。";
        return;
      }
      status.replaceChildren(el("span", {
        text: `publishしました（v${finished.versionNumber}）。`,
      }));
      const token = unlistedTokens.get(id);
      const workHash = visibility.value === "unlisted" && token
        ? `#/works/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`
        : `#/works/${encodeURIComponent(id)}`;
      status.append(" ", link(workHash, "作品ページを開く"));
      if (visibility.value === "unlisted" && !token) {
        status.append(el("span", {
          class: "muted",
          text: " 限定公開URLのトークンは再発行時にのみ表示されます。必要な場合は下の再発行を使ってください。",
        }));
      }
    }),
  });

  const rotateBtn = el("button", {
    type: "button",
    text: "限定公開トークンを再発行",
    onclick: busy(async () => {
      if (!confirm("トークンを再発行しますか？旧URLは即座に無効になります。")) return;
      const data = await api(
        "POST", `/api/v1/projects/${encodeURIComponent(id)}/unlisted-token`, { body: {} },
      );
      showShareUrl(data.unlistedToken);
      status.append(el("span", { text: "再発行しました。" }));
    }),
  });

  view.replaceChildren(
    h2(`下書き編集: ${project.title}`),
    project.moderationState && project.moderationState !== "normal"
      ? el("p", {
          class: "warn",
          text: `状態: ${MODERATION[project.moderationState] ?? project.moderationState}`,
        })
      : p("", "muted"),
    el("p", {}, [
      link("#/me", "← マイページ"),
      project.publishedAt
        ? el("span", {}, [" / ", link(`#/works/${encodeURIComponent(id)}`, "作品ページ")])
        : el("span", { class: "muted", text: " / 未公開（publishまで外部には見えません）" }),
    ]),
    settingsForm,
    editorNote,
    mount,
    saveStatus,
    el("div", { class: "action-row" }, [saveBtn, compileBtn, publishBtn, rotateBtn]),
    field("変更メモ（publish時）", changelog),
    status,
    shareBox,
    diagBox,
    filesBox,
    el("h3", { text: "添付の追加" }),
    uploadForm,
    p("タグ付けはAPIが未実装のため、この画面では扱いません。", "muted"),
  );

  moveFullEditorTo(mount);
  const sourceText = draft.source ?? decodeBase64Text(
    draft.sourceBase64, draft.sourceEncoding,
  );
  editorApi().loadDraftSource(sourceText);
  if (draft.sourceEncoding === "shift_jis") {
    saveStatus.textContent =
      "Shift_JISの下書きを表示用にデコードしています。保存するとUTF-8で保存されます。";
  }
  const storedToken = unlistedTokens.get(id);
  if (project.visibility === "unlisted" && storedToken) showShareUrl(storedToken);
}

/* ---------------- admin (minimal UI) ---------------------------------- */
/* Every mutation requires a reason (client-side check + API enforces
 * it and records admin_actions). The reason panel is shared: clicking
 * an action arms it, and only confirming with a non-empty reason
 * runs it. */

async function renderAdmin(seq) {
  showView("admin");
  const view = $("view-admin");
  if (me?.role !== "admin") {
    view.replaceChildren(
      h2("管理"),
      p(me ? "管理者権限が必要です。" : "ログインが必要です。"),
      me ? link("#/", "新着一覧へ") : link("#/login", "ログインへ"),
    );
    return;
  }

  const reasonPanel = el("section", { class: "reason-panel", hidden: true });
  const reasonLabel = el("p", { class: "reason-label" });
  const reasonInput = el("textarea", {
    rows: "3",
    placeholder: "理由（必須。管理操作記録に保存されます）",
    "aria-label": "理由",
  });
  const reasonStatus = el("p", { role: "status" });
  let pendingAction = null;
  const confirmBtn = el("button", {
    type: "button",
    class: "primary",
    text: "理由を記録して実行",
    onclick: async () => {
      const reason = reasonInput.value.trim();
      if (!reason) {
        reasonStatus.replaceChildren(errorBox(new Error("理由の入力が必須です。")));
        reasonInput.focus();
        return;
      }
      if (!pendingAction) return;
      confirmBtn.disabled = true;
      reasonStatus.replaceChildren();
      try {
        await pendingAction.run(reason);
        pendingAction = null;
        reasonPanel.hidden = true;
        reasonInput.value = "";
      } catch (err) {
        reasonStatus.replaceChildren(errorBox(err));
      } finally {
        confirmBtn.disabled = false;
      }
    },
  });
  reasonPanel.append(
    el("h3", { text: "管理操作の確認" }),
    reasonLabel,
    reasonInput,
    el("div", { class: "action-row" }, [
      confirmBtn,
      el("button", {
        type: "button",
        text: "キャンセル",
        onclick: () => { pendingAction = null; reasonPanel.hidden = true; },
      }),
    ]),
    reasonStatus,
  );
  const askReason = (label, run) => {
    pendingAction = { run };
    reasonLabel.textContent = label;
    reasonPanel.hidden = false;
    reasonPanel.scrollIntoView({ behavior: "smooth", block: "center" });
    reasonInput.focus();
  };

  const sections = {};
  const makeSection = (key, title) => {
    const body = el("div", {}, [p("読み込み中…", "muted")]);
    const section = el("section", { class: "admin-section" }, [
      el("h3", { text: title }), body,
    ]);
    sections[key] = body;
    return section;
  };

  view.replaceChildren(
    h2("管理"),
    p("すべての操作に理由が必須で、管理操作記録（追記のみ）に残ります。" +
      "ユーザー向け通報機能はありません。権利侵害申立ては管理者が記録します。", "muted"),
    reasonPanel,
    makeSection("projects", "作品"),
    makeSection("users", "ユーザー"),
    makeSection("invites", "招待コード"),
    makeSection("claims", "権利侵害申立て"),
    makeSection("actions", "管理操作記録"),
  );

  /* --- projects --- */
  const projectState = { q: "", moderationState: "", offset: 0 };
  async function loadProjects() {
    const body = sections.projects;
    const qInput = textInput({ value: projectState.q, placeholder: "タイトル・説明・作者" });
    const modSelect = selectInput(
      [["", "すべての状態"], ...Object.entries(MODERATION)],
      projectState.moderationState,
    );
    const form = el("form", {
      class: "search-form",
      onsubmit: (e) => {
        e.preventDefault();
        projectState.q = qInput.value.trim();
        projectState.moderationState = modSelect.value;
        projectState.offset = 0;
        loadProjects();
      },
    }, [qInput, modSelect, el("button", { type: "submit", text: "検索" })]);
    body.replaceChildren(form, p("読み込み中…", "muted"));
    try {
      const params = new URLSearchParams({
        limit: "20", offset: String(projectState.offset),
      });
      if (projectState.q) params.set("q", projectState.q);
      if (projectState.moderationState) {
        params.set("moderationState", projectState.moderationState);
      }
      const data = await api("GET", `/api/v1/admin/projects?${params}`);
      if (seq !== routeSeq) return;
      body.replaceChildren(form);
      if (!data.projects.length) body.append(p("該当する作品はありません。"));
      for (const project of data.projects) {
        const card = projectCard(project, { showState: true });
        card.append(el("p", { class: "muted", text: `ID: ${project.id}` }));
        const actions = el("p", { class: "work-actions" });
        const act = (label, path) => el("button", {
          type: "button",
          text: label,
          onclick: () => askReason(
            `${label}: 「${project.title}」(@${project.owner.username})`,
            async (reason) => {
              await api("POST", path, { body: { reason } });
              await loadProjects();
            },
          ),
        });
        const base = `/api/v1/admin/projects/${encodeURIComponent(project.id)}`;
        if (project.moderationState === "normal") {
          actions.append(act("非公開化", `${base}/hide`), " ");
        }
        if (project.moderationState === "hidden_by_admin") {
          actions.append(act("復旧", `${base}/restore`), " ");
        }
        if (project.moderationState !== "deleted_by_admin") {
          actions.append(act("管理者削除", `${base}/delete`));
        }
        card.append(actions);
        body.append(card);
      }
      body.append(adminPager(projectState, data.total, loadProjects));
    } catch (err) {
      if (seq === routeSeq) body.replaceChildren(form, errorBox(err));
    }
  }

  /* --- users --- */
  const userState = { q: "", offset: 0 };
  async function loadUsers() {
    const body = sections.users;
    const qInput = textInput({ value: userState.q, placeholder: "ユーザー名・表示名" });
    const form = el("form", {
      class: "search-form",
      onsubmit: (e) => {
        e.preventDefault();
        userState.q = qInput.value.trim();
        userState.offset = 0;
        loadUsers();
      },
    }, [qInput, el("button", { type: "submit", text: "検索" })]);
    body.replaceChildren(form, p("読み込み中…", "muted"));
    try {
      const params = new URLSearchParams({ limit: "20", offset: String(userState.offset) });
      if (userState.q) params.set("q", userState.q);
      const data = await api("GET", `/api/v1/admin/users?${params}`);
      if (seq !== routeSeq) return;
      body.replaceChildren(form);
      const ul = el("ul", { class: "admin-list" });
      for (const user of data.users) {
        const li = el("li", {}, [
          link(`#/users/${encodeURIComponent(user.username)}`, `@${user.username}`),
          ` ${user.displayName ?? ""} / 役割: ${user.role} / 状態: ${user.status}` +
            ` / 登録: ${fmtDate(user.createdAt)} `,
        ]);
        if (user.status === "posting_suspended") {
          li.append(el("button", {
            type: "button",
            text: "投稿停止を解除",
            onclick: () => askReason(
              `投稿停止解除: @${user.username}`,
              async (reason) => {
                await api("POST",
                  `/api/v1/admin/users/${encodeURIComponent(user.id)}/unsuspend-posting`,
                  { body: { reason } });
                await loadUsers();
              },
            ),
          }));
          if (user.postingSuspendedReason) {
            li.append(el("span", {
              class: "muted",
              text: ` （停止理由: ${user.postingSuspendedReason}）`,
            }));
          }
        } else if (user.role !== "admin" && user.status === "active") {
          li.append(el("button", {
            type: "button",
            text: "投稿停止",
            onclick: () => askReason(
              `投稿停止: @${user.username}（既存の公開作品はそのまま残ります）`,
              async (reason) => {
                await api("POST",
                  `/api/v1/admin/users/${encodeURIComponent(user.id)}/suspend-posting`,
                  { body: { reason } });
                await loadUsers();
              },
            ),
          }));
        }
        ul.append(li);
      }
      body.append(ul, adminPager(userState, data.total, loadUsers));
    } catch (err) {
      if (seq === routeSeq) body.replaceChildren(form, errorBox(err));
    }
  }

  /* --- invites --- */
  async function loadInvites() {
    const body = sections.invites;
    const days = el("input", { type: "number", min: "0", value: "30" });
    const issuedBox = el("div");
    const form = el("form", {
      class: "form",
      onsubmit: (e) => {
        e.preventDefault();
        askReason("招待コードを発行", async (reason) => {
          const data = await api("POST", "/api/v1/admin/invites", {
            body: { expiresInDays: Number(days.value), reason },
          });
          const input = textInput({ value: data.code, readOnly: true, class: "share-url" });
          issuedBox.replaceChildren(
            el("p", {
              class: "warn",
              text: `招待コード（この画面でのみ表示。期限: ${fmtDate(data.expiresAt)}）:`,
            }),
            input,
            el("button", {
              type: "button",
              text: "コピー",
              onclick: () => { input.select(); navigator.clipboard?.writeText(data.code); },
            }),
          );
          await loadInviteList();
        });
      },
    }, [
      field("有効日数（0で無期限）", days),
      el("button", { type: "submit", text: "招待コードを発行（理由入力へ）" }),
    ]);
    const listBox = el("div", {}, [p("読み込み中…", "muted")]);
    body.replaceChildren(form, issuedBox, listBox);

    async function loadInviteList() {
      try {
        const data = await api("GET", "/api/v1/admin/invites");
        if (seq !== routeSeq) return;
        const ul = el("ul", { class: "admin-list" });
        for (const invite of data.invites) {
          const li = el("li", {
            text: `${invite.status} / 発行: ${fmtDate(invite.createdAt)}` +
              ` by @${invite.createdBy ?? "-"}` +
              ` / 期限: ${fmtDate(invite.expiresAt)}` +
              (invite.usedBy ? ` / 使用: @${invite.usedBy}` : ""),
          });
          if (invite.status === "active") {
            li.append(" ", el("button", {
              type: "button",
              text: "失効",
              onclick: () => askReason("招待コードを失効", async (reason) => {
                await api("DELETE",
                  `/api/v1/admin/invites/${encodeURIComponent(invite.id)}`,
                  { body: { reason } });
                await loadInviteList();
              }),
            }));
          }
          ul.append(li);
        }
        listBox.replaceChildren(
          data.invites.length ? ul : p("招待コードはまだありません。"),
        );
      } catch (err) {
        if (seq === routeSeq) listBox.replaceChildren(errorBox(err));
      }
    }
    await loadInviteList();
  }

  /* --- rights claims --- */
  const claimState = { status: "", offset: 0 };
  async function loadClaims() {
    const body = sections.claims;
    const projectId = textInput({ placeholder: "対象作品ID", required: true });
    const claimantContact = textInput({
      placeholder: "申立人連絡先（管理者のみに表示）", required: true, maxlength: "500",
    });
    const claimDetail = el("textarea", {
      rows: "3", placeholder: "申立て内容", required: true, maxlength: "10000",
    });
    const createForm = el("form", {
      class: "form",
      onsubmit: (e) => {
        e.preventDefault();
        askReason(
          "権利侵害申立てを記録（記録だけでは非公開化されません）",
          async (reason) => {
            await api("POST", "/api/v1/admin/rights-claims", {
              body: {
                projectId: projectId.value.trim(),
                claimantContact: claimantContact.value.trim(),
                claimDetail: claimDetail.value,
                reason,
              },
            });
            await loadClaims();
          },
        );
      },
    }, [
      field("対象作品ID", projectId, "作品一覧のIDを貼ってください。"),
      field("申立人連絡先", claimantContact),
      field("申立て内容", claimDetail),
      el("button", { type: "submit", text: "申立てを記録（理由入力へ）" }),
    ]);
    const statusSelect = selectInput(
      [["", "すべての状態"], ...Object.entries(CLAIM_STATUSES)],
      claimState.status,
      {
        onchange: () => {
          claimState.status = statusSelect.value;
          claimState.offset = 0;
          loadClaims();
        },
      },
    );
    body.replaceChildren(createForm, el("p", {}, ["状態で絞り込み: ", statusSelect]),
                         p("読み込み中…", "muted"));
    try {
      const params = new URLSearchParams({ limit: "20", offset: String(claimState.offset) });
      if (claimState.status) params.set("status", claimState.status);
      const data = await api("GET", `/api/v1/admin/rights-claims?${params}`);
      if (seq !== routeSeq) return;
      body.replaceChildren(createForm, el("p", {}, ["状態で絞り込み: ", statusSelect]));
      if (!data.claims.length) body.append(p("申立てはありません。"));
      for (const claim of data.claims) {
        const card = el("article", { class: "work-card" });
        card.append(el("h4", {
          text: `${CLAIM_STATUSES[claim.status] ?? claim.status}: ${claim.projectTitle ?? claim.projectId}`,
        }));
        card.append(el("p", { class: "muted", text:
          `作品ID: ${claim.projectId} / 作品状態: ${MODERATION[claim.projectModerationState] ?? claim.projectModerationState ?? "-"}` +
          ` / 受付: ${fmtDate(claim.createdAt)}` +
          (claim.provisionalHiddenAt
            ? ` / 暫定非公開化: ${fmtDate(claim.provisionalHiddenAt)}` : ""),
        }));
        card.append(el("p", {}, ["申立人連絡先: ", claim.claimantContact]));
        card.append(el("p", { class: "work-desc", text: claim.claimDetail }));
        if (claim.decisionNote) {
          card.append(el("p", {}, ["判断メモ: ", claim.decisionNote]));
        }
        const nextStatuses = CLAIM_TRANSITIONS[claim.status] ?? [];
        if (nextStatuses.length) {
          const nextSelect = selectInput(
            nextStatuses.map((s) => [s, CLAIM_STATUSES[s] ?? s]),
            nextStatuses[0],
          );
          const decisionNote = textInput({ placeholder: "判断メモ（任意）", maxlength: "10000" });
          const provisionalHide = el("input", { type: "checkbox" });
          const restoreProject = el("input", { type: "checkbox" });
          card.append(el("div", { class: "form" }, [
            field("次の状態", nextSelect),
            field("判断メモ", decisionNote),
            el("label", { class: "form-field form-check" }, [
              provisionalHide, " 対象作品を暫定非公開化する（審査中／対応済みの場合のみ）",
            ]),
            el("label", { class: "form-field form-check" }, [
              restoreProject, " 対象作品を復旧する（却下／復旧済みの場合のみ）",
            ]),
            el("button", {
              type: "button",
              text: "状態を遷移（理由入力へ）",
              onclick: () => askReason(
                `申立て状態遷移: ${CLAIM_STATUSES[claim.status]} → ${CLAIM_STATUSES[nextSelect.value]}`,
                async (reason) => {
                  await api("PATCH",
                    `/api/v1/admin/rights-claims/${encodeURIComponent(claim.id)}`,
                    {
                      body: {
                        status: nextSelect.value,
                        decisionNote: decisionNote.value.trim() || null,
                        provisionalHide: provisionalHide.checked,
                        restoreProject: restoreProject.checked,
                        reason,
                      },
                    });
                  await loadClaims();
                  await loadProjects();
                },
              ),
            }),
          ]));
        } else {
          card.append(p("終端状態です（これ以上遷移できません）。", "muted"));
        }
        body.append(card);
      }
      body.append(adminPager(claimState, data.total, loadClaims));
    } catch (err) {
      if (seq === routeSeq) body.append(errorBox(err));
    }
  }

  /* --- audit log --- */
  const actionState = { offset: 0 };
  async function loadActions() {
    const body = sections.actions;
    body.replaceChildren(p("読み込み中…", "muted"));
    try {
      const data = await api(
        "GET", `/api/v1/admin/actions?limit=20&offset=${actionState.offset}`,
      );
      if (seq !== routeSeq) return;
      const ul = el("ul", { class: "admin-list" });
      for (const action of data.actions) {
        ul.append(el("li", {
          text: `${fmtDate(action.createdAt)} @${action.adminUsername} ` +
            `${action.action} ${action.targetType}:${action.targetId} — ${action.reason}`,
        }));
      }
      body.replaceChildren(
        data.actions.length ? ul : p("管理操作記録はまだありません。"),
        adminPager(actionState, data.total, loadActions),
      );
    } catch (err) {
      if (seq === routeSeq) body.replaceChildren(errorBox(err));
    }
  }

  await Promise.allSettled([
    loadProjects(), loadUsers(), loadInvites(), loadClaims(), loadActions(),
  ]);
}

function adminPager(state, total, reload) {
  const nav = el("nav", { class: "pager" });
  if (state.offset > 0) {
    nav.append(el("button", {
      type: "button",
      text: "← 前へ",
      onclick: () => { state.offset = Math.max(0, state.offset - 20); reload(); },
    }));
  }
  nav.append(el("span", {
    class: "muted",
    text: ` ${state.offset + 1}–${Math.min(state.offset + 20, total)} / 全${total}件 `,
  }));
  if (state.offset + 20 < total) {
    nav.append(el("button", {
      type: "button",
      text: "次へ →",
      onclick: () => { state.offset += 20; reload(); },
    }));
  }
  return nav;
}

/* ---------------- init ------------------------------------------------- */

// Draft autosave: only while a draft view is active. The editor's own
// input handler skips localStorage in external mode (app.js).
$("editor").addEventListener("input", () => {
  if (!currentDraft || $("view-draft").hidden) return;
  const draftId = currentDraft.id;
  clearTimeout(currentDraft.autosaveTimer);
  currentDraft.autosaveTimer = setTimeout(async () => {
    if (currentDraft?.id !== draftId) return;
    try {
      await api("PUT", `/api/v1/projects/${encodeURIComponent(draftId)}/draft`, {
        body: { source: editorApi().getSource() },
      });
      const saveStatus = $("view-draft").querySelector(".muted[role=status]");
      if (saveStatus && currentDraft?.id === draftId) {
        saveStatus.textContent =
          `下書きを自動保存しました（${new Date().toLocaleTimeString("ja-JP")}）`;
      }
    } catch {
      /* explicit save/publish surfaces errors; autosave stays quiet */
    }
  }, 2000);
});

await refreshMe();
await route();
