/**
 * Focus probe (Windows): where would typed text go right now?
 *
 * Talks to the long-lived `windows-focus-probe` helper, which answers each
 * request with one JSON line describing the foreground window, the text caret
 * and the focused UI element. All rectangles come back in physical screen
 * pixels; callers convert them to DIPs.
 *
 * Every call is bounded by a timeout and resolves to null on any failure, so
 * the pill can always fall back to its usual placement.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createAppLogger } from "@freestyle-voice/utils";
import { getNativeBinaryPath } from "./native-binary";

const log = createAppLogger("focus-probe");

/** [left, top, right, bottom] in physical screen pixels. */
export type PhysicalRect = [number, number, number, number];

export interface FocusProbeResult {
  /** The foreground window, or null when there is none. */
  fg: { class: string; rect: PhysicalRect } | null;
  /** The Win32 text caret, when the focused app exposes one. */
  caret: PhysicalRect | null;
  /** The focused UI Automation element. */
  field: { type: string; editable: boolean; rect: PhysicalRect | null } | null;
  /** True only when there is certainly nothing to type into. */
  noTarget: boolean;
}

let child: ChildProcess | null = null;
/** Answers arrive in request order; a timed-out request keeps its slot. */
const waiting: Array<(result: FocusProbeResult | null) => void> = [];
let disabled = false;

function ensureChild(): ChildProcess | null {
  if (child || disabled) return child;
  const binaryPath = getNativeBinaryPath("windows-focus-probe");
  if (!binaryPath) {
    log.debug("windows-focus-probe not found; caret placement unavailable");
    disabled = true;
    return null;
  }

  let proc: ChildProcess;
  try {
    proc = spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    log.warn(
      `Failed to start focus probe: ${err instanceof Error ? err.message : String(err)}`,
    );
    disabled = true;
    return null;
  }

  let lineBuffer = "";
  proc.stdout?.on("data", (data: Buffer) => {
    lineBuffer += data.toString();
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const resolve = waiting.shift();
      if (!resolve) continue;
      try {
        const parsed = JSON.parse(line) as FocusProbeResult & {
          error?: string;
        };
        resolve(parsed.error ? null : parsed);
      } catch {
        resolve(null);
      }
    }
  });
  proc.stderr?.on("data", (data: Buffer) => {
    log.debug(data.toString().trim());
  });
  const onGone = (reason: string): void => {
    if (child !== proc) return;
    child = null;
    log.warn(`Focus probe exited (${reason}); it restarts on next use`);
    for (const resolve of waiting.splice(0)) resolve(null);
  };
  proc.on("close", (code) => onGone(`code ${code}`));
  proc.on("error", (err) => onGone(err.message));

  child = proc;
  return proc;
}

/**
 * Ask the helper about the current focus. Resolves within `timeoutMs` — to
 * null if the helper is missing, slow or broken.
 */
export function probeFocus(
  timeoutMs: number,
): Promise<FocusProbeResult | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  const proc = ensureChild();
  if (!proc?.stdin?.writable) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: FocusProbeResult | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    waiting.push(finish);
    proc.stdin?.write("probe\n");
  });
}

/** Start the helper ahead of the first dictation (its first answer is slow). */
export function warmUpFocusProbe(): void {
  void probeFocus(2000);
}

export function stopFocusProbe(): void {
  disabled = true;
  const proc = child;
  child = null;
  for (const resolve of waiting.splice(0)) resolve(null);
  try {
    proc?.stdin?.end();
    proc?.kill();
  } catch {}
}
