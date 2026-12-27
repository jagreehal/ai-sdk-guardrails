/** Cancellable waiting, shared by the guardrail runtimes and the retry loops. */

/**
 * Runs `task` with a signal that aborts when `timeoutMs` passes or the caller's
 * `signal` aborts, and rejects with the abort reason as soon as either happens.
 */
export async function withTimeout<T>(
  task: (signal: AbortSignal) => Promise<T> | T,
  options: {
    /** Unset or 0 means no timeout. */
    timeoutMs?: number;
    signal?: AbortSignal;
    /** The error a timeout rejects with. */
    timeoutError: () => Error;
  },
): Promise<T> {
  const { timeoutMs, signal: caller, timeoutError } = options;
  const controller = new AbortController();

  const signal =
    caller === undefined
      ? controller.signal
      : AbortSignal.any([caller, controller.signal]);

  signal.throwIfAborted();

  const timer =
    timeoutMs === undefined || timeoutMs === 0
      ? undefined
      : setTimeout(() => {
          controller.abort(timeoutError());
        }, timeoutMs);

  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the caller's own abort reason
        reject(signal.reason);
      },
      { once: true },
    );
  });

  try {
    return await Promise.race([(async () => task(signal))(), aborted]);
  } finally {
    clearTimeout(timer);
  }
}

/** Milliseconds to wait before retry `attempt` (1-based). */
export function resolveBackoff(
  backoffMs: number | ((attempt: number) => number) | undefined,
  attempt: number,
): number {
  // oxlint-disable-next-line unicorn/no-instanceof-builtins -- narrows the callback form
  return backoffMs instanceof Function ? backoffMs(attempt) : (backoffMs ?? 0);
}

/** Waits before a retry, and rejects as soon as `signal` aborts. */
export async function backoffWait(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();

  if (ms <= 0) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the caller's own abort reason
      reject(signal?.reason);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', abort, { once: true });
  });
}
