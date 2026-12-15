/**
 * Name the parent of a forked session.
 *
 * DSH copies a fork's events into a new session without recording where they
 * came from: `sessionController.fork` calls `agents.create` on older hosts, or
 * `agents.createFromData` on 0.3.0 hosts, with seeded metadata, and the header
 * that reaches disk carries no `parentSession`. The field is supported —
 * dsh-session validates it, session-query reads lineage from it — but nothing
 * fills it in.
 *
 * billion-context's fork adoption needs exactly that field. Its gate stops at
 * "the session header says isSeeded but carries no usable parentSession" and the
 * child re-compresses the whole inherited transcript from scratch: a 1M-token
 * prefill that runs into the 300s ceiling and dies with preflight_compress_failed.
 * With the parent named, the untouched upstream code adopts the parent's folds
 * instead of starting from zero.
 *
 * So the field is filled in here, on our side, without patching anyone:
 *
 * - `sessionController.fork` is wrapped to remember the parent across the call,
 *   in an AsyncLocalStorage store, so two forks in flight cannot swap parents.
 * - Both available creation methods are wrapped to add that one field to the
 *   child's metadata/header while the store is set, only for a seeded child.
 * - When available, `sessionData.create` is wrapped at the same boundary, so
 *   0.3.0's data fork records the parent before normal host persistence writes.
 *   Every other create passes through untouched.
 *
 * Both are the shared service instances: a wrapper installed here is the one
 * another plugin's `ctx.agents` resolves to, so the session controller's own
 * create call sees it (verified against a real fork). Disposing the scope puts
 * the originals back, so switching this package off also switches this off.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** The service names the wrappers need; both exist before any fork can run. */
const DEPENDENCIES = ["agents", "sessionController"];
const ORIGINAL = Symbol.for("cordis.original");

// Share the current shim, rather than stacking one per plugin scope. A retained
// shim below an unrelated wrapper stays a transparent forwarder after release.
const WRAPPERS = new WeakMap();
// In-flight parents belong to a continuous controller lifetime, not whichever
// owners existed when fork started. A late owner must see that same ALS store,
// even across a third-party wrapper; final release ends it without resurrection.
const LINEAGES = new WeakMap();
const warn = (message, error) => console.warn("bili-context-patch: fork lineage " + message + ": " + error?.message);

function withParent(owners, meta) {
  if (meta === null || typeof meta !== "object" || meta.isSeeded !== true || meta.parentSession !== undefined) return meta;
  for (const owner of owners) {
    const parent = owner.active ? owner.lineage.parents.getStore() : undefined;
    if (parent !== undefined) return { ...meta, parentSession: parent };
  }
  return meta;
}

function acquire(owner, target, name, kind) {
  const original = target[name];
  let record = WRAPPERS.get(original);
  if (!record || record.target !== target || record.name !== name || record.kind !== kind) {
    record = { target, name, kind, original, descriptor: Object.getOwnPropertyDescriptor(target, name), owners: new Set() };
    const wrapped = function (...args) {
      if (kind === "fork") {
        const parent = args[0]?.sessionId;
        const owner = [...record.owners].find((entry) => entry.active);
        return typeof parent === "string" && parent !== "" && owner
          ? owner.lineage.parents.run(parent, () => original.apply(this, args))
          : original.apply(this, args);
      }
      if (kind === "data") {
        const index = typeof args[0] === "string" ? 1 : 0;
        if (args.length > index) args[index] = withParent(record.owners, args[index]);
      } else {
        const options = args[0];
        if (options !== null && typeof options === "object") {
          if (name === "createFromData" && options.header !== undefined) {
            const header = withParent(record.owners, options.header);
            if (header !== options.header) options.header = Object.freeze(header);
          } else {
            const meta = withParent(record.owners, options.meta);
            if (meta !== options.meta) args[0] = { ...options, meta };
          }
        }
      }
      return original.apply(this, args);
    };
    record.wrapped = wrapped;
    // Assignment intentionally rejects read-only methods. Its owner already has
    // a rollback hook before any service is changed.
    target[name] = wrapped;
    WRAPPERS.set(wrapped, record);
  }
  record.owners.add(owner);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const index = owner.releases.indexOf(release);
    if (index !== -1) owner.releases.splice(index, 1);
    record.owners.delete(owner);
    if (record.owners.size) return;
    try {
      if (target[name] !== record.wrapped) return; // preserve third-party wrappers
      let restore = record;
      let previous = WRAPPERS.get(restore.original);
      // A third-party wrapper may have been removed after an older shim owner
      // went away. Never restore that inactive shim as the new service method.
      while (previous && previous.target === target && previous.name === name && !previous.owners.size) {
        restore = previous;
        previous = WRAPPERS.get(restore.original);
      }
      if (restore.descriptor) Object.defineProperty(target, name, restore.descriptor);
      else delete target[name];
    } catch (error) {
      warn("could not restore " + kind + "." + name, error);
    }
  };
  owner.releases.push(release);
  return release;
}

/** Install on the original Cordis instances, with transactional scope cleanup. */
export function installForkLineage(ctx) {
  try {
    ctx.inject(DEPENDENCIES, (scope) => {
      const agentsService = scope.get("agents");
      const controllerService = scope.get("sessionController");
      const agents = agentsService?.[ORIGINAL] ?? agentsService;
      const controller = controllerService?.[ORIGINAL] ?? controllerService;
      if (agents === undefined || agents === null) return;
      const methods = ["create", "createFromData"].filter((name) => typeof agents[name] === "function");
      if (methods.length === 0) return;
      const lineageTarget = controller ?? agents;
      let lineage = LINEAGES.get(lineageTarget);
      if (!lineage) {
        lineage = { parents: new AsyncLocalStorage(), owners: new Set() };
        LINEAGES.set(lineageTarget, lineage);
      }
      const owner = { active: true, lineage, releases: [] };
      lineage.owners.add(owner);
      const dispose = () => {
        if (!owner.active) return;
        owner.active = false;
        lineage.owners.delete(owner);
        if (!lineage.owners.size) {
          lineage.parents.disable();
          LINEAGES.delete(lineageTarget);
        }
        for (const release of owner.releases.splice(0).reverse()) release();
      };
      try {
        // Register before the optional callback or any assignment can throw.
        scope.effect(() => dispose);
        scope.inject(["sessionData"], (dataScope) => {
          if (!owner.active) return;
          try {
            const service = dataScope.get("sessionData");
            const dataService = service?.[ORIGINAL] ?? service;
            if (typeof dataService?.create !== "function") return;
            // 0.3 data creation persists the header before registry creation.
            // Service replacement releases only this binding, not its owner.
            const release = acquire(owner, dataService, "create", "data");
            dataScope.effect(() => release);
          } catch (error) {
            dispose();
            warn("unavailable", error);
          }
        });
        if (!owner.active) return;
        for (const name of methods) acquire(owner, agents, name, "agents");
        if (typeof controller?.fork === "function") acquire(owner, controller, "fork", "fork");
      } catch (error) {
        dispose();
        warn("unavailable", error);
      }
    });
  } catch (error) {
    warn("unavailable", error);
  }
}
