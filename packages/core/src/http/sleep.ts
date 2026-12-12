import { isAbortError } from './deadline.js';

/** Interrupt an admission or retry wait, even if the injected sleeper ignores cancellation. */
export async function abortableSleep(
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return;
  // The signal reaches the sleep itself, so the default one can drop its timer. An injected sleep
  // is free to ignore it, which is what the race below is for.
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        onAbort = (): void => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
      }),
      // The caller classifies cancellation after waking. Node's timers reject on abort.
      sleep(ms, signal).catch((err: unknown) => {
        if (!isAbortError(err)) throw err;
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
