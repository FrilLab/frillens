export interface InstrumentationResult {
  ok: boolean;
  token: string;
  installedCount: number;
  skippedCount: number;
  reason?: string;
}

/**
 * Generates a self-contained page-world JavaScript expression that installs
 * transactionally-owned instrumentation under `window[globalKey]`.
 *
 * Guarantees:
 * - Explicit `token` ownership for every installation.
 * - Rollback of all partial wrappers/listeners/timers if installation fails or installs 0 hooks.
 * - Exact original property descriptor restoration ONLY when this session's wrapper is still top-most.
 * - Transparent pass-through deactivation when another library has wrapped on top of this wrapper.
 * - Idempotent token-checked teardown on explicit uninstall, TTL expiration, or `pagehide`.
 */
export function buildTransactionalInstallExpression(options: {
  globalKey: string;
  token: string;
  ttlMs: number;
  setupBody: string;
}): string {
  const keyLit = JSON.stringify(options.globalKey);
  const tokenLit = JSON.stringify(options.token);
  const ttlMs = Math.max(100, Math.trunc(options.ttlMs));

  return `(() => {
  const globalKey = ${keyLit};
  const token = ${tokenLit};
  const existing = window[globalKey];
  if (existing && existing.active) {
    if (existing.token === token) {
      return { ok: true, token, installedCount: existing.installedCount || 0, skippedCount: existing.skippedCount || 0 };
    }
    return { ok: false, token, installedCount: 0, skippedCount: 0, reason: "already_active" };
  }

  const restores = [];
  const cleanups = [];
  let installedCount = 0;
  let skippedCount = 0;
  let disposed = false;
  let ttlTimer = 0;

  const state = {
    token,
    active: true,
    installedCount: 0,
    skippedCount: 0,
    isActive() {
      return !disposed && state.active && window[globalKey] === state && state.token === token;
    },
    uninstall(expectedToken) {
      if (expectedToken && expectedToken !== token) return false;
      if (disposed) return true;
      disposed = true;
      state.active = false;
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = 0;
      }
      for (let i = cleanups.length - 1; i >= 0; i--) {
        try { cleanups[i](); } catch {}
      }
      cleanups.length = 0;
      for (let i = restores.length - 1; i >= 0; i--) {
        try { restores[i](); } catch {}
      }
      restores.length = 0;
      if (window[globalKey] === state) {
        try { delete window[globalKey]; } catch { window[globalKey] = undefined; }
      }
      return true;
    },
  };

  const addCleanup = (fn) => {
    if (typeof fn === "function") cleanups.push(fn);
  };

  const addListener = (target, type, listener, listenerOptions) => {
    if (!target || typeof target.addEventListener !== "function") return false;
    target.addEventListener(type, listener, listenerOptions);
    addCleanup(() => {
      try { target.removeEventListener(type, listener, listenerOptions); } catch {}
    });
    return true;
  };

  const wrapMethod = (target, prop, hooks) => {
    if (!target) {
      skippedCount += 1;
      return false;
    }
    const desc = Object.getOwnPropertyDescriptor(target, prop);
    if (!desc || !desc.configurable || typeof desc.value !== "function") {
      skippedCount += 1;
      return false;
    }
    const orig = desc.value;
    const onBefore = hooks && typeof hooks.before === "function" ? hooks.before : null;
    const onAfter = hooks && typeof hooks.after === "function" ? hooks.after : null;
    const onError = hooks && typeof hooks.error === "function" ? hooks.error : null;

    const wrapper = function(...args) {
      if (!state.isActive()) {
        return Reflect.apply(orig, this, args);
      }
      if (onBefore) {
        try { onBefore(this, args); } catch {}
      }
      let result;
      try {
        result = Reflect.apply(orig, this, args);
      } catch (err) {
        if (onError && state.isActive()) {
          try { onError(this, args, err); } catch {}
        }
        throw err;
      }
      if (onAfter && state.isActive()) {
        try { onAfter(this, args, result); } catch {}
      }
      return result;
    };

    try {
      Object.defineProperty(target, prop, {
        value: wrapper,
        writable: desc.writable,
        enumerable: desc.enumerable,
        configurable: desc.configurable,
      });
    } catch {
      skippedCount += 1;
      return false;
    }

    installedCount += 1;
    restores.push(() => {
      const current = Object.getOwnPropertyDescriptor(target, prop);
      if (current && current.value === wrapper) {
        Object.defineProperty(target, prop, desc);
      }
    });
    return true;
  };

  window[globalKey] = state;
  addListener(window, "pagehide", () => {
    state.uninstall(token);
  });

  try {
    ${options.setupBody}
  } catch (err) {
    state.uninstall(token);
    return {
      ok: false,
      token,
      installedCount: 0,
      skippedCount,
      reason: "install_error",
    };
  }

  state.installedCount = installedCount;
  state.skippedCount = skippedCount;

  if (installedCount === 0) {
    state.uninstall(token);
    return {
      ok: false,
      token,
      installedCount: 0,
      skippedCount,
      reason: "blocked_or_unsupported",
    };
  }

  ttlTimer = setTimeout(() => {
    if (window[globalKey] === state && state.token === token) {
      state.uninstall(token);
    }
  }, ${ttlMs});

  return {
    ok: true,
    token,
    installedCount,
    skippedCount,
  };
})()`;
}

/**
 * Generates an idempotent token-checked uninstall expression for `window[globalKey]`.
 */
export function buildTransactionalUninstallExpression(
  globalKey: string,
  expectedToken?: string | null,
): string {
  const keyLit = JSON.stringify(globalKey);
  const tokenLit = expectedToken ? JSON.stringify(expectedToken) : "null";
  return `(() => {
  const hook = window[${keyLit}];
  if (!hook || typeof hook.uninstall !== "function") return { ok: true, removed: false };
  const removed = hook.uninstall(${tokenLit});
  return { ok: Boolean(removed), removed: Boolean(removed) };
})()`;
}
