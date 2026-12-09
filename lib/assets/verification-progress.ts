/**
 * Document-local UI progress. Milestones represent completed work, not an ETA
 * or a trust decision. Only active operations are retained.
 */
export function createVerificationProgressStore() {
  const active = new Map<number, { count: number; progress: number }>();
  const listeners = new Map<number, Set<() => void>>();

  function notify(id: number) {
    for (const listener of listeners.get(id) ?? []) listener();
  }

  function acquired(id: number) {
    const entry = active.get(id);
    if (!entry || entry.progress >= 50) return;
    entry.progress = 50;
    notify(id);
  }

  function begin(id: number) {
    const entry = active.get(id) ?? { count: 0, progress: 0 };
    entry.count++;
    if (!active.has(id)) {
      active.set(id, entry);
      notify(id);
    }
    let finished = false;
    return {
      acquired() {
        if (finished || active.get(id) !== entry || entry.progress >= 50)
          return;
        acquired(id);
      },
      finish() {
        if (finished) return;
        finished = true;
        if (active.get(id) !== entry) return;
        entry.count--;
        if (entry.count === 0) {
          active.delete(id);
          notify(id);
        }
      },
    };
  }

  function subscribe(id: number, listener: () => void) {
    const set = listeners.get(id) ?? new Set<() => void>();
    set.add(listener);
    listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0 && listeners.get(id) === set) listeners.delete(id);
    };
  }

  function clear() {
    const ids = [...active.keys()];
    active.clear();
    for (const id of ids) notify(id);
  }

  return {
    begin,
    acquired,
    subscribe,
    clear,
    get: (id: number) => active.get(id)?.progress,
  };
}

export type VerificationProgressStore = ReturnType<
  typeof createVerificationProgressStore
>;
