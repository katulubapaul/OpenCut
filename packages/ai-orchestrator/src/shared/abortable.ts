/**
 * Settles with `work`, or rejects with the signal's reason as soon as `signal` aborts,
 * whichever comes first. Providers are untrusted and may ignore their signal; this keeps
 * timeouts and cancellation working regardless.
 */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // The provider's own outcome no longer matters, but must not go unhandled.
    work.catch(() => undefined);
    return Promise.reject(signal.reason as Error);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error("The provider failed."));
      },
    );
  });
}
