#!/usr/bin/env node
// The changes we make to billion-context's browser bundle
// (dist/agent/dsh-native-client.js). install.mjs applies them to the string it
// merges into lib/client.js, so every build derives the client from upstream
// again instead of keeping an older copy around.
//
//   B20. no upstream status banner — the proxy injected a red overlay panel
//        ("1 个上游不可用 · host · kind code ×N · 约 Ns 后重试") into
//        shell.overlay and polled GET /__bili/upstreams every 10s to feed it.
//        That panel restated what dsh already shows on the failed request, in
//        internal vocabulary, and could not be dismissed. The circuit breaker
//        behind it is gone as well (B19 in scripts/patch-bili-build.mjs), so the
//        panel has neither data nor purpose: the whole surface is removed here
//        rather than hidden behind a switch.
//
//   B21b. the embed probe's failure line reads in plain Chinese now.
//
// Every step checks its own anchors, so upstream moving this code stops the
// build instead of shipping a banner nobody asked for.
import { Script } from "node:vm";

// Check the entire removed surface, including its route. A partially removed
// bundle must fail rather than pass the idempotent branch with a live poll left.
export const BANNER_MARKERS = [
  "bili-upstreams", "upstreams_label", "upstreams_down_one", "upstreams_down_many",
  "upstream_retry_hint", "parseUpstreamHealth", "upstreamBanner", "UPSTREAM_POLL_MS",
  "/__bili/upstreams",
];

const count = (text, find) => text.split(find).length - 1;
const containsOrdinaryIframe = text => /createElement\)?\s*\(\s*["\']iframe["\']/.test(text);

const expectOne = (text, label, find) => {
  const hits = count(text, find);
  if (hits !== 1) {
    throw new Error(label + ": expected exactly one anchor, found " + hits + " — upstream changed, re-derive the patch");
  }
};

// Let V8 identify the first complete block, including nested templates, regexes
// and comments. A hand-written brace counter can cut a valid upstream function
// inside a template expression. Compilation does not execute the bundle.
// Artifact checks share this extractor so they also reject ambiguous anchors.
export const uniqueBlockSpan = (text, label, signature, { expression = false } = {}) => {
  const start = text.indexOf(signature);
  if (start < 0) throw new Error(label + ": signature not found — upstream changed, re-derive the patch");
  if (text.indexOf(signature, start + 1) >= 0) throw new Error(label + ": signature is not unique — upstream changed");
  const open = text.indexOf("{", start);
  if (open < 0) throw new Error(label + ": no block after the signature");
  for (let close = text.indexOf("}", open); close >= 0; close = text.indexOf("}", close + 1)) {
    const block = text.slice(start, close + 1);
    try {
      new Script(expression ? "(" + block + "\n)" : block + "\n");
      return { start, end: close + 1, block };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error(label + ": no complete block — upstream changed, re-derive the patch");
};

const removeBlock = (text, label, signature) => {
  const span = uniqueBlockSpan(text, label, signature);
  let end = span.end;
  while (text[end] === ";" || text[end] === "\r" || text[end] === "\n") end += 1;
  return text.slice(0, span.start) + text.slice(end);
};

const assertSyntax = (text) => {
  try {
    new Script(text);
  } catch (error) {
    throw new Error("client bundle does not parse — upstream changed: " + error.message);
  }
};

// Both locales carry the key, so each one has to disappear exactly twice.
const withoutKeys = (text, label, keys) => {
  let out = text;
  for (const key of keys) {
    const pattern = new RegExp('^[ \\t]*"' + key + '"[^\\n]*\\n', "gm");
    const hits = (out.match(pattern) ?? []).length;
    if (hits !== 2) throw new Error(label + ": key " + key + " appears " + hits + " times, expected 2 (zh + en)");
    out = out.replace(pattern, "");
  }
  return out;
};

// Rewrite one probe_error value, keeping the JSON escaping the file already uses.
const replaceProbeLine = (text, index, value) => {
  const key = '"probe_error": ';
  let at = -1;
  for (let seen = 0; seen <= index; seen += 1) {
    at = text.indexOf(key, at + 1);
    if (at < 0) throw new Error("probe_error: occurrence " + index + " not found — upstream changed");
  }
  const start = at + key.length;
  if (text[start] !== '"') throw new Error("probe_error: value must be a string — upstream changed");
  let end = start + 1;
  while (end < text.length && text[end] !== '"') {
    if (text[end] === "\\") end += 1;
    end += 1;
  }
  const current = text.slice(start, end + 1);
  try {
    if (typeof JSON.parse(current) !== "string") throw new Error("not a string");
  } catch {
    throw new Error("probe_error: invalid string value — upstream changed");
  }
  const next = JSON.stringify(value);
  if (current !== next) text = text.slice(0, start) + next + text.slice(end + 1);
  return text;
};


const NATIVE_CONTEXT_HELPER = String.raw`function renderContextView(raw, t, lang) {
  const view = raw !== null && typeof raw === "object" ? raw : null;
  if (view === null) return null;
  const num = (v) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
  const fmt = (v) => { const n = num(v); return n >= 1e6 ? (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k" : String(Math.round(n)); };
  const labels = lang === "zh" ? { sent: "发送到模型（压缩后，估算）", anchor: "计费口径", events: "最近变化", empty: "暂无压缩或切换记录", limit: "上下文上限", growth: "本轮增长", fold: "压缩", saved: "累计节省", model: "模型切换", key: "密钥切换", prompt: "提示词切换", restart: "重启" } : { sent: "Sent to model (after compression, estimated)", anchor: "Billing anchor", events: "Recent changes", empty: "No compression or switch events yet", limit: "Context limit", growth: "Growth", fold: "Fold", saved: "Saved total", model: "Model switch", key: "Key switch", prompt: "Prompt switch", restart: "Restart" };
  const colors = { sysprompt: "#6e7781", tool: "#d29922", text: "#58a6ff", code: "#bc8cff", summaries: "#3fb950", system: "#8b949e" };
  const catNames = lang === "zh" ? { sysprompt: "系统提示与工具定义", tool: "工具调用与结果", text: "对话文本", code: "代码", summaries: "压缩摘要", system: "历史系统消息" } : { sysprompt: "System prompt & tools", tool: "Tool calls & results", text: "Conversation text", code: "Code", summaries: "Summaries", system: "Historical system messages" };
  const get = (map, key) => Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
  const categories = Array.isArray(view.categories) ? view.categories.filter((x) => x && typeof x === "object") : [];
  const folds = Array.isArray(view.folds) ? view.folds : [];
  const switches = Array.isArray(view.switches) ? view.switches : [];
  const events = [...folds.map((x) => ({ at: num(x?.at), title: labels.fold, detail: fmt(x?.reclaimed) + " · " + labels.saved + " " + fmt(x?.savedSoFar) })), ...switches.map((x) => ({ at: num(x?.at), title: get(labels, x?.dim) ?? (typeof x?.dim === "string" ? x.dim : ""), detail: (x?.from ?? "—") + " → " + (x?.to ?? "?") + " · " + fmt(x?.attributed) }))].sort((a, b) => b.at - a.at).slice(0, 12);
  const box = { border: "1px solid rgba(127,127,127,0.3)", borderRadius: 10, padding: "12px 14px", background: "rgba(127,127,127,0.04)" };
  const eventNodes = events.length ? events.map((e, i) => (0, import_react.createElement)("div", { key: "event-" + i, style: { display: "flex", justifyContent: "space-between", gap: 12, fontSize: 12 } }, (0, import_react.createElement)("span", { style: { opacity: 0.7 } }, new Date(e.at).toLocaleTimeString(lang === "zh" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit" }) + " · " + e.title), (0, import_react.createElement)("span", { style: { opacity: 0.8 } }, e.detail))) : [(0, import_react.createElement)("span", { key: "empty", style: { opacity: 0.6, fontSize: 12 } }, labels.empty)];
  return (0, import_react.createElement)("div", { style: { display: "flex", flexDirection: "column", gap: 8, ...box } },
    (0, import_react.createElement)("div", { style: { display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "baseline" } }, (0, import_react.createElement)("strong", null, fmt(view.sentTotal) + " tokens"), (0, import_react.createElement)("span", { style: { opacity: 0.7, fontSize: 12 } }, labels.sent)),
    (0, import_react.createElement)("div", { style: { display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12, opacity: 0.8 } }, view.limit > 0 ? (0, import_react.createElement)("span", null, labels.limit + ": " + fmt(view.limit)) : null, (0, import_react.createElement)("span", null, labels.growth + ": " + fmt(view.growth)), view.anchor && typeof view.anchor === "object" ? (0, import_react.createElement)("span", null, labels.anchor + ": " + fmt(view.anchor.tokens) + " (" + (view.anchor.kind ?? "estimate") + ")") : null),
    (0, import_react.createElement)("div", { style: { display: "flex", height: 9, borderRadius: 5, overflow: "hidden", background: "rgba(127,127,127,0.18)" } }, categories.map((c, i) => (0, import_react.createElement)("div", { key: (c.key ?? i) + "-" + i, title: (get(catNames, c.key) ?? c.key ?? "") + ": " + fmt(c.tokens) + " (" + num(c.pct) + "%)", style: { width: Math.min(100, num(c.pct)) + "%", background: get(colors, c.key) ?? "#8b949e" } }))),
    ...categories.map((c, i) => (0, import_react.createElement)("div", { key: "cat-" + i, style: { display: "flex", gap: 8, alignItems: "center", fontSize: 13 } }, (0, import_react.createElement)("span", { style: { width: 9, height: 9, borderRadius: 2, background: get(colors, c.key) ?? "#8b949e" } }), (0, import_react.createElement)("span", { style: { flex: 1 } }, get(catNames, c.key) ?? c.key ?? ""), (0, import_react.createElement)("span", { style: { opacity: 0.8 } }, fmt(c.tokens) + " (" + num(c.pct) + "%)"))),
    (0, import_react.createElement)("strong", { style: { fontSize: 13, marginTop: 4 } }, labels.events), ...eventNodes);
}
`;

const CONTEXT_WEBVIEW_HELPER = String.raw`function ContextWebview({ url, workspaceKey, fallback, loadingText, unavailableText, ariaLabel = "bili context details" }) {
  const mountRef = (0, import_react.useRef)(null);
  const [phase, setPhase] = (0, import_react.useState)("loading");
  (0, import_react.useEffect)(() => {
    const carrier = globalThis.dshDesktop;
    const browser = carrier?.protocolVersion === 1 ? carrier.browser : void 0;
    if (browser === void 0 || typeof browser.acquire !== "function" || typeof browser.release !== "function" ||
        typeof workspaceKey !== "string" || workspaceKey.length === 0 || workspaceKey.length > 4096) {
      setPhase("unavailable");
      return;
    }
    let disposed = false;
    let reservation;
    let guest;
    let unsubscribe = () => {};
    let loaded = false;
    let failed = false;
    const host = mountRef.current;
    const timeout = setTimeout(() => { if (!loaded) fail(); }, 30000);
    const release = () => {
      try { unsubscribe(); } catch {}
      unsubscribe = () => {};
      const current = reservation;
      reservation = void 0;
      if (current !== void 0) void Promise.resolve(browser.release(current.lease)).catch(() => {});
    };
    const fail = () => {
      if (disposed || failed) return;
      failed = true;
      clearTimeout(timeout);
      guest?.remove();
      guest = void 0;
      release();
      setPhase("unavailable");
    };
    void Promise.resolve().then(() => browser.acquire(workspaceKey)).then((next) => {
      if (next === null || typeof next !== "object" || typeof next.lease !== "string" || typeof next.partition !== "string") {
        throw new Error("The desktop browser did not return a valid guest lease");
      }
      if (disposed || failed) { void Promise.resolve(browser.release(next.lease)).catch(() => {}); return; }
      reservation = next;
      const doc = globalThis.document;
      if (host === null || doc === void 0 || typeof doc.createElement !== "function") throw new Error("The context view is not mounted");
      const element = doc.createElement("webview");
      if (element === null || typeof element.loadURL !== "function") throw new Error("The desktop browser guest is unavailable");
      guest = element;
      element.setAttribute("data-sidebar-browser-frame", "webview");
      element.setAttribute("name", next.lease);
      element.setAttribute("partition", next.partition);
      element.setAttribute("allowpopups", "");
      element.setAttribute("src", "about:blank#" + next.lease);
      element.setAttribute("aria-label", ariaLabel);
      // Electron stretches its internal frame via :host { display: flex }. Block leaves it 150px tall.
      Object.assign(element.style, { display: "flex", flex: "1 1 auto", width: "100%", height: "100%", minWidth: 0, minHeight: 0, border: "0", background: "transparent" });
      if (typeof browser.onOpenRequested === "function") {
        const off = browser.onOpenRequested(next.lease, (target) => { if (!disposed && !failed && typeof target === "string") openExternal(target); });
        if (typeof off === "function") unsubscribe = off;
      }
      element.addEventListener("dom-ready", () => {
        if (disposed || failed || guest !== element) return;
        void Promise.resolve().then(() => { if (!disposed && !failed && guest === element) return element.loadURL(url); }).catch(fail);
      }, { once: true });
      const markLoaded = () => {
        if (disposed || guest !== element) return;
        try {
          if (typeof element.getURL === "function") {
            const expected = new URL(url);
            const actual = new URL(element.getURL());
            if (actual.origin !== expected.origin || actual.pathname !== expected.pathname || actual.search !== expected.search || actual.hash !== expected.hash) return;
            loaded = true;
            clearTimeout(timeout);
            setPhase("ready");
          }
        } catch {}
      };
      element.addEventListener("did-finish-load", markLoaded);
      element.addEventListener("did-navigate", markLoaded);
      element.addEventListener("did-navigate-in-page", markLoaded);
      element.addEventListener("did-fail-load", (event) => {
        if (event?.isMainFrame !== false && event?.errorCode !== -3) fail();
      });
      host.replaceChildren(element);
    }).catch(fail);
    return () => {
      disposed = true;
      clearTimeout(timeout);
      guest?.remove();
      guest = void 0;
      release();
    };
  }, [url, workspaceKey]);
  return (0, import_react.createElement)("div", { style: { display: "flex", flexDirection: "column", flex: "1 1 0%", width: "100%", minWidth: 0, height: "100%", minHeight: 0, overflow: "hidden" } },
    (0, import_react.createElement)("div", { ref: mountRef, style: { display: phase === "ready" ? "flex" : "none", flex: "1 1 0%", width: "100%", minWidth: 0, minHeight: 0, height: "100%", overflow: "hidden" } }),
    phase === "loading" ? (0, import_react.createElement)("p", { style: { margin: 0, padding: 16, opacity: 0.7 } }, loadingText) : null,
    phase === "unavailable" ? (0, import_react.createElement)("div", { style: { padding: 16, overflow: "auto" } },
      (0, import_react.createElement)("p", { style: { margin: "0 0 12px", opacity: 0.7, lineHeight: 1.6 } }, unavailableText), fallback) : null);
}
`;

const LEGACY_CONTEXT_WEBVIEW_HELPER = CONTEXT_WEBVIEW_HELPER
  .replace('if (disposed || failed) return;', 'if (disposed || loaded || failed) return;')
  .replace('      if (disposed || failed) { void Promise.resolve(browser.release(next.lease)).catch(() => {}); return; }\n', '')
  .replace('      if (next === null', '      if (disposed) { void Promise.resolve(browser.release(next.lease)).catch(() => {}); return; }\n      if (next === null')
  .replace('if (!disposed && !failed && typeof target', 'if (!disposed && typeof target')
  .replace('        if (disposed || failed || guest !== element) return;\n        void Promise.resolve().then(() => { if (!disposed && !failed && guest === element) return element.loadURL(url); }).catch(fail);',
    '        if (disposed) return;\n        void Promise.resolve(element.loadURL(url)).catch(fail);');

const SETTINGS_WEBVIEW_WORKSPACE = 'workspaceKey: titled ? "bili-context-patch:settings" : "bili-context-patch:bundle-config"';
const SETTINGS_WEBVIEW_ROUTE = 'src: `${origin}/__bili/?embed=1&lang=${lang}${theme ? `&theme=${theme}` : ""}#/${page}`,';
const SETTINGS_WEBVIEW_REPLACEMENT = [
  '        (0, import_react.createElement)("div", { style: { display: "flex", width: "100%", height: EMBED_HEIGHT, minWidth: 0, minHeight: 0, overflow: "hidden", border: "1px solid rgba(127,127,127,0.4)", borderRadius: 8, background: "transparent" } },',
  '          (0, import_react.createElement)(ContextWebview, {',
  '            key: page + ":" + lang + ":" + (theme ?? "") + ":" + origin,',
  '            url: origin + "/__bili/?embed=1&lang=" + lang + (theme ? "&theme=" + theme : "") + "#/" + page,',
  '            ' + SETTINGS_WEBVIEW_WORKSPACE + ',',
  '            fallback: null,',
  '            loadingText: lang === "zh" ? "正在加载 bili 页面…" : "Loading bili page…",',
  '            unavailableText: lang === "zh" ? "bili 页面无法嵌入，请使用上方按钮在浏览器中打开 Web UI。" : "The bili page could not be embedded. Use the button above to open the Web UI in a browser.",',
  '            ariaLabel: t("title")',
  '          })',
  '        )',
].join("\n");

const patchSettingsWebview = (source, steps) => {
  const signature = "  const panel = (titled) => () => {";
  const start = source.indexOf(signature);
  const originalEnd = source.indexOf("  const upstreamBanner =", start);
  const patchedEnd = source.indexOf("  const ctxGate = readCtxTabFace();", start);
  const end = originalEnd >= 0 ? originalEnd : patchedEnd;
  if (start < 0 || end <= start) throw new Error("settings webview: panel boundaries changed");
  let panel = source.slice(start, end);
  const markers = [
    SETTINGS_WEBVIEW_WORKSPACE,
    'url: origin + "/__bili/?embed=1&lang=" + lang',
    'ariaLabel: t("title")',
    "The bili page could not be embedded.",
  ];
  const markerCounts = markers.map(marker => count(panel, marker));
  if (markerCounts.every(hits => hits === 1)) {
    if (containsOrdinaryIframe(panel) || !panel.includes("createElement)(ContextWebview")) {
      throw new Error("settings webview: partial patch detected");
    }
    steps.push("bili settings and bundle config: already using leased webview");
    return source;
  }
  if (markerCounts.some(hits => hits !== 0)) throw new Error("settings webview: partial patch detected");

  if (count(panel, SETTINGS_WEBVIEW_ROUTE) !== 1) {
    throw new Error("settings webview: official page route changed — re-derive the patch");
  }
  const iframeSignature = '        (0, import_react.createElement)("iframe", {';
  if (count(panel, iframeSignature) !== 1) {
    throw new Error("settings webview: expected exactly one official settings-page iframe");
  }
  const propsSignature = '{\n          src: `${origin}/__bili/?embed=1&lang=${lang}';
  if (count(panel, propsSignature) !== 1) throw new Error("settings webview: iframe properties changed");
  const span = uniqueBlockSpan(panel, "settings webview iframe props", propsSignature, { expression: true });
  const replaceStart = panel.lastIndexOf(iframeSignature, span.start);
  if (replaceStart < 0) throw new Error("settings webview: iframe expression start changed");
  let replaceEnd = span.end;
  if (panel[replaceEnd] !== ")") throw new Error("settings webview: iframe expression boundary changed");
  replaceEnd += 1;
  panel = panel.slice(0, replaceStart) + SETTINGS_WEBVIEW_REPLACEMENT + panel.slice(replaceEnd);
  if (containsOrdinaryIframe(panel) || !panel.includes(SETTINGS_WEBVIEW_WORKSPACE) ||
      count(panel, "createElement)(ContextWebview") !== 1) {
    throw new Error("settings webview: replacement did not cover the complete panel");
  }
  steps.push("bili settings and bundle config: official pages via leased DSH webview");
  return source.slice(0, start) + panel + source.slice(end);
};

export const DSH_COMPATIBILITY_NOTICE_MARKERS = [
  "function normalizeDshRuntimeVersion(value) {",
  "function dshCompatibilityDismissalKey(version) {",
  '"ctx_compatibility_notice_unverified":',
  '"/__bili/plugin/compatibility"',
  'id: "bili-dsh-compatibility-alert"',
  't("ctx_compatibility_ack")',
];
const LEGACY_DSH_COMPATIBILITY_NOTICE_HELPERS = `const UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS = Object.freeze(["0.2.3-alpha.2", "0.2.3-alpha.4"]);
const DSH_COMPATIBILITY_POLICY_ID = "billion-context-0.1.219-2026-12-12";
function normalizeDshRuntimeVersion(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[0-9A-Za-z.+-]+$/.test(value) ? value : null;
}
function isUpstreamVerifiedDshRuntimeVersion(version) {
  return typeof version === "string" && UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS.includes(version);
}
function dshCompatibilityDismissalKey(version) {
  return "bili-context-patch:dsh-compatibility:" + DSH_COMPATIBILITY_POLICY_ID + ":" + (version ?? "unknown");
}
function wasDshCompatibilityDismissed(version) {
  try { return globalThis.localStorage?.getItem(dshCompatibilityDismissalKey(version)) === "1"; }
  catch { return false; }
}
function dismissDshCompatibility(version) {
  try { globalThis.localStorage?.setItem(dshCompatibilityDismissalKey(version), "1"); }
  catch {}
}`;
const DSH_COMPATIBILITY_NOTICE_HELPERS = LEGACY_DSH_COMPATIBILITY_NOTICE_HELPERS
  .replace('UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS = Object.freeze(["0.2.3-alpha.2", "0.2.3-alpha.4"])', 'VERIFIED_DSH_RUNTIME_VERSIONS = Object.freeze(["0.2.3-alpha.2", "0.2.3-alpha.4", "0.3.0-rc.1"])')
  .replace('"billion-context-0.1.219-2026-12-12"', '"bili-context-patch-verified-union-2026-12-15"')
  .replaceAll("isUpstreamVerifiedDshRuntimeVersion", "isVerifiedDshRuntimeVersion")
  .replaceAll("UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS", "VERIFIED_DSH_RUNTIME_VERSIONS");
const DSH_COMPATIBILITY_LOCALE_MIGRATIONS = [
  ["ctx_compatibility_detail", "建议使用 DSH 0.2.3-alpha.4。上游 billion-context@0.1.219 有 DSH 0.2.3-alpha.2 和 0.2.3-alpha.4 的运行验证记录；其他版本未实测，不代表不兼容。验证针对上游原版，不代表本定制构建获得官方验证。插件不会因 DSH 版本阻止安装。", "本插件已验证支持 DSH 0.2.3-alpha.2、0.2.3-alpha.4 和 0.3.0-rc.1。支持范围取上游公开验证版本与本定制版测试通过版本的并集，仅按精确版本匹配，不推导连续范围；其他版本尚未验证，不代表不兼容。插件不会因 DSH 版本阻止安装或使用。"],
  ["ctx_compatibility_detail", "Recommended: DSH 0.2.3-alpha.4. Upstream billion-context@0.1.219 has runtime validation records for DSH 0.2.3-alpha.2 and 0.2.3-alpha.4. Other versions are untested, not necessarily incompatible. Those results cover the upstream plugin, not this customized build. Installation is not blocked by DSH version.", "This plugin has verified support for DSH 0.2.3-alpha.2, 0.2.3-alpha.4 and 0.3.0-rc.1. Supported versions are the union of publicly verified upstream versions and versions tested with this customized build, matched exactly without implying a continuous range. Other versions are unverified, not necessarily incompatible. Installation and use are not blocked by DSH version."],
  ["ctx_compatibility_notice_unverified", "当前 DSH 版本 {version} 尚未列入上游已验证列表（0.2.3-alpha.2、0.2.3-alpha.4）。这表示尚无对应的上游验证记录，不代表一定不兼容；你可以继续使用。", "当前 DSH 版本 {version} 尚未列入本插件已验证支持范围（0.2.3-alpha.2、0.2.3-alpha.4、0.3.0-rc.1）。这不代表一定不兼容；你可以继续使用。"],
  ["ctx_compatibility_notice_unknown", "暂时无法读取当前 DSH 版本，因此无法确认是否在上游已验证列表中。此提示不影响使用。", "暂时无法读取当前 DSH 版本，因此无法确认是否在本插件已验证支持范围内。此提示不影响使用。"],
  ["ctx_compatibility_notice_unverified", "DSH {version} is not listed among the upstream-verified versions (0.2.3-alpha.2 and 0.2.3-alpha.4). This means there is no corresponding upstream validation record, not that it is necessarily incompatible. You can continue using the plugin.", "DSH {version} is not listed among this plugin's verified supported versions (0.2.3-alpha.2, 0.2.3-alpha.4 and 0.3.0-rc.1). This does not mean it is necessarily incompatible. You can continue using the plugin."],
  ["ctx_compatibility_notice_unknown", "The current DSH version could not be read, so it cannot be checked against the upstream-verified list. This notice does not block use.", "The current DSH version could not be read, so it cannot be checked against this plugin's verified supported versions. This notice does not block use."],
];
const compatibilityLocale = (key, english = false) => DSH_COMPATIBILITY_LOCALE_MIGRATIONS
  .filter(([name]) => name === key)[english ? 1 : 0][2];
const migrateDshCompatibilityPolicy = source => {
  for (const [current, legacy] of [
    ["const VERIFIED_DSH_RUNTIME_VERSIONS =", "const UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS ="],
    ["const DSH_COMPATIBILITY_POLICY_ID =", ""],
    ["function isVerifiedDshRuntimeVersion(", "function isUpstreamVerifiedDshRuntimeVersion("],
  ]) {
    if (count(source, current) + (legacy ? count(source, legacy) : 0) !== 1) {
      throw new Error("DSH compatibility notice: incomplete or duplicate policy declarations");
    }
  }
  const anchors = [
    [LEGACY_DSH_COMPATIBILITY_NOTICE_HELPERS, DSH_COMPATIBILITY_NOTICE_HELPERS],
    ["!isUpstreamVerifiedDshRuntimeVersion(compatibilityVersion)", "!isVerifiedDshRuntimeVersion(compatibilityVersion)"],
    ...DSH_COMPATIBILITY_LOCALE_MIGRATIONS.map(([key, before, after]) => [
      JSON.stringify(key) + ": " + JSON.stringify(before) + ",",
      JSON.stringify(key) + ": " + JSON.stringify(after) + ",",
    ]),
  ];
  const states = anchors.map(([before, after]) => {
    const oldHits = count(source, before), newHits = count(source, after);
    if (oldHits === 1 && newHits === 0) return "old";
    if (oldHits === 0 && newHits === 1) return "new";
    throw new Error("DSH compatibility notice: incomplete or duplicate policy anchors");
  });
  if (!states.every(state => state === states[0])) throw new Error("DSH compatibility notice: partial policy migration");
  if (states[0] === "new") return { text: source, changed: false };
  let text = source;
  for (const [before, after] of anchors) text = text.replace(before, after);
  return { text, changed: true };
};
const DSH_COMPATIBILITY_NOTICE_EFFECT = `
    const [compatibilityVersion, setCompatibilityVersion] = (0, import_react.useState)(void 0);
    const [compatibilityNoticeDismissed, setCompatibilityNoticeDismissed] = (0, import_react.useState)(false);
    (0, import_react.useEffect)(() => {
      if (origin === void 0) { setCompatibilityVersion(void 0); setCompatibilityNoticeDismissed(false); return; }
      let cancelled = false;
      const timeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5e3) : void 0;
      const options = timeout === void 0 ? void 0 : { signal: timeout };
      void fetch(origin + "/__bili/plugin/compatibility", options).then((res) => {
        if (res.ok !== true) throw new Error("DSH compatibility lookup failed");
        return res.json();
      }).then((raw) => {
        if (cancelled) return;
        const version = normalizeDshRuntimeVersion(raw !== null && typeof raw === "object" ? raw.dshRuntimeVersion : null);
        setCompatibilityVersion(version);
        setCompatibilityNoticeDismissed(wasDshCompatibilityDismissed(version));
      }).catch(() => {
        if (cancelled) return;
        setCompatibilityVersion(null);
        setCompatibilityNoticeDismissed(wasDshCompatibilityDismissed(null));
      });
      return () => { cancelled = true; };
    }, [origin, reloadTick]);`;

const OVERLAY_INJECT = [
  "  ctx.slots.inject(",
  '    "shell.overlay",',
  '    () => ctx.slots.register({ name: "shell.overlay", id: "bili-upstreams", order: 100, label: () => t("upstreams_label"), locale: NS }, upstreamBanner())',
  "  );",
  "",
].join("\n");

const patchDshCompatibilityNotice = source => {
  const markerCounts = DSH_COMPATIBILITY_NOTICE_MARKERS.map(marker => source.split(marker).length - 1);
  const expectedMarkerCounts = [1, 1, 2, 1, 1, 1];
  if (markerCounts.every((count, index) => count === expectedMarkerCounts[index])) return migrateDshCompatibilityPolicy(source);
  if (markerCounts.some(count => count > 0)) throw new Error("DSH compatibility notice: incomplete or duplicate patch markers");

  let text = source;
  let localeHits = 0;
  text = text.replace(/^(\s*)"ctx_compatibility_source": ([^\n]+)$/gm, (line, indent) => {
    localeHits += 1;
    const entries = localeHits === 1 ? [
      ["ctx_compatibility_notice_unverified", compatibilityLocale("ctx_compatibility_notice_unverified")],
      ["ctx_compatibility_notice_unknown", compatibilityLocale("ctx_compatibility_notice_unknown")],
      ["ctx_compatibility_ack", "我知道了"],
    ] : [
      ["ctx_compatibility_notice_unverified", compatibilityLocale("ctx_compatibility_notice_unverified", true)],
      ["ctx_compatibility_notice_unknown", compatibilityLocale("ctx_compatibility_notice_unknown", true)],
      ["ctx_compatibility_ack", "I understand"],
    ];
    return line + "\n" + entries.map(([key, value]) => indent + JSON.stringify(key) + ": " + JSON.stringify(value) + ",").join("\n");
  });
  if (localeHits !== 2) throw new Error("DSH compatibility notice: expected two localized source anchors, found " + localeHits);

  const helperAnchor = "function renderRemoteBlock(t, origin, errorReadout) {";
  if (text.split(helperAnchor).length - 1 !== 1) throw new Error("DSH compatibility notice: helper insertion anchor changed");
  text = text.replace(helperAnchor, DSH_COMPATIBILITY_NOTICE_HELPERS + "\n" + helperAnchor);

  const stateAnchor = '    const [compatibilityOpen, setCompatibilityOpen] = (0, import_react.useState)(false);';
  if (text.split(stateAnchor).length - 1 !== 1) throw new Error("DSH compatibility notice: context state anchor changed");
  text = text.replace(stateAnchor, stateAnchor + DSH_COMPATIBILITY_NOTICE_EFFECT);

  const alertAnchor = '      (0, import_react.createElement)("div", { id: "bili-dsh-compatibility-note", role: "note"';
  if (text.split(alertAnchor).length - 1 !== 1) throw new Error("DSH compatibility notice: context alert insertion anchor changed");
  const alert = `      compatibilityVersion !== void 0 && !isVerifiedDshRuntimeVersion(compatibilityVersion) && !compatibilityNoticeDismissed ? (0, import_react.createElement)("div", { id: "bili-dsh-compatibility-alert", role: "status", "aria-live": "polite", style: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexShrink: 0, margin: "0 12px 8px", padding: "10px 12px", border: "1px solid rgba(190,139,40,0.62)", borderRadius: 8, background: "rgba(190,139,40,0.12)", fontSize: 13, lineHeight: 1.55 } }, (0, import_react.createElement)("span", { style: { flex: 1, minWidth: 0 } }, compatibilityVersion === null ? t("ctx_compatibility_notice_unknown") : t("ctx_compatibility_notice_unverified").replace("{version}", compatibilityVersion)), (0, import_react.createElement)("button", { type: "button", onClick: () => { dismissDshCompatibility(compatibilityVersion); setCompatibilityNoticeDismissed(true); }, style: { cursor: "pointer", flexShrink: 0, borderRadius: 6, border: "1px solid rgba(127,127,127,0.4)", background: "transparent", color: "inherit", fontFamily: "inherit", fontSize: 12, padding: "4px 10px" } }, t("ctx_compatibility_ack"))) : null,\n`;
  text = text.replace(alertAnchor, alert + alertAnchor);

  const finalMarkerCounts = DSH_COMPATIBILITY_NOTICE_MARKERS.map(marker => text.split(marker).length - 1);
  if (!finalMarkerCounts.every((count, index) => count === expectedMarkerCounts[index])) {
    throw new Error("DSH compatibility notice: patch incomplete or duplicated");
  }
  return { text, changed: true };
};

const patchContextSessionOwnership = (text, steps) => {
  const parser = uniqueBlockSpan(text, "context session ownership parser", "function parseCtxStatus(raw) {");
  const panel = uniqueBlockSpan(text, "context session ownership panel", "const contextPanel = () => (props) => {");
  const anchors = [
    [parser, "    viaFallback: o.viaFallback === true,", "    viaFallback: o.fallback === true || o.viaFallback === true,"],
    [panel, "    const sessionOurs = hostSessionId === void 0 || status === void 0 || status.viaFallback !== true || status.conversationId === hostSessionId;", "    const sessionOurs = hostSessionId === void 0 || status?.ok === true && status.viaFallback !== true && status.conversationId === hostSessionId;"],
    [panel, '    const framed = origin !== void 0 && liveEmbed === "ok" && sessionId !== null && sessionOurs;', '    const framed = origin !== void 0 && liveEmbed === "ok" && sessionId !== null && status?.ok === true && status.sessionId === sessionId && sessionOurs;'],
  ];
  const states = anchors.map(([span, before, after]) => {
    const oldHits = count(text, before), newHits = count(text, after);
    if (oldHits === 1 && newHits === 0 && count(span.block, before) === 1) return "old";
    if (oldHits === 0 && newHits === 1 && count(span.block, after) === 1) return "new";
    throw new Error("context session ownership: missing, duplicated or changed anchor");
  });
  if (!states.every(state => state === states[0])) throw new Error("context session ownership: partial patch detected");
  if (states[0] === "new") {
    steps.push("context session ownership: already applied");
    return text;
  }
  for (const [, before, after] of anchors) text = text.replace(before, after);
  steps.push("context session ownership: normalize fallback fields and require the current conversation");
  return text;
};

export const patchBiliClientBundle = (source) => {
  assertSyntax(source);
  let text = source;
  const steps = [];

  if (count(text, LEGACY_CONTEXT_WEBVIEW_HELPER) === 1) {
    text = text.replace(LEGACY_CONTEXT_WEBVIEW_HELPER, CONTEXT_WEBVIEW_HELPER);
    steps.push("native context: migrate failed and late browser lease cleanup");
  }

  if (!text.includes("function renderContextView(raw, t, lang)")) {
    const contextAnchor = "function renderRemoteBlock(t, origin, errorReadout) {";
    if (count(text, contextAnchor) !== 1) throw new Error("native context: render anchor changed");
    text = text.replace(contextAnchor, NATIVE_CONTEXT_HELPER + "\n" + CONTEXT_WEBVIEW_HELPER + "\n" + contextAnchor);

    let localeHits = 0;
    text = text.replace(/^(\s*)"ctx_nodata": [^\n]+$/gm, (line, indent) => {
      localeHits += 1;
      return line + "\n" + indent + '"ctx_stale": ' + JSON.stringify(localeHits === 1
        ? "当前运行的代理版本较旧，暂时无法提供上下文详情。请新建会话或重启 DSH。"
        : "The running proxy is older than this page and cannot provide context details yet. Start a new session or restart DSH.") + ",";
    });
    if (localeHits !== 2) throw new Error("native context: expected two ctx_nodata locale anchors, found " + localeHits);

    let compatibilityLocaleHits = 0;
    text = text.replace(/^(\s*)"ctx_refresh": [^\n]+$/gm, (line, indent) => {
      compatibilityLocaleHits += 1;
      const zh = compatibilityLocaleHits === 1;
      const entries = zh ? [
        ["ctx_compatibility", "兼容性说明"],
        ["ctx_compatibility_detail", compatibilityLocale("ctx_compatibility_detail")],
        ["ctx_compatibility_source", "查看上游验证记录"],
      ] : [
        ["ctx_compatibility", "Compatibility"],
        ["ctx_compatibility_detail", compatibilityLocale("ctx_compatibility_detail", true)],
        ["ctx_compatibility_source", "View upstream results"],
      ];
      return line + "\n" + entries.map(([key, value]) => indent + JSON.stringify(key) + ": " + JSON.stringify(value) + ",").join("\n");
    });
    if (compatibilityLocaleHits !== 2) throw new Error("native context: expected two ctx_refresh locale anchors, found " + compatibilityLocaleHits);

    const statusAnchor = "    viaFallback: o.viaFallback === true\n  };";
    if (count(text, statusAnchor) !== 1) throw new Error("native context: status parser anchor changed");
    text = text.replace(statusAnchor, "    viaFallback: o.viaFallback === true,\n    contextViewPresent: Object.prototype.hasOwnProperty.call(o, \"contextView\"),\n    contextView: o.contextView !== null && typeof o.contextView === \"object\" ? o.contextView : null\n  };");

    const contextAt = text.indexOf("  const contextPanel =");
    const contextEnd = text.indexOf("  const panel =", contextAt);
    if (contextAt < 0 || contextEnd < 0) throw new Error("native context: context panel boundaries changed");
    let context = text.slice(contextAt, contextEnd);
    const replaceOne = (label, before, after) => {
      if (count(context, before) !== 1) throw new Error("native context: " + label + " anchor changed");
      context = context.replace(before, after);
    };

    replaceOne("compatibility disclosure state", '    const [reloadTick, setReloadTick] = (0, import_react.useState)(0);', '    const [reloadTick, setReloadTick] = (0, import_react.useState)(0);\n    const [compatibilityOpen, setCompatibilityOpen] = (0, import_react.useState)(false);');

    const branchStart = context.indexOf("    let middle;\n");
    const branchEnd = context.indexOf("    } else if (status?.ok === true && status.phase === \"pre-first-request\") {", branchStart);
    if (branchStart < 0 || branchEnd < 0) throw new Error("native context: session display branches changed");
    const detailBranch = `    let middle;\n    if (origin === void 0) {\n      middle = hintP("degraded");\n    } else if (remoteBlocked) {\n      middle = renderRemoteBlock(t, origin, errorBox(liveEmbedError));\n    } else if (liveEmbed === "stale") {\n      middle = hintP("stale");\n    } else if (framed) {\n      const detailedUrl = \`${"${origin}"}/__bili/?embed=1&lang=${"${lang}"}${"${theme !== void 0 ? `&theme=${theme}` : \"\"}"}#/session/${"${encodeURIComponent(sessionId)}"}\`;
      const fallback = status?.contextView !== null && status?.contextView !== void 0 ? renderContextView(status.contextView, t, lang) : hintP("ctx_nodata");
      middle = (0, import_react.createElement)(ContextWebview, { key: reloadTick, url: detailedUrl, workspaceKey: "bili-context-patch:session:" + sessionId, fallback, loadingText: lang === "zh" ? "正在加载完整上下文详情…" : "Loading the full context details…", unavailableText: lang === "zh" ? "详细页面暂时无法嵌入，下面显示摘要；也可以点击“打开 Web UI”查看完整数据。" : 'The detailed page could not be embedded. A summary is shown below; use “Open Web UI” for the full view.' });
`;
    context = context.slice(0, branchStart) + detailBranch + context.slice(branchEnd);
    replaceOne("detail fallback states", '    } else if (status === void 0) {', `    } else if (status?.ok === true && status.contextViewPresent !== true && status.panelPresent) {
      middle = hintP("ctx_stale");
    } else if (status?.ok === true && status.contextView === null) {
      middle = hintP("ctx_nodata");
    } else if (status === void 0) {`);
    replaceOne("conversation viewport sizing", '{ ref: surfaceRef, style: { display: "flex", flexDirection: "column", height: "100%", minWidth: 0, minHeight: 0 } },', '{ ref: surfaceRef, style: { display: "flex", flexDirection: "column", height: "var(--dsh-conversation-viewport-height, calc(100vh - 144px))", width: "100%", minWidth: 0, minHeight: "240px" } },');
    replaceOne("conversation webview slot sizing", '{ style: framed ? { display: "flex", flex: 1, minHeight: 0 } : { flex: 1, minHeight: 0, padding: 16 } },', '{ style: framed ? { display: "flex", flex: 1, width: "100%", minWidth: 0, minHeight: 0, overflow: "hidden" } : { flex: 1, minHeight: 0, padding: 16 } },');
    replaceOne("compatibility disclosure control", '        openWebButton(origin, t, { fontSize: "13", lineHeight: "20px", padding: "4px 14px" })\n      ) : null,\n      (0, import_react.createElement)(\n        "div",', `        openWebButton(origin, t, { fontSize: "13", lineHeight: "20px", padding: "4px 14px" }),
        (0, import_react.createElement)("button", { type: "button", "aria-expanded": compatibilityOpen, "aria-controls": "bili-dsh-compatibility-note", onClick: () => setCompatibilityOpen((value) => !value), style: { cursor: "pointer", borderRadius: 8, border: "1px solid rgba(127,127,127,0.4)", background: "transparent", color: "inherit", fontFamily: "inherit", fontSize: 13, lineHeight: "20px", padding: "4px 14px" } }, t("ctx_compatibility"))
      ) : null,
      (0, import_react.createElement)("div", { id: "bili-dsh-compatibility-note", role: "note", hidden: !compatibilityOpen, style: { flexShrink: 0, margin: "0 12px 8px", padding: "8px 12px", border: "1px solid rgba(127,127,127,0.3)", borderRadius: 8, background: "rgba(127,127,127,0.06)", fontSize: 12, lineHeight: 1.6, overflowWrap: "anywhere" } }, t("ctx_compatibility_detail"), " ", (0, import_react.createElement)("a", { href: "https://www.dsh.so/zh/artifact/billion-context", target: "_blank", rel: "noopener noreferrer", style: { color: "inherit", textDecoration: "underline" } }, t("ctx_compatibility_source"))),
      (0, import_react.createElement)(
        "div",`);
    text = text.slice(0, contextAt) + context + text.slice(contextEnd);
    steps.push("native context: full-size official session page via leased DSH webview");
  } else {
    const contextAt = text.indexOf("const contextPanel =");
    const contextEnd = text.indexOf("const panel =", contextAt);
    const context = contextAt >= 0 && contextEnd > contextAt ? text.slice(contextAt, contextEnd) : "";
    if (!text.includes('contextViewPresent: Object.prototype.hasOwnProperty.call(o, "contextView")') || count(text, CONTEXT_WEBVIEW_HELPER) !== 1 ||
        !text.includes('"ctx_compatibility": "兼容性说明"') || !text.includes('"ctx_compatibility": "Compatibility"') ||
        !context.includes('"aria-expanded": compatibilityOpen') || !context.includes('id: "bili-dsh-compatibility-note"') || !context.includes("hidden: !compatibilityOpen") ||
        !context.includes('height: "var(--dsh-conversation-viewport-height, calc(100vh - 144px))"') || !context.includes('width: "100%", minWidth: 0') ||
        !text.includes("browser.acquire(workspaceKey)") || !text.includes("about:blank#") || !context || !context.includes("(0, import_react.createElement)(ContextWebview") || !context.includes("#/session/${encodeURIComponent(sessionId)}") || containsOrdinaryIframe(context)) {
      throw new Error("native context: partial patch detected");
    }
    steps.push("native context: already applied");
  }

  text = patchContextSessionOwnership(text, steps);
  text = patchSettingsWebview(text, steps);

  const bundleSlot = 'ctx.slots.register({ name: "plugins.bundle.config", key: "billion-context", locale: NS }, panel(false))';
  const wrapperSlot = bundleSlot.replace('key: "billion-context"', 'key: "bili-context-patch"');
  if (count(text, bundleSlot) === 1 && count(text, wrapperSlot) === 0) {
    text = text.replace(bundleSlot, wrapperSlot);
    steps.push("bundle config: address the installed wrapper package");
  } else if (count(text, bundleSlot) !== 0 || count(text, wrapperSlot) !== 1) {
    throw new Error("bundle config: missing, duplicated or changed registration anchor");
  }

  if (BANNER_MARKERS.every((marker) => !text.includes(marker))) {
    steps.push("upstream banner: already removed");
  } else {
    expectOne(text, "upstream banner", "var UPSTREAM_POLL_MS = 1e4;\n");
    text = text.replace("var UPSTREAM_POLL_MS = 1e4;\n", "");

    text = removeBlock(text, "parseUpstreamHealth", "function parseUpstreamHealth(raw) {");
    text = removeBlock(text, "upstreamBanner", "const upstreamBanner = () => () => {");

    expectOne(text, "upstream banner", OVERLAY_INJECT);
    text = text.replace(OVERLAY_INJECT, "");

    text = withoutKeys(text, "upstream banner", ["upstreams_label", "upstreams_down_one", "upstreams_down_many", "upstream_retry_hint"]);
    for (const marker of BANNER_MARKERS) {
      if (text.includes(marker)) throw new Error('upstream banner: "' + marker + '" survived the removal');
    }
    steps.push("upstream banner: removed");
  }

  const compatibilityNotice = patchDshCompatibilityNotice(text);
  text = compatibilityNotice.text;
  steps.push("DSH compatibility notice: " + (compatibilityNotice.changed ? "runtime-aware and dismissible" : "already applied"));

  if (count(text, '"probe_error": ') !== 2) {
    throw new Error("probe_error: expected exactly two locale values (zh + en) — upstream changed");
  }
  const zh = uniqueBlockSpan(text, "probe_error zh locale", "var zh = {");
  const en = uniqueBlockSpan(text, "probe_error en locale", "var en = {");
  if (zh.start >= en.start || count(zh.block, '"probe_error": ') !== 1 || count(en.block, '"probe_error": ') !== 1) {
    throw new Error("probe_error: expected one value in each ordered locale (zh + en) — upstream changed");
  }
  text = replaceProbeLine(text, 0, "连接 bili 失败——最近一次连接错误（可复制用于反馈）：");
  text = replaceProbeLine(text, 1, "Failed to connect to bili — last connection error (copyable for reporting):");
  if (!text.includes("连接 bili 失败")) throw new Error("probe_error: the Chinese line did not take");
  steps.push("probe_error: worded for the reader");

  assertSyntax(text);

  return { text, steps };
};

// CLI: node scripts/patch-bili-client.mjs [path-to-dsh-native-client.js]
if (process.argv[1] !== void 0 && process.argv[1].endsWith("patch-bili-client.mjs")) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(dirname(fileURLToPath(import.meta.url)));
  const target = process.argv[2] ?? join(here, "vendor", "billion-context", "dist", "agent", "dsh-native-client.js");
  const before = readFileSync(target, "utf8");
  const { text, steps } = patchBiliClientBundle(before);
  for (const step of steps) console.log(step);
  if (text !== before) {
    writeFileSync(target, text);
    console.log("wrote " + target);
  }
}
