// Llama.cui — Chrome MV3 service worker (background)
// The chat panel talks to Ollama / Hive / Exa directly, so this worker only
// handles browser-side features: context menus, the omnibox keyword, opening
// the side panel, and putting model output back into the page selection.
//
// A service worker defines `chrome`, not `browser`; import the polyfill so the
// promise-based `browser.*` API used below is available.
importScripts("browser-polyfill.js");

console.log("[llamacui] service worker loaded");

// The local Ollama fork rejects requests whose Origin is a chrome-extension
// (it allows localhost/127.0.0.1/file/no-origin). Origin is a forbidden
// header that page code cannot touch, so strip it from the extension's
// local-server requests here. Dynamic rules don't survive a browser restart,
// so register them on every service-worker start and whenever the config
// changes (covers LAN hosts too).
//
// urlFilter note: "||host" is the domain anchor — it matches any port and
// path on that host. A trailing "|" would anchor the END of the URL and the
// rule would never match; do not add one.
async function registerOriginStripRules() {
  const hosts = new Set(["localhost", "127.0.0.1"]);
  try {
    const { llcuiConfig } = await browser.storage.local.get("llcuiConfig");
    for (const key of ["ollamaUrl", "strataUrl", "hiveUrl"]) {
      const url = llcuiConfig && llcuiConfig[key];
      if (!url) continue;
      try {
        const hostname = new URL(url).hostname;
        if (/^[a-z0-9.-]+$/i.test(hostname)) hosts.add(hostname);
      } catch (e) { /* not a parseable URL — ignore */ }
    }
  } catch (e) { /* storage unavailable — loopback rules only */ }

  const addRules = [];
  let id = 1;
  for (const host of hosts) {
    addRules.push({
      id: id++,
      priority: 1,
      // modifyHeaders uses `requestHeaders` (NOT `headers`) — the wrong field
      // name makes updateDynamicRules throw on validation, so no rule lands.
      action: { type: "modifyHeaders", requestHeaders: [{ header: "Origin", operation: "remove" }] },
      condition: { urlFilter: "||" + host, resourceTypes: ["xmlhttprequest", "other"] },
    });
  }
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1, 2, 3, 4, 5, 6],
      addRules,
    });
    console.log("[llamacui] origin-strip rules for:", [...hosts].join(", "));
  } catch (e) {
    console.error("[llamacui] DNR rules:", e);
  }
}
const rulesReady = registerOriginStripRules();
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.llcuiConfig) registerOriginStripRules();
});

async function getSelection() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !tab.id) return "";
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.getSelection().toString(),
    });
    return (results && results[0] && results[0].result) || "";
  } catch (e) {
    return "";
  }
}

async function getPageText(tabId) {
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      func: () => document.body.innerText,
    });
    return (results && results[0] && results[0].result) || "";
  } catch (e) {
    return "";
  }
}

// Page text from EVERY frame, concatenated — Outlook renders the mail in an
// iframe, so a top-frame-only read would miss it.
async function getPageTextAllFrames(tabId) {
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => (document.body ? document.body.innerText || "" : ""),
    });
    return (results || [])
      .map((r) => (typeof r.result === "string" ? r.result : ""))
      .filter((t) => t.trim())
      .join("\n\n");
  } catch (e) {
    return "";
  }
}

// Tidy a browser tab title into a document title: drop the unread-count
// prefix webmail adds ("(12) …") and the trailing app name.
function cleanTitle(t) {
  return (t || "")
    .replace(/^\s*\(\d+\)\s*/, "")
    .replace(/\s*[-–—]\s*(Outlook|Microsoft Outlook|Gmail)\s*$/i, "")
    .trim();
}

// ─────────────── Hive ingest ───────────────
// Store a snapshot (page text, email body, …) as a text document on the
// Hive server, in the signed-in user's default database — by convention
// the database named after the hiveUser configured in settings. The login
// handshake mirrors app.js: POST /login answers JSON { success } and sets
// a session cookie that credentials:"include" replays on the upload call.
async function ingestToHive(text, title) {
  const stored = await browser.storage.local.get("llcuiConfig");
  const cfg = stored.llcuiConfig || {};
  const hiveUrl = (cfg.hiveUrl || "").trim().replace(/\/+$/, "");
  if (!hiveUrl) throw new Error("Hive URL is not set in settings");
  if (!text || !text.trim()) throw new Error("nothing to ingest");
  const db = (cfg.hiveUser || "").trim()
    || (cfg.hiveDb && cfg.hiveDb !== "*" ? cfg.hiveDb : "default");
  const MAX_CHARS = 300000;
  const clipped = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text;

  const login = await fetch(hiveUrl + "/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
    body: JSON.stringify({ username: cfg.hiveUser || "", password: cfg.hivePass || "" }),
    credentials: "include",
  });
  const isJson = (login.headers.get("content-type") || "").includes("application/json");
  const loginData = isJson ? await login.json().catch(() => ({})) : {};
  if (!isJson || loginData.success !== true) {
    throw new Error("Hive login failed — check the Hive user/password in settings");
  }
  const res = await fetch(hiveUrl + "/api/databases/text", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dbName: db, title: title || "snapshot", text: clipped }),
    credentials: "include",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data && data.error) || "Hive upload failed (" + res.status + ")");
  return { db, entries: data.entries };
}

// Toolbar-icon badge feedback for menu-triggered ingests — this action
// opens no panel, so the badge (✓ / !) is the only confirmation.
function flashBadge(tabId, mark, color) {
  const act = browser.action || browser.browserAction;
  if (!act || !act.setBadgeText) return;
  try { act.setBadgeBackgroundColor({ tabId, color }); } catch (e) {}
  try { act.setBadgeText({ tabId, text: mark }); } catch (e) {}
  setTimeout(() => { try { act.setBadgeText({ tabId, text: "" }); } catch (e) {} }, 2500);
}

async function runIngest(tabId, text, title) {
  try {
    const r = await ingestToHive(text, title);
    flashBadge(tabId, "✓", "#1a7f37");
    console.log(`[llamacui] ingested "${title}" → Hive "${r.db}" (${r.entries || "?"} slices)`);
  } catch (e) {
    flashBadge(tabId, "!", "#c62828");
    console.error("[llamacui] ingest failed:", e.message);
  }
}

// Runs a function in the active tab's page context. With allFrames it runs in
// every frame and returns the first frame where the op succeeded — that's the
// frame holding the real selection (e.g. Outlook renders the email body in an
// iframe, while the top frame only has a collapsed caret). When `pick` is
// given, the frame with the highest pick(result) wins instead (used to find
// the largest editor for insert-top).
async function execInTab(tabId, func, args = [], allFrames = false, pick) {
  const results = await browser.scripting.executeScript({ target: { tabId, allFrames }, func, args });
  if (!results || results.length === 0) return undefined;
  if (!allFrames) return results[0] ? results[0].result : undefined;
  const ok = [];
  for (const r of results) {
    if (r && r.result && r.result.ok) ok.push(r.result);
  }
  if (ok.length === 0) return results[0] ? results[0].result : undefined;
  if (!pick) return ok[0];
  return ok.reduce((a, b) => (pick(b) > pick(a) ? b : a));
}

// Page-side helper. "save" stashes the current selection's Range on window so
// it can be reused after the page loses focus; "replace" swaps the saved range
// for the given text (used to put the model's output back into the page).
function selectionOp(mode, text) {
  if (mode === "save") {
    const sel = window.getSelection();
    // Only a real (non-collapsed) selection wins — with allFrames a bare caret
    // in the top frame would otherwise beat the selection in an iframe. Frames
    // without a selection get their stale range cleared so a later replace
    // can't hit a selection from an older request.
    if (!sel || sel.rangeCount === 0 || sel.toString().trim() === "") {
      window.__llcuiRange = null;
      return { ok: false };
    }
    window.__llcuiRange = sel.getRangeAt(0).cloneRange();
    return { ok: true };
  }
  if (mode === "insert-top") {
    // "Draft a reply": put the text at the very top of this frame's largest
    // contenteditable — Outlook's reply box, above the signature and the
    // quoted thread. `area` lets the background pick the biggest editor
    // across frames.
    const editors = Array.from(document.querySelectorAll('[contenteditable="true"]'));
    let best = null, bestArea = 0;
    for (const ed of editors) {
      const r = ed.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) { bestArea = area; best = ed; }
    }
    if (!best) return { ok: false, error: "no-editor" };
    try {
      const range = document.createRange();
      range.selectNodeContents(best);
      range.collapse(true); // very start of the editor
      const frag = document.createDocumentFragment();
      let last = null;
      for (const line of text.split("\n")) {
        const d = document.createElement("div");
        d.textContent = line || " ";
        frag.appendChild(d);
        last = d;
      }
      const sep = document.createElement("div");
      sep.textContent = " ";
      frag.appendChild(sep);
      range.insertNode(frag);
      // Leave the caret just after the inserted block.
      const sel = window.getSelection();
      sel.removeAllRanges();
      const cr = document.createRange();
      cr.setStartAfter(last);
      cr.collapse(true);
      sel.addRange(cr);
      return { ok: true, area: bestArea };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  const range = window.__llcuiRange;
  if (!range) return { ok: false, error: "no-saved-selection" };
  try {
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    const r = document.createRange();
    r.setStartAfter(node);
    r.collapse(true);
    sel.addRange(r);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Context-menu actions. `replace: true` puts the model's output back over the
// selected text; otherwise the answer is shown in the chat panel.
const ACTIONS = {
  "llcui-edit-grammar":  { id: "llcui-edit-grammar",  label: "Fix grammar",        group: "edit", replace: true,  coprompt: "Fix the grammar and spelling of the following text. Return ONLY the corrected text — no explanations, no quotes, no commentary.\n\n" },
  "llcui-edit-improve":  { id: "llcui-edit-improve",  label: "Grammar & improve",  group: "edit", replace: true,  coprompt: "Fix the grammar and spelling of the following text and improve its clarity and flow. Return ONLY the final text — no explanations or commentary.\n\n" },
  "llcui-edit-shorten":  { id: "llcui-edit-shorten",  label: "Shorten",            group: "edit", replace: true,  coprompt: "Make the following text more concise while keeping the essential meaning. Return ONLY the shortened text.\n\n" },
  "llcui-und-explain":   { id: "llcui-und-explain",   label: "Explain",            group: "und",  replace: false, coprompt: "Explain the following text clearly, in simple language, with examples where helpful.\n\n" },
  "llcui-und-summarize": { id: "llcui-und-summarize", label: "Summarize",          group: "und",  replace: false, coprompt: "Summarize the following text in 2-3 sentences.\n\n" },
  "llcui-mail-reply":    { id: "llcui-mail-reply",    label: "Draft a reply",      group: "mail", replace: false, insert: "top", coprompt: "TASK: Draft a REPLY to the email at the end of this message. You are the person who RECEIVED that email, writing back to its sender.\n\nThis is NOT an editing task. Do NOT correct, rewrite, shorten, or improve the email, and do NOT summarize or explain it. Your only job is to write the reply.\n\nThe reply should be short (2-5 sentences), professional, a direct response to what the email says or asks, and in the same language and tone as the email.\n\nOutput ONLY the reply text — no labels, no quotes of the original, no subject line, no meta-commentary.\n\nEMAIL:\n" },
};
// ─────────────── message handlers ───────────────
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case "READY":
          // Panel pings on load: wakes a sleeping worker and holds the
          // response until the origin-strip rules are actually registered,
          // so the panel's first local request is never sent origin-less.
          await rulesReady;
          return { success: true };
        case "GET_SELECTION":
          return { success: true, text: await getSelection() };
        case "GET_ACTIONS":
          // The in-page menu (for pages that suppress the native context
          // menu, e.g. Outlook) fetches the action list from here so the
          // labels/prompts stay a single source of truth.
          return { success: true, actions: Object.values(ACTIONS) };
        case "OPEN_PANEL":
          // In-page menu click: same pipeline as a native menu click. Pass the
          // sender's window so sidePanel.open() runs before any await — the
          // click's user gesture must still be fresh when it's called.
          await openPanel(message.payload, sender && sender.tab ? sender.tab.windowId : undefined);
          return { success: true };
        case "PENDING_PROMPT":
          // store a prompt (from context menu / omnibox) for the panel to send
          await browser.storage.local.set({ llcuiPendingPrompt: message.prompt });
          return { success: true };
        case "PENDING_REQUEST":
          // store a full { prompt, replace } request for the panel to act on
          await browser.storage.local.set({ llcuiPendingRequest: message.request });
          return { success: true };
        case "REPLACE_SELECTION": {
          const tabs = await browser.tabs.query({ active: true, currentWindow: true });
          const tab = tabs && tabs[0];
          if (!tab || !tab.id) return { success: false, error: "no-tab" };
          // allFrames: the saved range (or the reply box) may live in an
          // iframe. insert-top picks the frame with the largest editor.
          const mode = message.mode || "replace";
          const pick = mode === "insert-top" ? (r) => (r && r.area) || 0 : undefined;
          const result = await execInTab(tab.id, selectionOp, [mode, message.text], true, pick);
          return { success: !!(result && result.ok), error: result && result.error };
        }
        case "INGEST": {
          // In-page menu ingest → Hive. The tab's own title (the email
          // subject in Outlook) beats the frame's usually-empty document.title.
          // scope "selection" marks selection-only ingests in the document title.
          let title = cleanTitle((sender && sender.tab && sender.tab.title) || message.title);
          if (message.scope === "selection" && title) title += " (selection)";
          const r = await ingestToHive(message.text, title);
          return { success: true, db: r.db, entries: r.entries };
        }
        default:
          return { success: false, error: "unknown message " + message.type };
      }
    } catch (e) {
      return { success: false, error: e.message };
    }
  })().then(sendResponse);
  return true; // async
});

// ─────────────── UI triggers ───────────────
// Open the side panel, optionally with a payload (a plain prompt string or a
// { prompt, replace, ... } request object) the panel will pick up.
//
// chrome.sidePanel.open() only works while the triggering user gesture is
// still fresh, and every await can let that transient activation lapse. So:
//   1. start the storage write WITHOUT awaiting it,
//   2. call sidePanel.open() immediately — using the caller's windowId when
//      known, to avoid a tabs.query await before the call,
//   3. await the storage write.
// The panel's init() is slow (it fetches the model list) so the payload is
// long since written by the time checkPendingPrompt() reads storage.
async function openPanel(payload, windowId) {
  let setPromise = null;
  if (payload) {
    setPromise = (typeof payload === "string")
      ? browser.storage.local.set({ llcuiPendingPrompt: payload })
      : browser.storage.local.set({ llcuiPendingRequest: payload });
  }
  if (windowId == null) {
    const tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    windowId = tabs && tabs[0] ? tabs[0].windowId : (await browser.windows.getCurrent()).id;
  }
  try {
    await chrome.sidePanel.open({ windowId });
  } catch (e) {
    console.error("sidePanel.open:", e);
  }
  if (setPromise) {
    try { await setPromise; } catch (e) {}
  }
}

// A plain click on the toolbar icon opens the side panel directly. Let Chrome
// handle it natively (openPanelOnActionClick) — it's more reliable than an
// onClicked listener that calls sidePanel.open(), which can be dropped when
// the wake-up + tabs.query await lets the user-gesture context lapse. The
// payload flows (context menu, omnibox) still call openPanel() above.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// Build the right-click menu: a flat list of actions (no nested submenus).
// Each action is a top-level item; the browser auto-collapses several
// top-level items into a single "Llama.cui" parent, and the group (Edit /
// Understand) is shown as a title prefix.
//
// - `building` dedupes concurrent invocations (onInstalled/onStartup/load can
//   all fire); without it, two builders would call removeAll() and wipe each
//   other.
// - Each item is created in a try/catch so one bad option can't abort the menu.
let building = null;
async function buildMenus() {
  if (building) return building;
  building = (async () => {
    console.log("[llamacui] building context menus");
    const create = (opts) => browser.contextMenus.create(opts);
    try {
      await browser.contextMenus.removeAll();
    } catch (e) { /* first run: nothing to remove */ }

    let ok = 0;
    const safe = async (opts) => {
      try { await create(opts); ok++; }
      catch (e) { console.error("[llamacui] menu item failed:", opts.id, e); }
    };

    // Flat menu — no nested submenus. Each action is a top-level item; the
    // browser auto-collapses several top-level items into a single "Llama.cui"
    // parent, and the group is shown as a title prefix. (No `parentId` and no
    // `icons` — Chrome's contextMenus.create rejects both.)
    for (const a of Object.values(ACTIONS)) {
      const group = a.group === "edit" ? "Edit" : a.group === "mail" ? "Email" : "Understand";
      await safe({ id: a.id, title: `${group} — ${a.label}`, contexts: ["selection"] });
    }
    await safe({ id: "llcui-ask-selection", title: "Ask about this…", contexts: ["selection"] });
    await safe({ id: "llcui-ask-page", title: "Summarize this page", contexts: ["page"] });
    await safe({ id: "llcui-ingest-selection", title: "Ingest selection into Hive", contexts: ["selection"] });
    await safe({ id: "llcui-ingest-page", title: "Snapshot page into Hive", contexts: ["page"] });

    console.log("[llamacui] built " + ok + " context menu items");
  })();
  try {
    return await building;
  } finally {
    building = null;
  }
}

// Build the menu on load FIRST — the primary path. It must run even if an
// onInstalled/onStartup listener registration throws; an uncaught throw there
// would halt the rest of this top-level script (including the context-menu
// click handler below) and no menu items would ever be created.
buildMenus().catch((e) => console.error("[llamacui] buildMenus error:", e));

// Rebuild on install/startup too, when those events exist (covers a service
// worker that restarts without a fresh onInstalled event).
if (browser.runtime.onInstalled) browser.runtime.onInstalled.addListener(buildMenus);
if (browser.runtime.onStartup) browser.runtime.onStartup.addListener(buildMenus);

browser.contextMenus.onClicked.addListener((info, tab) => {
  (async () => {
    const id = info.menuItemId;
    const action = ACTIONS[id];

    if (action) {
      const text = info.selectionText;
      if (!text || !text.trim()) return;
      // Open the panel FIRST — sidePanel.open() needs the fresh user gesture,
      // and the selection-save below would otherwise let it lapse.
      const payload = { prompt: action.coprompt + text, replace: !!action.replace, label: action.label };
      if (action.insert) payload.insert = action.insert;
      await openPanel(payload, tab.windowId);
      if (action.replace) {
        // Save the selection's Range so the reply can replace it later.
        // allFrames: the selection may live in an iframe (Outlook's email body).
        await execInTab(tab.id, selectionOp, ["save"], true);
      }
      return;
    }

    if (id === "llcui-ask-selection") {
      const text = info.selectionText;
      if (!text || !text.trim()) return;
      // Put the selection in the input box so the user can ask anything.
      await openPanel({ prompt: "About this text:\n\n" + text, replace: false, ask: true, label: "Ask" }, tab.windowId);
      return;
    }

    if (id === "llcui-ask-page") {
      // Open the panel first (while the gesture is fresh), then fetch the page
      // text and store the request — the panel's slow init reads storage after
      // we've written it (and watchPendingRequests covers the already-open case).
      openPanel(null, tab.windowId);
      const text = await getPageText(tab.id);
      const snippet = text.length > 4000 ? text.slice(0, 4000) + "…" : text;
      await browser.storage.local.set({
        llcuiPendingRequest: { prompt: "Summarize this page content:\n\n" + snippet, replace: false, label: "Summarize page" },
      });
      return;
    }

    if (id === "llcui-ingest-selection") {
      // Just the selected text, not the whole page. Badge feedback, no panel.
      await runIngest(tab.id, info.selectionText || "", cleanTitle(tab.title) + " (selection)");
      return;
    }

    if (id === "llcui-ingest-page") {
      // Whole-page snapshot: every frame's text concatenated (the mail
      // lives in an iframe). Badge feedback, no panel.
      const text = await getPageTextAllFrames(tab.id);
      await runIngest(tab.id, text, cleanTitle(tab.title));
    }
  })();
});

// Omnibox: type "c <question>" to chat.
browser.omnibox.setDefaultSuggestion({ description: "Ask Llama.cui…" });
browser.omnibox.onInputEntered.addListener((text) => {
  openPanel(text.trim());
});
