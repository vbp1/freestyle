export function reportError(
  error: unknown,
  context?: Record<string, unknown>,
): void {
  try {
    const err = error instanceof Error ? error : new Error(String(error));
    console.error(err, context);
  } catch {
    // Error reporting is best-effort — swallow everything.
  }
}

/**
 * Install global listeners that funnel uncaught errors and unhandled promise
 * rejections in this renderer window into {@link reportError}. Call once at
 * window bootstrap.
 */
export function installGlobalErrorHandlers(): void {
  window.addEventListener("error", (event) => {
    reportError(event.error ?? new Error(event.message), {
      kind: "window.onerror",
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    reportError(event.reason ?? new Error("Unhandled promise rejection"), {
      kind: "unhandledrejection",
    });
  });
}
