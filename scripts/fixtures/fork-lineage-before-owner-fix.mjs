// Frozen pre-owner-fix 0.9.2 shim for negative controls only. Keep its failure
// behavior: FIFO disposal restores an inactive wrapper, partial install leaks.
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

/**
 * Install the fork-lineage shim.
 *
 * @param ctx - the host plugin context; the shim waits for both services.
 */
export function installForkLineage(ctx) {
  try {
    ctx.inject(DEPENDENCIES, (scope) => {
      const agentsService = scope.get("agents");
      const controllerService = scope.get("sessionController");
      // Cordis returns a fresh method proxy on every read. Patch the underlying
      // shared instances so identity checks and restoration survive those proxies.
      const agents = agentsService?.[ORIGINAL] ?? agentsService;
      const controller = controllerService?.[ORIGINAL] ?? controllerService;
      if (agents === undefined || agents === null) return;
      const methods = ["create", "createFromData"].filter((name) => typeof agents[name] === "function");
      if (methods.length === 0) return;

      const forkParent = new AsyncLocalStorage();
      let active = true;
      const creations = [];
      const originalFork =
        controller !== undefined && controller !== null && typeof controller.fork === "function"
          ? controller.fork
          : null;

      const withParent = (meta) => {
        const parent = active ? forkParent.getStore() : undefined;
        return parent !== undefined && meta !== null && typeof meta === "object" &&
          meta.isSeeded === true && meta.parentSession === undefined
          ? { ...meta, parentSession: parent }
          : meta;
      };

      // 0.3.0 creates the fork's SessionData before handing it to the registry.
      // Fill its header at the normal host creation boundary, before a provider
      // can persist it; never rewrite an already stored session or its events.
      // Optional injection must not prevent older hosts from using agents.create.
      scope.inject(["sessionData"], (dataScope) => {
        const service = dataScope.get("sessionData");
        const dataService = service?.[ORIGINAL] ?? service;
        if (typeof dataService?.create !== "function") return;
        const original = dataService.create;
        const wrapped = function (...args) {
          const index = typeof args[0] === "string" ? 1 : 0;
          const meta = withParent(args[index]);
          if (meta !== args[index]) args[index] = meta;
          return original.apply(this, args);
        };
        dataService.create = wrapped;
        dataScope.effect(() => () => {
          try {
            if (dataService.create === wrapped) dataService.create = original;
          } catch (error) {
            console.warn("bili-context-patch: fork lineage could not restore sessionData.create: " + (error && error.message));
          }
        });
      });

      // Preserve every argument, the receiver, return values and authored fields.
      // A SessionData is an owned class instance: do not spread it or replace its
      // methods. The registry fallback only replaces a missing-parent header.
      for (const name of methods) {
        const original = agents[name];
        const wrapped = function (...args) {
          const options = args[0];
          if (options !== null && typeof options === "object") {
            if (name === "createFromData" && options.header !== undefined) {
              const header = withParent(options.header);
              if (header !== options.header) options.header = Object.freeze(header);
            } else {
              const meta = withParent(options.meta);
              if (meta !== options.meta) args[0] = { ...options, meta };
            }
          }
          return original.apply(this, args);
        };
        agents[name] = wrapped;
        creations.push({ name, original, wrapped });
      }

      let fork;
      if (originalFork !== null) {
        fork = function fork(...args) {
          const request = args[0];
          const parent = request === undefined || request === null ? undefined : request.sessionId;
          if (!active || typeof parent !== "string" || parent === "") return originalFork.apply(this, args);
          return forkParent.run(parent, () => originalFork.apply(this, args));
        };
        controller.fork = fork;
      }

      scope.effect(() => () => {
        active = false;
        forkParent.disable();
        for (const { name, original, wrapped } of creations) {
          try {
            if (agents[name] === wrapped) agents[name] = original;
          } catch (error) {
            console.warn("bili-context-patch: fork lineage could not restore agents." + name + ": " + (error && error.message));
          }
        }
        if (originalFork === null) return;
        try {
          if (controller.fork === fork) controller.fork = originalFork;
        } catch (error) {
          console.warn("bili-context-patch: fork lineage could not restore sessionController.fork: " + (error && error.message));
        }
      });
    });
  } catch (error) {
    console.warn("bili-context-patch: fork lineage unavailable: " + (error && error.message));
  }
}
