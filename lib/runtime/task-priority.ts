export type TaskPriority = "manual" | "visible" | "automatic";

const priorities = new WeakMap<AbortSignal, TaskPriority>();

export function markTaskPriority(
  signal: AbortSignal,
  priority: TaskPriority,
): AbortSignal {
  priorities.set(signal, priority);
  return signal;
}

export function taskPriority(signal?: AbortSignal): TaskPriority {
  return (signal && priorities.get(signal)) || "manual";
}

const ranks = { manual: 0, visible: 1, automatic: 2 } as const;

/** Age waiting work towards manual priority so a busy user cannot starve it. */
export function taskRank(
  priority: TaskPriority,
  queuedAt: number,
  now: number,
) {
  return Math.max(0, ranks[priority] - Math.floor((now - queuedAt) / 2000));
}

export function nextTaskIndex(
  tasks: readonly { priority: TaskPriority; queuedAt: number }[],
  now = Date.now(),
): number {
  let best = -1;
  let rank = Infinity;
  for (const [index, task] of tasks.entries()) {
    const candidate = taskRank(task.priority, task.queuedAt, now);
    if (candidate < rank) {
      best = index;
      rank = candidate;
    }
  }
  return best;
}
