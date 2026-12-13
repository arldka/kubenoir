// Run async work a few at a time. Each case machine is 4 emulated CPUs and 3 GiB, and most of a
// build or a check is spent waiting on one machine, so several run side by side.
import { availableParallelism, totalmem } from "node:os";

const GIB = 1024 ** 3;

/**
 * How many machines to run at once: `VM_JOBS`, or what the host holds (a machine wants 4 CPUs and
 * 4 GiB with its overhead), at least one.
 */
export function jobs(env: string | undefined = process.env.VM_JOBS): number {
  const set = Number(env);
  if (env && Number.isInteger(set) && set >= 1) return set;
  return Math.max(1, Math.min(Math.floor(availableParallelism() / 4), Math.floor(totalmem() / (4 * GIB))));
}

/**
 * Run `fn` on every item, at most `limit` at a time, in the order given. Never throws: every
 * item's outcome is returned, in the order of the items.
 */
export async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<({ ok: true; value: R } | { ok: false; error: unknown })[]> {
  const results: ({ ok: true; value: R } | { ok: false; error: unknown })[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { ok: true, value: await fn(items[i]) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
