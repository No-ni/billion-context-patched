import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { patchBiliClientBundle, uniqueBlockSpan } from "../patch-bili-client.mjs";

const shippedFunction = (text, name) => {
  const matches = [...text.matchAll(new RegExp("\\b(?:async\\s+)?function\\s+" + name + "\\s*\\(", "g"))];
  assert.equal(matches.length, 1, "one shipped " + name);
  return uniqueBlockSpan(text, name, matches[0][0], { expression: true }).block;
};
const walk = node => Array.isArray(node) ? node.flatMap(walk) : !node || typeof node !== "object" ? [] : [node, ...(node.children ?? []).flatMap(walk)];
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const changes = [
  ["    viaFallback: o.viaFallback === true,", "    viaFallback: o.fallback === true || o.viaFallback === true,"],
  ["    const sessionOurs = hostSessionId === void 0 || status === void 0 || status.viaFallback !== true || status.conversationId === hostSessionId;", "    const sessionOurs = hostSessionId === void 0 || status?.ok === true && status.viaFallback !== true && status.conversationId === hostSessionId;"],
  ['    const framed = origin !== void 0 && liveEmbed === "ok" && sessionId !== null && sessionOurs;', '    const framed = origin !== void 0 && liveEmbed === "ok" && sessionId !== null && status?.ok === true && status.sessionId === sessionId && sessionOurs;'],
];

export async function checkContextSessionOwnership(text, proxyText) {
  const origin = "http://127.0.0.1:18806";
  const view = { sentTotal: 321, categories: [], folds: [], switches: [], marker: "foreign-context" };
  const sessions = new Map([["host-B", { id: "proxy-session-B", lastSeen: 2, metadata: {}, meta: {}, stats: {}, state: { blocks: [] } }]]);
  const conversations = new Map([["host-B", { sessionId: "proxy-session-B", lastSeen: 2 }]]);
  const route = runInNewContext(shippedFunction(proxyText, "conversationIdForSession") + "\n" + shippedFunction(proxyText, "handlePluginStatus") + "\nhandlePluginStatus;", {
    conversations, resolveForkConversation: async id => sessions.get(id), listSessions: () => [...sessions.values()],
    chainVerdictFor: () => undefined, pluginRuntimeTable: new Map(), pluginRuntimeByConversation: new Map(),
    currentContextObservation: () => null, sessionRevisionOf: () => "revision-B", effectiveConfig: () => ({}),
    buildContextView: () => view, buildStatusPanel: () => "panel-B", storageStatusLabel: () => "mock",
    isExternalSummaryBlock: () => false, statusInputBaseline: () => 0, getAdvisoryState: () => ({}),
    getUpdateVisibility: () => ({ visible: false }), webSessionUrl: () => undefined, latestChangelog: () => undefined,
    warmChangelogOnce: () => {}, warmBlogRefreshOnce: () => {}, pluginRuntimeInfoFor: () => undefined,
    pluginRuntimeInfoForConversation: () => undefined, PROXY_VERSION: "0.1.219", BUILD_COMMIT: "fixed-source", VERSION2: "0.1.219",
  });
  async function response(id, fallbackLatest = true) {
    let statusCode, body;
    await route(id, { writeHead: code => { statusCode = code; }, end: value => { body = JSON.parse(value); } }, { config: {}, core: {} }, fallbackLatest, origin);
    return { statusCode, body };
  }
  const foreign = await response("host-A");
  assert.equal(foreign.statusCode, 200);
  assert.equal(foreign.body.fallback, true, "the real backend wire uses fallback, not viaFallback");
  assert.equal(Object.hasOwn(foreign.body, "viaFallback"), false);
  assert.equal(foreign.body.conversationId, "host-B");
  assert.equal(foreign.body.sessionId, "proxy-session-B");
  const current = await response("host-B");
  assert.equal(current.body.fallback, undefined);
  const empty = await response("host-A", false);
  assert.equal(empty.statusCode, 404);
  conversations.clear();
  const unindexed = await response("host-A");
  assert.equal(unindexed.body.fallback, true);
  assert.equal(unindexed.body.conversationId, "host-A", "fallback without a reverse index can echo the requested identity");
  assert.equal(unindexed.body.sessionId, "proxy-session-B");
  conversations.set("host-B", { sessionId: "proxy-session-B", lastSeen: 2 });

  function mount(source, hostSessionId) {
    const hooks = [], effects = [], pending = [], timers = new Map();
    let cursor = 0, timerId = 0, sessionStateIndex;
    const useEffect = (effect, deps) => {
      const index = cursor++, previous = hooks[index];
      if (previous && deps.length === previous.deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      previous?.cleanup?.();
      const next = { deps: [...deps] };
      hooks[index] = next;
      effects.push(() => { next.cleanup = effect(); });
    };
    const panel = uniqueBlockSpan(source, "context panel", "const contextPanel = () => (props) => {").block;
    const parse = shippedFunction(source, "parseCtxStatus");
    const factory = runInNewContext(parse + "\n" + panel + "\ncontextPanel;", {
      import_react: {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: initial => {
          const index = cursor++;
          if (initial === null && sessionStateIndex === undefined) sessionStateIndex = index;
          if (!(index in hooks)) hooks[index] = { value: typeof initial === "function" ? initial() : initial };
          return [hooks[index].value, next => { hooks[index].value = typeof next === "function" ? next(hooks[index].value) : next; }];
        },
        useRef: initial => { const index = cursor++; return hooks[index] ??= { current: initial }; },
        useEffect, useLayoutEffect: useEffect,
      },
      ContextWebview: function ContextWebview() {}, readOrigin: () => origin, detectHostTheme: () => "dark",
      ctxStatusPathFor: id => id === undefined ? "/__bili/plugin/status?conversationId=dsh&fallback=latest" : "/__bili/plugin/status?conversationId=" + encodeURIComponent(id) + "&fallback=latest",
      embedVerdicts: new Map([[origin, "ok"]]), ensureBiliSurfaceStyle: () => {}, BILI_SURFACE_ATTR: "mock",
      probeOrigin: () => {}, probeEmbedRoute: () => {}, remoteMismatch: () => false,
      t: key => key === "nav" ? "nav-zh" : key, zhDict: { nav: "nav-zh" },
      openWebButton: () => ({ type: "button", props: { external: true }, children: [] }),
      renderContextView: raw => ({ type: "summary", props: { raw }, children: [] }),
      hintColumn: (...children) => ({ type: "column", props: {}, children }), renderProbeError: () => null,
      renderRemoteBlock: () => null, copyText: async () => true, describeProbeError: () => "probe-error",
      normalizeDshRuntimeVersion: () => null, wasDshCompatibilityDismissed: () => true,
      isVerifiedDshRuntimeVersion: () => false, dismissDshCompatibility: () => {},
      fetch: url => url.endsWith("/compatibility") ? Promise.resolve({ ok: true, json: async () => ({}) }) : new Promise((resolve, reject) => pending.push({ url, resolve, reject })),
      setInterval: callback => { timers.set(++timerId, callback); return timerId; }, clearInterval: id => timers.delete(id),
      setTimeout: () => 1, CTX_POLL_MS: 10000,
    });
    const component = factory();
    const render = () => { cursor = 0; const tree = component(hostSessionId === undefined ? undefined : { sessionId: hostSessionId }); for (const effect of effects.splice(0)) effect(); return tree; };
    const complete = async (body, index = 0, ok = true) => { pending[index].resolve({ ok, status: ok ? 200 : 404, json: async () => body }); await settle(); return render(); };
    const guest = tree => walk(tree).filter(node => node.type?.name === "ContextWebview");
    const dispose = () => { for (const hook of hooks) hook?.cleanup?.(); };
    return { render, complete, guest, pending, timers, dispose, switchTo: id => { hostSessionId = id; return render(); },
      setSessionId: id => { assert.ok(sessionStateIndex !== undefined); hooks[sessionStateIndex].value = id; } };
  }

  const old = changes.reduce((source, [before, after]) => { assert.equal(source.split(after).length - 1, 1); return source.replace(after, before); }, text);
  for (const body of [foreign.body, unindexed.body]) {
    const negative = mount(old, "host-A");
    try {
      negative.render();
      const tree = await negative.complete(body);
      assert.equal(negative.guest(tree).length, 1, "fixed old client must reproduce the foreign-session guest with or without a reverse index");
      assert.match(negative.guest(tree)[0].props.url, /#\/session\/proxy-session-B$/);
    } finally { negative.dispose(); }
  }
  assert.equal(patchBiliClientBundle(old).text, text, "exact old client migrates byte-for-byte");
  assert.equal(patchBiliClientBundle(text).text, text, "new client is byte-idempotent");
  for (const [before, after] of changes) {
    assert.throws(() => patchBiliClientBundle(text.replace(after, before)), /context session ownership: partial patch detected/);
    assert.throws(() => patchBiliClientBundle(text + "\n// " + after), /context session ownership/);
    assert.throws(() => patchBiliClientBundle(text.replace(after, after.replace(" === ", " == "))), /context session ownership/);
    assert.throws(() => patchBiliClientBundle(text.replace(after, "")), /context session ownership/);
  }

  const parse = runInNewContext(shippedFunction(text, "parseCtxStatus") + "\nparseCtxStatus;");
  const cases = [
    ["actual foreign fallback", foreign.body, "host-A", 0, true],
    ["actual current conversation", current.body, "host-B", 1, false],
    ["actual fallback without reverse index", unindexed.body, "host-A", 0, true],
    ["same claimed conversation with fallback", { ...foreign.body, conversationId: "host-A" }, "host-A", 0, true],
    ["current conversation with false flags", { ...current.body, fallback: false, viaFallback: false }, "host-B", 1, false],
    ["legacy viaFallback", { ...foreign.body, fallback: undefined, viaFallback: true }, "host-A", 0, true],
    ["fallback wins false legacy flag", { ...foreign.body, viaFallback: false }, "host-A", 0, true],
    ["legacy flag wins false fallback", { ...foreign.body, fallback: false, viaFallback: true }, "host-A", 0, true],
    ["foreign fallback false", { ...foreign.body, fallback: false }, "host-A", 0, false],
    ["foreign flags missing", { ...foreign.body, fallback: undefined }, "host-A", 0, false],
    ["foreign malformed flags", { ...foreign.body, fallback: "true", viaFallback: 1 }, "host-A", 0, false],
    ["missing conversation ID", { ...current.body, conversationId: undefined }, "host-B", 0, false],
    ["empty conversation ID", { ...current.body, conversationId: "" }, "host-B", 0, false],
    ["nonstring conversation ID", { ...current.body, conversationId: 42 }, "host-B", 0, false],
    ["missing proxy session ID", { ...current.body, sessionId: undefined }, "host-B", 0, false],
    ["first request waiting", { ok: true, conversationId: "host-A", phase: "pre-first-request", sessionId: null }, "host-A", 0, false, "ctx_waiting"],
    ["current no data", { ok: true, conversationId: "host-A", sessionId: null, contextView: null }, "host-A", 0, false, "ctx_nodata"],
    ["legacy no detail", { ok: true, conversationId: "host-A", sessionId: null, panel: "legacy" }, "host-A", 0, false, "ctx_stale"],
    ["explicit failed status", { ...current.body, ok: false }, "host-B", 0, false],
    ["invalid status null", null, "host-B", 0, undefined],
    ["invalid status missing ok", { ...current.body, ok: undefined }, "host-B", 0, undefined],
    ["invalid status nonboolean ok", { ...current.body, ok: 1 }, "host-B", 0, undefined],
    ["global latest without host ID", foreign.body, undefined, 1, true],
  ];
  for (const [label, body, host, count, fallback, hint] of cases) {
    assert.equal(parse(body)?.viaFallback, fallback, label + " normalized flags");
    const harness = mount(text, host);
    try {
      assert.equal(harness.guest(harness.render()).length, 0);
      const tree = await harness.complete(body), guests = harness.guest(tree);
      assert.equal(guests.length, count, label + " final guest count");
      assert.equal(walk(tree).filter(node => node.props?.external).length, 1, label + " retains external entry");
      if (count) {
        assert.equal(guests[0].props.workspaceKey, "bili-context-patch:session:" + body.sessionId);
        assert.equal(guests[0].props.url, origin + "/__bili/?embed=1&lang=zh&theme=dark#/session/" + encodeURIComponent(body.sessionId));
        assert.equal(guests[0].props.fallback.props.raw, body.contextView);
      } else assert.equal(walk(tree).filter(node => node.type === "summary").length, 0, label + " must not leak a foreign summary");
      if (hint) assert.ok(walk(tree).some(node => node.children?.includes(hint)), label + " preserves hint");
    } finally { harness.dispose(); assert.equal(harness.timers.size, 0, label + " removes polling"); }
  }
  const switched = mount(text, "host-B");
  try {
    switched.render();
    assert.equal(switched.guest(await switched.complete(current.body)).length, 1);
    switched.setSessionId("stale-proxy-session");
    assert.equal(switched.guest(switched.render()).length, 0, "status/session state mismatch must hide the detail guest");
    switched.setSessionId(current.body.sessionId);
    assert.equal(switched.guest(switched.render()).length, 1, "matching session state preserves a legitimate guest");
    switched.timers.values().next().value();
    assert.equal(switched.guest(switched.switchTo("host-A")).length, 0, "switch immediately hides previous conversation");
    assert.match(switched.pending[2].url, /conversationId=host-A&fallback=latest$/);
    assert.equal(switched.guest(await switched.complete(current.body, 1)).length, 0, "late previous-conversation response is ignored");
    assert.equal(switched.guest(await switched.complete(foreign.body, 2)).length, 0, "new conversation rejects latest foreign fallback");
    const refresh = walk(switched.render()).find(node => node.type === "button" && node.children?.includes("ctx_refresh"));
    refresh.props.onClick(); switched.render();
    assert.equal(switched.guest(await switched.complete({ ...current.body, conversationId: "host-A", sessionId: "proxy-A /#" }, 3)).length, 1, "refresh can recover with current data");
    switched.timers.values().next().value();
    assert.equal(switched.guest(await switched.complete(empty.body, 4, false)).length, 0, "HTTP failure must not keep a stale detail guest");
    switched.timers.values().next().value(); switched.dispose();
    assert.equal(switched.guest(await switched.complete(current.body, 5)).length, 0, "late unmounted response cannot restore detail");
  } finally { switched.dispose(); }
  console.log("  OK context ownership: actual backend wire -> parser -> panel; 23 cases, old negative, switch/refresh/late/failure and exact migration/partial rejection");
}
