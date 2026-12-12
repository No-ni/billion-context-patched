// Complete candidate native fork handoff; only DSH host attribution is mocked.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [candidatePath, inputPath] = process.argv.slice(2);
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const candidate = await import(pathToFileURL(candidatePath).href);
const host = { model: "mock-model", session: { id: input.childCid,
  header: { isSeeded: true, parentSession: input.parentCid },
  requestHeader: () => ({ config: { provider: "e2e-local", model: "mock-model" } }) } };
const ctx = { tools: { register() {} }, commands: { register() {} },
  agents: { currentInitiator: () => host, get: () => host },
  on() {}, inject(_services, callback) { callback(this); } };
let state;
try {
  candidate._resetRegisterForTest(input.proxyOrigin, true);
  state = candidate._nativeStateForTest(); state.origin = input.proxyOrigin;
  state.ready = Promise.resolve(input.proxyOrigin);
  await candidate.apply(ctx);
  candidate._resetRegisterForTest(input.proxyOrigin, true);
  candidate._setModelInfoForTest({ provider: "e2e-local", model: "mock-model", contextWindow: 1000000 });
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input.body) };
  await state.beforeSend(input.upstream, init);
  const response = await fetch(input.proxyOrigin + "/__bili/plugin/snapshot?conversationId=" + encodeURIComponent(input.childCid));
  const snapshot = await response.json(); assert.equal(response.status, 200, JSON.stringify(snapshot));
  const detailResponse = await fetch(input.proxyOrigin + "/__bili/sessions/" + encodeURIComponent(snapshot.sessionId) + "/detail");
  const detail = await detailResponse.json();
  assert(detail.blockDetails.some(block => block.active && block.summary?.includes(input.summary)), "native adoption must finish before model send");
  writeFileSync(input.output, init.body);
  console.log("NATIVE_FORK_HTTP_E2E " + JSON.stringify({ sessionId: snapshot.sessionId, inheritedBeforeWire: true }));
} finally {
  candidate._resetRegisterForTest(undefined, false);
  await candidate._settleNativeForTest();
}
