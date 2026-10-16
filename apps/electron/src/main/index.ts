// Prevent EPIPE crashes when stdout/stderr is a closed pipe (e.g. Linux
// AppImage launched detached from a terminal).
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") return;
    throw err;
  });
}

// GUI apps on macOS inherit the minimal launchd PATH (/usr/bin:/bin:/usr/sbin:/sbin)
// which excludes Homebrew directories where cmake and other tools live.
if (process.platform === "darwin") {
  const extra = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
  ];
  const current = process.env.PATH ?? "";
  const dirs = current.split(":");
  const missing = extra.filter((p) => !dirs.includes(p));
  if (missing.length > 0) {
    process.env.PATH = `${current}:${missing.join(":")}`;
  }
}

// In development, load a local-only env file (cwd: apps/electron) so flags like
// FREESTYLE_ANALYTICS_DEV=1 take effect without exporting them in the shell.
// `process.env.NODE_ENV` is replaced at build time (see electron.vite.config.ts),
// so this whole block is dead-code-eliminated from packaged/production builds.
if (process.env.NODE_ENV !== "production") {
  const proc = process as typeof process & {
    loadEnvFile?: (path?: string) => void;
  };
  try {
    proc.loadEnvFile?.(".env.local");
  } catch {
    // no .env.local present — that's fine
  }
}

import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import {
  type AppType,
  activateManagedMlxRuntimeForAppVersion,
  captureException,
  closeDb,
  disposeServerPlugins,
  prefetchManagedMlxRuntimeForAppRelease,
  reconcileUnsupportedMlxVoiceDefault,
  shutdownPosthog,
  startServer as startFreestyleServer,
  stopMlxServer,
  stopWhisperServer,
} from "@freestyle-voice/server";
import { createAppLogger, enableFileLogging } from "@freestyle-voice/utils";
import { serverUrlSchema } from "@freestyle-voice/validations";
import {
  app,
  BrowserWindow,
  clipboard,
  type Display,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  screen,
  shell,
  systemPreferences,
  Tray,
} from "electron";
import { autoUpdater } from "electron-updater";
import { hc } from "hono/client";
import icon from "../../resources/icon.png?asset";
import trayIconPath from "../../resources/tray/logoTemplate.png?asset";
import { isActiveAudioPlaybackMode } from "../shared/audio-playback";
import { getDefaultHotkey } from "../shared/hotkey-defaults";
import type { OpenAppCandidate } from "../shared/open-apps";
import { normalizePillCancelMode } from "../shared/pill-cancel";
import { bearerAuthHeaders } from "../shared/server-auth";
import { SETTINGS_KEYS } from "../shared/settings-keys";
import { AudioPlaybackController } from "./audio-control/controller";
import { recoverDuckedVolumeFromCrash } from "./audio-control/volume-ducker";
import {
  type FocusProbeResult,
  type PhysicalRect,
  probeFocus,
  stopFocusProbe,
  warmUpFocusProbe,
} from "./focus-probe";
import { HotkeyRecorder } from "./hotkey-recorder";
import { normalizeAccelerator } from "./hotkey-utils";
import { NativeKeyListener } from "./key-listener";
import * as linuxAutostart from "./linux-autostart";
import { checkLinuxSetup } from "./linux-setup";
import { MicListener } from "./mic-listener";
import {
  isWaylandSession,
  pasteIntoFocusedApp,
  startLinuxPasteHelper,
  stopLinuxPasteHelper,
} from "./paste";
import {
  type DictationPermission,
  missingDictationPermission,
  resolveAccessibilityPermission,
  type StartupPermissionWarning,
  startupPermissionWarning,
} from "./permission-checks";
import {
  FreestyleEventType,
  OutputMode,
  PipelineStage,
  relayEvent,
} from "./plugins/index";
import { initPluginUiHost, invalidatePluginViews } from "./plugins/ui-host";

// Test isolation: E2E/probe runs in the unpackaged dev binary would otherwise
// share the real "Electron" userData (settings.json included) with a running
// dev instance. Must be set before anything reads app.getPath("userData").
if (process.env.FREESTYLE_USER_DATA) {
  app.setPath("userData", process.env.FREESTYLE_USER_DATA);
}

const log = createAppLogger("electron");
const hotkeyLog = createAppLogger("hotkey");
const hotkeyRecorderLog = createAppLogger("hotkey-recorder");

// Persist all logs (this process + the in-process server) to a single rotating
// file so users can share diagnostics. `app.getPath("logs")` resolves to
// ~/Library/Logs/Freestyle (macOS), %APPDATA%\Freestyle\logs (Windows), or
// ~/.config/Freestyle/logs (Linux). enableFileLogging() is order-independent:
// it also back-fills loggers that were created during module import.
let logsDir = "";
try {
  logsDir = app.getPath("logs");
  enableFileLogging(logsDir);
  log.info(`File logging enabled at ${logsDir}`);
} catch (err) {
  log.error(`Failed to enable file logging: ${String(err)}`);
}

// Global crash handlers — without these, errors in the main process vanish
// silently (no console in a packaged app). Log + report to PostHog, then for a
// truly uncaught exception show a dialog and quit, since process state is
// unknown after that point.
let isHandlingFatal = false;
process.on("uncaughtException", (err, origin) => {
  if (isHandlingFatal) return;
  isHandlingFatal = true;
  log.error(`Uncaught exception (${origin}): ${err?.stack ?? String(err)}`);
  try {
    captureException(err, { source: "main", origin });
  } catch {
    // never let reporting block the crash path
  }
  try {
    dialog.showMessageBoxSync({
      type: "error",
      title: "Freestyle ran into a problem",
      message: "Freestyle hit an unexpected error and needs to close.",
      detail:
        `${String(err?.message ?? err)}\n\n` + `Logs are saved at:\n${logsDir}`,
      buttons: ["Quit"],
    });
  } catch {
    // dialog may be unavailable before the app is ready
  }
  void shutdownPosthog()
    .catch(() => {})
    .finally(() => app.exit(1));
});

process.on("unhandledRejection", (reason) => {
  log.error(
    `Unhandled rejection: ${
      reason instanceof Error
        ? (reason.stack ?? reason.message)
        : String(reason)
    }`,
  );
  try {
    captureException(
      reason instanceof Error ? reason : new Error(String(reason)),
      { source: "main", kind: "unhandledRejection" },
    );
  } catch {
    // best-effort
  }
});

const DEFAULT_PORT = 4649;
/**
 * The pill's own slot: every position in this file is computed against these
 * dimensions, whatever size the window currently is. See `pillExpandOffset`.
 */
const APP_WIDTH = 160;
const APP_HEIGHT = 60;
/**
 * The window is grown to this while the renderer shows its expanded status
 * card (a failure the user has to answer — see `pill:set-expanded`). The extra
 * area is transparent and empty, so it stays collapsed the rest of the time
 * rather than sitting over the user's screen as a dead zone.
 */
const PILL_CARD_WIDTH = 340;
const PILL_CARD_HEIGHT = 144;

// Hot-rect: click-through except the reported surface; poll flips interactivity.

type PillHotRect = { x: number; y: number; width: number; height: number };
let pillHotRect: PillHotRect | null = null;
let pillHotPollTimer: NodeJS.Timeout | null = null;

function stopPillHotPoll(): void {
  if (pillHotPollTimer) {
    clearInterval(pillHotPollTimer);
    pillHotPollTimer = null;
  }
}

function setPillHotRect(rect: PillHotRect | null): void {
  // Tests drive the surfaces with synthetic DOM events; the machine's real
  // cursor must not be able to flip interactivity under them.
  if (process.env.FREESTYLE_E2E === "1") return;
  pillHotRect = rect;
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (!rect) {
    stopPillHotPoll();
    win.setIgnoreMouseEvents(false);
    return;
  }
  win.setIgnoreMouseEvents(true, { forward: process.platform !== "linux" });
  if (pillHotPollTimer) return;
  pillHotPollTimer = setInterval(() => {
    const w = mainWindow;
    const hot = pillHotRect;
    if (!w || w.isDestroyed() || !hot || !w.isVisible()) return;
    const bounds = w.getBounds();
    const cursor = screen.getCursorScreenPoint();
    const inside =
      cursor.x >= bounds.x + hot.x &&
      cursor.x <= bounds.x + hot.x + hot.width &&
      cursor.y >= bounds.y + hot.y &&
      cursor.y <= bounds.y + hot.y + hot.height;
    if (!inside) return;
    pillHotRect = null;
    stopPillHotPoll();
    w.setIgnoreMouseEvents(false);
    w.webContents.send("pill:hot-enter");
  }, 120);
}

// ---------------------------------------------------------------------------
// settings.json helpers — single source for read/write of the lightweight
// JSON file the main process uses for settings it needs before the server
// is available (pillPosition, onboardingComplete, autoUpdate).
// ---------------------------------------------------------------------------

let settingsCache: Record<string, unknown> | null = null;

function readSettings(): Record<string, unknown> {
  if (settingsCache) return settingsCache;
  try {
    const settingsPath = join(app.getPath("userData"), "settings.json");
    settingsCache = JSON.parse(
      require("node:fs").readFileSync(settingsPath, "utf-8"),
    );
    return settingsCache!;
  } catch {
    settingsCache = {};
    return settingsCache;
  }
}

function writeSettings(patch: Record<string, unknown>): void {
  try {
    const settingsPath = join(app.getPath("userData"), "settings.json");
    const data = { ...readSettings(), ...patch };
    require("node:fs").writeFileSync(
      settingsPath,
      JSON.stringify(data, null, 2),
    );
    settingsCache = data;
  } catch {
    // ignore
  }
}

/**
 * The configured Freestyle server URL, if the user has set one. When present,
 * the app talks to that server (for server-owned data: settings, history,
 * plugins, transcription) instead of the locally-run one. Returns an empty
 * string when using the default local server.
 *
 * The local server is always started regardless, so switching back to local
 * (or between remotes) never requires a restart — see the startup block.
 */
function getServerUrl(): string {
  const parsed = serverUrlSchema.safeParse(readSettings().serverUrl);
  return parsed.success ? parsed.data : "";
}

/** Optional bearer token sent to a configured server ("" = none). */
function getServerToken(): string {
  const raw = readSettings().serverToken;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Authorization headers for main-process API calls to a configured server.
 * Empty when no token is set (the default local-server case), so loopback
 * requests are unaffected.
 */
function getServerAuthHeaders(): Record<string, string> {
  return bearerAuthHeaders(getServerToken());
}

/**
 * Typed `hc` client bound to the current server target (local or configured
 * remote) with auth headers — the main-process counterpart to the renderer's
 * getClient(). Reads the target per call, so it always tracks the latest
 * server:changed state without a restart.
 */
function serverClient() {
  return hc<AppType>(getServerBaseUrl(), { headers: getServerAuthHeaders() });
}

/** Relay a main-process pipeline event to the current server target with auth. */
function relayServerEvent(event: Parameters<typeof relayEvent>[1]): void {
  relayEvent(getServerBaseUrl(), event, getServerAuthHeaders());
}

/**
 * Base URL the app uses to reach the Freestyle server: the configured remote
 * URL, or the locally-run server on the resolved port. The DB lives behind the
 * server, so all server-owned data (settings, plugins) is read through it.
 */
function getServerBaseUrl(): string {
  return getServerUrl() || `http://127.0.0.1:${serverPort}`;
}

/**
 * Broadcast a server target change (URL/token) to all renderer windows so they
 * re-point their API clients and refetch, without an app restart. Cached plugin
 * views are dropped too, since they hold pages loaded from the previous origin.
 */
function broadcastServerChanged(): void {
  mainWindow?.webContents.send("server:changed");
  settingsWindow?.webContents.send("server:changed");
  invalidatePluginViews();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let httpServer: any = null;
let serverPort = DEFAULT_PORT;
let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
// In-flight settings-window creation. createSettingsWindow awaits an onboarding
// probe before it assigns settingsWindow, so this serializes concurrent opens
// to avoid spawning a second window during that gap.
let settingsWindowCreating: Promise<void> | null = null;
let tray: Tray | null = null;
let keyListener: NativeKeyListener | null = null;
// Latching flag: records that the native key listener started successfully.
// It persists while the listener is temporarily torn down for hotkey recording,
// but is never used to override the current macOS Accessibility trust result.
let accessibilityConfirmed = false;
let hotkeyPressed = false;
let currentHotkeyAccel: string | null = null;
let hotkeyActivationMode: "hold" | "toggle" = "hold";
let micListener: MicListener | null = null;
let hotkeyRecorder: HotkeyRecorder | null = null;
const audioPlaybackController = new AudioPlaybackController();

function stopHotkeyRecorderProcess(): void {
  hotkeyRecorder?.stop();
  hotkeyRecorder = null;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      // Without this, Chromium's media stack refuses to play <video>/<audio>
      // served from the scheme (the sign-in demo video, for one).
      stream: true,
    },
  },
]);

function registerAppProtocol(): void {
  protocol.handle("app", (request) => {
    const url = new URL(request.url);
    let filePath = join(
      __dirname,
      "../renderer",
      decodeURIComponent(url.pathname),
    );

    // If the path has no file extension, serve the dashboard SPA fallback.
    // pill.html is loaded directly by its full path and doesn't need a fallback.
    if (!filePath.match(/\.\w+$/)) {
      filePath = join(__dirname, "../renderer/index.html");
    }

    return net.fetch(pathToFileURL(filePath).toString());
  });
}

function getPillURL(): string {
  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    return `${process.env.ELECTRON_RENDERER_URL}/pill.html`;
  }
  return "app://renderer/pill.html";
}

function getDashboardURL(path = "/"): string {
  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    return `${process.env.ELECTRON_RENDERER_URL}${path}`;
  }
  return `app://renderer${path}`;
}

// Tracks the exact coordinates of the last programmatic setPosition call.
// The move listener compares reported coords against this target and ignores
// matching events, eliminating the fixed-timeout race condition.
let programmaticTarget: { x: number; y: number } | null = null;
let programmaticCleanupTimer: NodeJS.Timeout | null = null;

function markProgrammaticTarget(x: number, y: number): void {
  programmaticTarget = { x, y };
  if (programmaticCleanupTimer) clearTimeout(programmaticCleanupTimer);
  // Safety: clear the target after 1s in case the OS never delivers a settle event.
  programmaticCleanupTimer = setTimeout(() => {
    programmaticTarget = null;
    programmaticCleanupTimer = null;
  }, 1000);
}

/**
 * How far the window's origin has been pushed out to make room for the
 * expanded card, so the pill itself doesn't move. Zero while collapsed.
 *
 * Everything else in this file works in *slot* coordinates — where the
 * collapsed 160x60 pill sits — and this offset is applied at the two places
 * that touch real window coordinates: `setProgrammaticPosition` on the way
 * out, and the `move` listener on the way in. Latching it at expand time
 * (rather than recomputing it) guarantees the collapse lands exactly where
 * the expand started, even if the anchor preference changed in between.
 */
let pillExpandOffset = { dx: 0, dy: 0 };
/** Which expanded size `pillExpandOffset` was computed for. */

function setProgrammaticPosition(
  win: BrowserWindow,
  x: number,
  y: number,
): void {
  const tx = x - pillExpandOffset.dx;
  const ty = y - pillExpandOffset.dy;
  markProgrammaticTarget(tx, ty);
  win.setPosition(tx, ty);
  const [ax, ay] = win.getPosition();
  if (ax !== tx || ay !== ty) markProgrammaticTarget(ax, ay);
}

/** Which capsule edge stays pinned when the window grows around the pill. */
function getPillAnchor(): { side: "center" | "right"; edge: "top" | "bottom" } {
  if (pillCaretAnchor) return { side: "center", edge: pillCaretAnchor.edge };
  const position = (readSettings().pillPosition as string) || "bottom-center";
  if (position === "custom") {
    return {
      side: "center",
      edge: getPillAlignmentForCustom() === "custom-top" ? "top" : "bottom",
    };
  }
  return {
    side: position.endsWith("right") ? "right" : "center",
    edge: position.startsWith("top") ? "top" : "bottom",
  };
}

/**
 * Grow/shrink the pill window around the pill, keeping the capsule's anchored
 * edge fixed on screen. The renderer drives this: it asks for the room a beat
 * before it animates the card in, and gives it back once the card is gone.
 */
function setPillExpanded(expanded: boolean): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const isExpanded = pillExpandOffset.dx !== 0 || pillExpandOffset.dy !== 0;
  // No-op if already collapsed/same size; re-run on size change to keep anchor.
  if (expanded === isExpanded && !expanded) return;
  if (expanded && isExpanded) {
    const bounds = win.getBounds();
    if (
      bounds.width === PILL_CARD_WIDTH &&
      bounds.height === PILL_CARD_HEIGHT
    ) {
      return;
    }
  }

  const previousOffset = pillExpandOffset;
  const [x, y] = win.getPosition();
  let target: { x: number; y: number; width: number; height: number };

  if (expanded) {
    const { side, edge } = getPillAnchor();
    const width = PILL_CARD_WIDTH;
    const height = PILL_CARD_HEIGHT;
    pillExpandOffset = {
      dx:
        side === "right"
          ? width - APP_WIDTH
          : Math.round((width - APP_WIDTH) / 2),
      dy: edge === "top" ? 0 : height - APP_HEIGHT,
    };
    // Offset is from the collapsed slot; rebase before applying (may already be expanded).
    const slotX = x + previousOffset.dx;
    const slotY = y + previousOffset.dy;
    target = {
      x: slotX - pillExpandOffset.dx,
      y: slotY - pillExpandOffset.dy,
      width,
      height,
    };
  } else {
    target = {
      x: x + pillExpandOffset.dx,
      y: y + pillExpandOffset.dy,
      width: APP_WIDTH,
      height: APP_HEIGHT,
    };
    pillExpandOffset = { dx: 0, dy: 0 };
    // The collapsed capsule is a plain interactive window again.
    setPillHotRect(null);
  }

  markProgrammaticTarget(target.x, target.y);
  // The window is created non-resizable, which on some platforms also pins
  // its size against setBounds. Lift the constraint just for this call.
  win.setResizable(true);
  win.setBounds(target);
  win.setResizable(false);
  updatePillEscape();
}

// Returns the pill alignment token for a custom position, using the actual
// display the window resides on — safe for multi-monitor setups.
function getPillAlignmentForCustom(): "custom-top" | "custom-bottom" {
  if (!mainWindow) return "custom-bottom";
  const [wx, wy] = mainWindow.getPosition();
  const display = screen.getDisplayMatching({
    x: wx,
    y: wy,
    width: APP_WIDTH,
    height: APP_HEIGHT,
  });
  const midY = display.workArea.y + display.workArea.height / 2;
  return wy < midY ? "custom-top" : "custom-bottom";
}

// Computes a preset pill slot for a specific display. The pill is aligned
// inside the window via CSS (justify-center or justify-end).
function presetPositionForDisplay(
  display: Display,
  position: string,
): { x: number; y: number } {
  const { x: waX, y: waY, width, height } = display.workArea;
  const bottomInset = Math.max(
    0,
    display.bounds.y + display.bounds.height - (waY + height),
  );
  const overlap = process.platform !== "darwin" && bottomInset > 0 ? 14 : -8;
  const centerX = waX + Math.round((width - APP_WIDTH) / 2);
  const rightX = waX + width - APP_WIDTH;
  const bottomY = waY + height - APP_HEIGHT + overlap;

  switch (position) {
    case "top-center":
      return { x: centerX, y: waY };
    case "top-right":
      return { x: rightX, y: waY };
    case "bottom-right":
      return { x: rightX, y: bottomY };
    default:
      return { x: centerX, y: bottomY };
  }
}

/**
 * Screen bounds (top-left origin, in screen coordinates) of the currently
 * focused *external* application window, or null if it can't be determined.
 *
 * Used to anchor the pill to the display the user is actually typing on, which
 * the cursor's display alone can't tell us: a keyboard-driven user often leaves
 * the mouse resting on a different monitor. This is intentionally async/native
 * (AppleScript / PowerShell), so it is never awaited on the pill-show hot path —
 * the pill shows immediately on the cursor's display and re-anchors here if this
 * resolves to a different one.
 */
async function getFocusedWindowBounds(): Promise<{
  x: number;
  y: number;
  width: number;
  height: number;
} | null> {
  try {
    if (process.platform === "darwin") {
      // `position`/`size` of the frontmost app's front window via Accessibility.
      const out = await execAsync(
        "osascript",
        [
          "-e",
          'tell application "System Events" to tell (first application process whose frontmost is true) to get {position, size} of front window',
        ],
        1500,
      );
      // osascript returns e.g. "12, -340, 800, 600" (x, y, w, h).
      const nums = out
        .split(",")
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isFinite(n));
      if (nums.length < 4) return null;
      const [x, y, width, height] = nums;
      if (width <= 0 || height <= 0) return null;
      return { x, y, width, height };
    }

    if (process.platform === "win32") {
      const script = `
        Add-Type @"
          using System;
          using System.Runtime.InteropServices;
          public class Win32Rect {
            [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
            [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
            [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
          }
"@
        $hwnd = [Win32Rect]::GetForegroundWindow()
        $r = New-Object Win32Rect+RECT
        [Win32Rect]::GetWindowRect($hwnd, [ref]$r) | Out-Null
        "$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
      `;
      const out = await execAsync(
        "powershell",
        ["-NoProfile", "-Command", script],
        2000,
      );
      const nums = out
        .split(",")
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isFinite(n));
      if (nums.length < 4) return null;
      const [left, top, right, bottom] = nums;
      const width = right - left;
      const height = bottom - top;
      if (width <= 0 || height <= 0) return null;
      return { x: left, y: top, width, height };
    }

    // Linux compositors vary too much for a reliable synchronous rect; the
    // cursor's display is used as-is there.
    return null;
  } catch {
    return null;
  }
}

/**
 * The Electron display the focused external window is on, or null if it can't
 * be determined. Falls back to the cursor's display at call sites.
 */
async function getFocusedWindowDisplay(): Promise<Electron.Display | null> {
  const bounds = await getFocusedWindowBounds();
  if (!bounds) return null;
  return screen.getDisplayMatching(bounds);
}

// Preset positions follow the display under the cursor so the pill appears
// on whichever monitor the user is working on. Custom positions can be on
// any display — they are saved as absolute screen coordinates and
// bounds-checked on restore.
function getAppWindowPosition(preferredDisplay?: Electron.Display | null): {
  x: number;
  y: number;
} {
  // Anchor preset positions to the focused window's display when known,
  // otherwise the display containing the cursor rather than the primary
  // display, so multi-monitor users see the pill where they are working.
  const activeDisplay =
    preferredDisplay ??
    screen.getDisplayNearestPoint(screen.getCursorScreenPoint());

  // Read pill position preference
  const position = (readSettings().pillPosition as string) || "bottom-center";

  if (position === "custom") {
    const custom = readSettings().pillCustomPosition as
      | { x: number; y: number }
      | undefined;
    if (
      custom &&
      typeof custom.x === "number" &&
      typeof custom.y === "number"
    ) {
      const display = screen.getDisplayMatching({
        x: custom.x,
        y: custom.y,
        width: APP_WIDTH,
        height: APP_HEIGHT,
      });
      const wa = display.workArea;
      if (
        custom.x >= wa.x &&
        custom.x + APP_WIDTH <= wa.x + wa.width &&
        custom.y >= wa.y &&
        custom.y <= wa.y + wa.height
      ) {
        // A custom slot is the user's *offset*, not an absolute point on one
        // monitor: when the cursor is on a different display, carry the same
        // fractional position over so the pill follows them there.
        if (display.id === activeDisplay.id) return custom;
        const activeWa = activeDisplay.workArea;
        const fx =
          wa.width > APP_WIDTH
            ? (custom.x - wa.x) / (wa.width - APP_WIDTH)
            : 0.5;
        const fy =
          wa.height > APP_HEIGHT
            ? (custom.y - wa.y) / (wa.height - APP_HEIGHT)
            : 1;
        return {
          x: Math.round(
            activeWa.x +
              Math.min(1, Math.max(0, fx)) * (activeWa.width - APP_WIDTH),
          ),
          y: Math.round(
            activeWa.y +
              Math.min(1, Math.max(0, fy)) * (activeWa.height - APP_HEIGHT),
          ),
        };
      }
      // Saved position is off-screen; reset to default.
      writeSettings({
        pillPosition: "bottom-center",
        pillCustomPosition: undefined,
      });
    }
    return presetPositionForDisplay(activeDisplay, "bottom-center");
  }

  return presetPositionForDisplay(activeDisplay, position);
}

function createAppWindow(): void {
  const { x, y } = getAppWindowPosition();

  // Mark the initial position as programmatic so the move listener ignores it.
  markProgrammaticTarget(x, y);

  mainWindow = new BrowserWindow({
    width: APP_WIDTH,
    height: APP_HEIGHT,
    x,
    y,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    roundedCorners: true,
    autoHideMenuBar: true,
    focusable: false,
    ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
    ...(process.platform === "linux" ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: false,
      // The pill is a transparent always-on-top overlay; Chromium's occlusion
      // tracker misreads it (notably under Xvfb) and stops producing frames,
      // freezing rAF-driven morphs mid-animation. Keep its renderer ticking.
      backgroundThrottling: false,
    },
  });

  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
  });

  let moveTimeout: NodeJS.Timeout | null = null;
  let moveBurst = 0;
  let userMoved = false;
  mainWindow.on("will-move", () => {
    userMoved = true;
  });
  mainWindow.on("move", () => {
    if (!mainWindow) return;
    const [rawX, rawY] = mainWindow.getPosition();

    // Ignore events that match the programmatic target (the window settling
    // after a setProgrammaticPosition call). Clear the target once we see
    // the first matching position so subsequent real drags are captured.
    if (
      programmaticTarget &&
      rawX === programmaticTarget.x &&
      rawY === programmaticTarget.y
    ) {
      if (programmaticCleanupTimer) clearTimeout(programmaticCleanupTimer);
      programmaticTarget = null;
      programmaticCleanupTimer = null;
      return;
    }

    // If programmaticTarget is set but coords don't match yet, the window is
    // still mid-animation — ignore until it settles.
    if (programmaticTarget) return;

    // Work in slot coordinates: while the status card is up the window origin
    // sits outside the capsule, and saving *that* as the custom position would
    // walk the pill across the screen on every expand/collapse cycle.
    const nx = rawX + pillExpandOffset.dx;
    const ny = rawY + pillExpandOffset.dy;

    // Ignore sub-threshold moves so accidental bumps don't override the preset.
    const currentSetting = readSettings().pillPosition as string;
    if (currentSetting !== "custom") {
      // Compare against the preset slot on the display the window is actually
      // on — not the cursor's display. Using the cursor here let a trailing
      // settle event (fired after the cursor had moved to another monitor)
      // look like a manual drag, which latched pillPosition to "custom" and
      // froze the pill on one screen.
      const windowDisplay = screen.getDisplayMatching({
        x: nx,
        y: ny,
        width: APP_WIDTH,
        height: APP_HEIGHT,
      });
      const presetPos = presetPositionForDisplay(windowDisplay, currentSetting);
      if (Math.abs(nx - presetPos.x) < 10 && Math.abs(ny - presetPos.y) < 10)
        return;
    }

    moveBurst++;
    if (moveTimeout) clearTimeout(moveTimeout);
    moveTimeout = setTimeout(() => {
      const burst = moveBurst;
      const dragged = userMoved;
      moveBurst = 0;
      userMoved = false;
      if (!mainWindow || (burst < 3 && !dragged)) return;
      const [fx, fy] = mainWindow.getPosition();
      writeSettings({
        pillPosition: "custom",
        pillCustomPosition: {
          x: fx + pillExpandOffset.dx,
          y: fy + pillExpandOffset.dy,
        },
      });
      const alignment = getPillAlignmentForCustom();
      mainWindow.webContents.send("settings:pill-position-changed", alignment);
      settingsWindow?.webContents.send(
        "settings:pill-position-changed",
        alignment,
      );
    }, 200);
  });

  // A rebuild replaces `mainWindow` before the old one finishes closing, so
  // only clear the reference if it still points at this window.
  const pillWindow = mainWindow;
  mainWindow.on("closed", () => {
    if (moveTimeout) {
      clearTimeout(moveTimeout);
      moveTimeout = null;
    }
    if (mainWindow === pillWindow) mainWindow = null;
  });

  // A dead renderer leaves a window that can never draw the capsule again.
  // Drop it rather than rebuild on the spot: the next hotkey press builds a
  // fresh one. Rebuilding immediately loops while Windows is shutting down
  // or logging off, when every new renderer dies at birth.
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    log.warn(`Pill renderer gone: ${details.reason} (${details.exitCode})`);
    if (mainWindow === pillWindow) mainWindow = null;
    pillWindow.destroy();
    // Reset the session latches a dictation in flight would have cleared.
    hidePill();
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: "deny" };
  });

  mainWindow.loadURL(getPillURL());

  if (is.dev && process.env.FREESTYLE_PILL_DEVTOOLS === "1") {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }
}

function createSettingsWindow(initialPath?: string): Promise<void> {
  // Serialize concurrent opens: the first call owns creation, the rest await it.
  if (settingsWindowCreating) return settingsWindowCreating;
  if (settingsWindow) return Promise.resolve();
  const creation = buildSettingsWindow(initialPath).finally(() => {
    settingsWindowCreating = null;
  });
  settingsWindowCreating = creation;
  return creation;
}

async function buildSettingsWindow(initialPath?: string): Promise<void> {
  // Resolve the initial route BEFORE creating the window. The onboarding probe
  // is an async server call; doing it first means there's no await gap between
  // assigning `settingsWindow` and using it, so a close (or a concurrent open)
  // during the probe can't null-deref or show a half-loaded window.
  const startPath = (await isOnboardingActive())
    ? "/onboarding"
    : (initialPath ?? "/today");

  settingsWindow = new BrowserWindow({
    width: 1152,
    height: 648,
    minWidth: 720,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === "darwin"
      ? {
          backgroundColor: "#00000000",
          transparent: true,
          vibrancy: "under-window" as const,
          visualEffectState: "active" as const,
        }
      : {}),
    titleBarStyle: process.platform === "darwin" ? "hidden" : "default",
    trafficLightPosition:
      process.platform === "darwin" ? { x: 16, y: 16 } : undefined,
    ...(process.platform === "linux" ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: false,
    },
  });

  settingsWindow.on("ready-to-show", () => {
    if (process.platform === "darwin") {
      app.dock?.show();
      app.focus({ steal: true });
    }
    settingsWindow!.show();
    settingsWindow!.focus();
  });

  settingsWindow.on("closed", () => {
    if (hotkeyRecorder) {
      stopHotkeyRecorderProcess();
      scheduleHotkeyRegistration(currentHotkeyAccel ?? undefined);
    }
    settingsWindow = null;
  });

  settingsWindow.on("enter-full-screen", () => {
    settingsWindow?.webContents.send("fullscreen:changed", true);
  });

  settingsWindow.on("leave-full-screen", () => {
    settingsWindow?.webContents.send("fullscreen:changed", false);
  });

  settingsWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: "deny" };
  });

  // Wire the plugin UI host (view manager + host-action/view IPC) to this
  // window. Discovery, install, and asset serving all live server-side now;
  // the renderer talks to the server directly for those.
  initPluginUiHost({
    window: settingsWindow,
    getServerBaseUrl,
    getServerToken,
    onAction: handlePluginAction,
  });

  settingsWindow.loadURL(getDashboardURL(startPath));
}

/** Perform a host action requested by a plugin UI page over the bridge. */
function handlePluginAction(
  channel: keyof import("freestyle-voice").HostActions,
  payload: unknown,
): void {
  switch (channel) {
    case "copy": {
      const { text } = payload as { text: string };
      if (text) clipboard.writeText(text);
      break;
    }
    case "toast": {
      const { message } = payload as { message: string };
      if (message && Notification.isSupported()) {
        new Notification({ title: "Freestyle", body: message }).show();
      }
      break;
    }
    case "navigate": {
      const { to } = payload as { to: string };
      settingsWindow?.webContents.send("plugin:navigate", to);
      break;
    }
  }
}

/**
 * Resolves once a freshly-created pill window has finished loading and is
 * visible.  `null` when no deferred show is in progress.
 */
let pillReadyPromise: Promise<void> | null = null;
/** A dictation wants the pill on screen (cleared by hidePill). */
let pillWanted = false;

/**
 * Create the pill window hidden and resolve once its renderer can take IPC.
 * While this is pending, `sendHotkeyDown` defers its messages and `showPill`
 * defers the reveal, so nothing sent to a half-loaded page is lost.
 */
function loadPillWindow(): Promise<void> {
  createAppWindow();
  // createAppWindow() synchronously assigns mainWindow, but TypeScript
  // cannot track mutations through function calls.
  const win = mainWindow as BrowserWindow | null;
  if (!win) return Promise.resolve();

  const ready = new Promise<void>((resolve) => {
    const done = (): void => {
      if (pillReadyPromise === ready) pillReadyPromise = null;
      resolve();
    };
    // A window closed before it finishes loading must not strand the
    // deferred IPC calls waiting on this promise.
    win.once("closed", done);
    win.webContents.once("did-finish-load", () => {
      win.removeListener("closed", done);
      done();
      // A rebuild requested while this window was loading may have been
      // about a display or GPU state this window was created under.
      if (pillRebuildPending) schedulePillRebuild("deferred while loading");
    });
  });
  pillReadyPromise = ready;
  return ready;
}

// ---- Pill placement at the text caret (Windows) ----
// At hotkey down the focus probe tells us where the text will go. The capsule
// then sits right next to the caret (or the focused text field), so the user
// sees both that recording is on and where the words will land. Without that,
// it takes the usual slot on the display of the window being worked in.

/** How long a hotkey press may wait for the probe before showing the pill. */
const FOCUS_PROBE_TIMEOUT_MS = 150;
/** Space between the caret line and the capsule, in DIPs. */
const CARET_GAP = 4;
/** The capsule's inset from its window edge (renderer margin), in DIPs. */
const CAPSULE_INSET = 8;
/**
 * A focused field taller than this is a whole editor or page, not a line to
 * type on: hugging its edge would put the capsule far from the text.
 */
const MAX_ANCHOR_FIELD_HEIGHT = 160;

/** Set while the capsule is pinned next to the caret for this dictation. */
let pillCaretAnchor: { edge: "top" | "bottom" } | null = null;

function physicalToDip(r: PhysicalRect): Electron.Rectangle {
  return screen.screenToDipRect(null, {
    x: r[0],
    y: r[1],
    width: Math.max(1, r[2] - r[0]),
    height: Math.max(1, r[3] - r[1]),
  });
}

/**
 * Window slot that puts the capsule just below the caret line (or above it
 * when there is no room below). `edge` is the capsule edge facing the text.
 */
function caretSlotFor(
  target: FocusProbeResult,
): { x: number; y: number; edge: "top" | "bottom" } | null {
  let line: Electron.Rectangle;
  let centerX: number;
  if (target.caret) {
    line = physicalToDip(target.caret);
    centerX = line.x;
  } else if (target.field?.editable && target.field.rect) {
    line = physicalToDip(target.field.rect);
    if (line.height > MAX_ANCHOR_FIELD_HEIGHT) return null;
    // The caret position is unknown: favour the start of the field, where
    // short inputs keep their text.
    centerX = line.x + Math.min(line.width, 240) / 2;
  } else {
    return null;
  }

  const wa = screen.getDisplayMatching(line).workArea;
  const x = Math.round(
    Math.min(
      Math.max(centerX - APP_WIDTH / 2, wa.x),
      wa.x + wa.width - APP_WIDTH,
    ),
  );
  const below = line.y + line.height + CARET_GAP - CAPSULE_INSET;
  if (below + APP_HEIGHT <= wa.y + wa.height) {
    return { x, y: Math.round(below), edge: "top" };
  }
  const above = line.y - CARET_GAP + CAPSULE_INSET - APP_HEIGHT;
  if (above >= wa.y) return { x, y: Math.round(above), edge: "bottom" };
  return null;
}

/** The display of the window being worked in, when the probe saw one. */
function foregroundDisplay(
  target: FocusProbeResult | null,
): Electron.Display | null {
  if (!target?.fg || target.noTarget) return null;
  return screen.getDisplayMatching(physicalToDip(target.fg.rect));
}

/** Tell the pill which capsule edge faces its anchor. */
function sendPillAlignment(): void {
  let alignment: string;
  if (pillCaretAnchor) {
    alignment = pillCaretAnchor.edge === "top" ? "custom-top" : "custom-bottom";
  } else {
    const position = (readSettings().pillPosition as string) || "bottom-center";
    alignment = position === "custom" ? getPillAlignmentForCustom() : position;
  }
  mainWindow?.webContents.send("settings:pill-position-changed", alignment);
}

function revealPill(target: FocusProbeResult | null): void {
  if (!mainWindow) return;
  mainWindow.webContents.send(
    "pill:paste-target-missing",
    target?.noTarget === true,
  );
  if (!mainWindow.isVisible()) {
    const wasAnchored = pillCaretAnchor !== null;
    const slot = target ? caretSlotFor(target) : null;
    log.debug(
      `Pill placement: ${slot ? `caret ${slot.x},${slot.y} (${slot.edge})` : "slot"} for ${JSON.stringify(target)}`,
    );
    pillCaretAnchor = slot ? { edge: slot.edge } : null;
    const { x, y } = slot ?? getAppWindowPosition(foregroundDisplay(target));
    setProgrammaticPosition(mainWindow, x, y);
    if (slot || wasAnchored) sendPillAlignment();
    mainWindow.showInactive();
    // Topmost is set once at creation, but any other always-on-top window
    // activated since then sits above it. Bump it back up without taking
    // focus, or the capsule shows behind the very window it is over.
    mainWindow.setAlwaysOnTop(true, "screen-saver");
    mainWindow.moveTop();
  }
  updatePillEscape();
  // The probe already placed it on the right display; this slower lookup is
  // for platforms without one.
  if (!target) anchorPillToFocusedDisplay();
}

function showPill(): void {
  pillWanted = true;
  if (!mainWindow && !pillReadyPromise) void loadPillWindow();

  // Reveal once the window can draw (first use, or a rebuild in flight) and
  // the probe has answered — unless the dictation ended in the meantime.
  const ready = pillReadyPromise ?? Promise.resolve();
  void Promise.all([ready, probeFocus(FOCUS_PROBE_TIMEOUT_MS)]).then(
    ([, target]) => {
      if (pillWanted) revealPill(target);
    },
  );
}

// ---- Pill self-heal ----
// After sleep/wake, a monitor being plugged in or out, a scale change or a GPU
// process restart, Windows can stop compositing the transparent pill window
// while its renderer keeps running: the start chime plays, recording and paste
// work, but the capsule never appears again until the app restarts. The pill is
// hidden between dictations, so rebuilding it then costs nothing visible.
let pillRebuildPending = false;
let pillRebuildTimer: NodeJS.Timeout | null = null;
const pillRebuildReasons = new Set<string>();
/** Wake and replug fire several of these at once; rebuild once they settle. */
const PILL_REBUILD_DEBOUNCE_MS = 1500;

function schedulePillRebuild(reason: string): void {
  pillRebuildReasons.add(reason);
  if (pillRebuildTimer) clearTimeout(pillRebuildTimer);
  pillRebuildTimer = setTimeout(() => {
    pillRebuildTimer = null;
    rebuildPillWindow();
  }, PILL_REBUILD_DEBOUNCE_MS);
}

function rebuildPillWindow(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    // Nothing built yet: the next showPill() creates a fresh window anyway.
    pillRebuildPending = false;
    pillRebuildReasons.clear();
    return;
  }
  if (win.isVisible() || pillReadyPromise) {
    // Never pull the pill out from under a dictation; hidePill() retries.
    pillRebuildPending = true;
    return;
  }
  const reasons = [...pillRebuildReasons].join(", ");
  pillRebuildPending = false;
  pillRebuildReasons.clear();
  log.info(`Rebuilding pill window (${reasons})`);
  mainWindow = null;
  win.destroy();
  void loadPillWindow();
}

/**
 * Re-anchor the pill to the display the user is actually typing on once we can
 * learn it from the focused window (an async native call). Shown immediately on
 * the cursor's display; this quietly corrects the monitor when the mouse rests
 * on a different one than the keyboard focus. No-op for custom (dragged)
 * positions and while the pill is expanded, so it never fights a card
 * animation or overrides a user-placed slot.
 */
function anchorPillToFocusedDisplay(): void {
  const position = (readSettings().pillPosition as string) || "bottom-center";
  if (position === "custom") return;

  void getFocusedWindowDisplay().then((focusedDisplay) => {
    if (!focusedDisplay || !mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) return;
    // Don't move the window out from under an in-progress card expansion.
    if (pillExpandOffset.dx !== 0 || pillExpandOffset.dy !== 0) return;

    const [curX, curY] = mainWindow.getPosition();
    const currentDisplay = screen.getDisplayMatching({
      x: curX,
      y: curY,
      width: APP_WIDTH,
      height: APP_HEIGHT,
    });
    if (currentDisplay.id === focusedDisplay.id) return;

    const { x, y } = getAppWindowPosition(focusedDisplay);
    setProgrammaticPosition(mainWindow, x, y);
  });
}

function updatePillEscape(): void {
  if (mainWindow?.isVisible()) {
    if (!globalShortcut.isRegistered("Escape")) {
      globalShortcut.register("Escape", () => {
        if (mainWindow?.isVisible()) {
          mainWindow.webContents.send("pill:cancel");
        }
      });
    }
  } else {
    try {
      globalShortcut.unregister("Escape");
    } catch {}
  }
}

// -- Async helper: run a command without blocking the main thread --
function execAsync(
  cmd: string,
  args: string[],
  timeoutMs: number,
  maxBuffer?: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        encoding: "utf-8",
        timeout: timeoutMs,
        ...(maxBuffer ? { maxBuffer } : {}),
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve((stdout as string).trim());
      },
    );
  });
}

function getFreestyleAppExclusions(): Set<string> {
  return new Set(
    [app.getName(), app.name, "Freestyle", "Electron"]
      .map((name) => name?.trim().toLowerCase())
      .filter((name): name is string => Boolean(name)),
  );
}

function normalizeOpenAppCandidates(
  rawLabels: readonly string[],
): OpenAppCandidate[] {
  const exclusions = getFreestyleAppExclusions();
  const deduped = new Map<string, OpenAppCandidate>();

  for (const rawLabel of rawLabels) {
    const label = rawLabel.replace(/\s+/g, " ").trim();
    if (!label) continue;

    const match = label.toLowerCase();
    if (exclusions.has(match)) continue;

    if (!deduped.has(match)) {
      deduped.set(match, { label, match });
    }
  }

  return [...deduped.values()].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
  );
}

function parseContextAppLabel(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { app?: string };
    return parsed.app ? [parsed.app] : [];
  } catch {
    return [raw];
  }
}

// -- macOS: Get frontmost app + browser tab context via AppleScript --
async function getMacFrontmostApp(): Promise<string | null> {
  try {
    const appName = await execAsync(
      "osascript",
      [
        "-e",
        'tell application "System Events" to get name of first application process whose frontmost is true',
      ],
      2000,
    );

    const chromiumBrowsers = [
      "Google Chrome",
      "Arc",
      "Brave Browser",
      "Microsoft Edge",
    ];

    try {
      if (appName === "Safari") {
        const result = await execAsync(
          "osascript",
          [
            "-e",
            'tell application "Safari" to return {URL of current tab of front window, name of current tab of front window}',
          ],
          2000,
        );
        const idx = result.indexOf(", ");
        if (idx > 0) {
          return JSON.stringify({
            app: appName,
            url: result.substring(0, idx),
            title: result.substring(idx + 2),
          });
        }
      } else if (appName === "Firefox") {
        const title = await execAsync(
          "osascript",
          [
            "-e",
            'tell application "System Events" to get name of front window of application process "Firefox"',
          ],
          2000,
        );
        return JSON.stringify({ app: appName, windowTitle: title });
      } else if (chromiumBrowsers.includes(appName)) {
        const result = await execAsync(
          "osascript",
          [
            "-e",
            `tell application "${appName}" to return {URL of active tab of front window, title of active tab of front window}`,
          ],
          2000,
        );
        const idx = result.indexOf(", ");
        if (idx > 0) {
          return JSON.stringify({
            app: appName,
            url: result.substring(0, idx),
            title: result.substring(idx + 2),
          });
        }
      }
    } catch {
      // Browser tab access failed — fall back to app name only
    }

    return JSON.stringify({ app: appName });
  } catch {
    return null;
  }
}

async function getMacOpenAppCandidates(): Promise<OpenAppCandidate[]> {
  try {
    const result = await execAsync(
      "osascript",
      [
        "-e",
        'tell application "System Events" to get name of every application process whose background only is false and visible is true',
      ],
      2000,
    );

    return normalizeOpenAppCandidates(result.split(","));
  } catch {
    return [];
  }
}

// -- Windows: Get foreground window process name + title via PowerShell --
async function getWindowsFrontmostApp(): Promise<string | null> {
  try {
    const script = `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        using System.Text;
        public class Win32 {
          [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
          [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
          [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        }
"@
      $hwnd = [Win32]::GetForegroundWindow()
      $sb = New-Object System.Text.StringBuilder 256
      [Win32]::GetWindowText($hwnd, $sb, 256) | Out-Null
      $title = $sb.ToString()
      $pid = 0
      [Win32]::GetWindowThreadProcessId($hwnd, [ref]$pid) | Out-Null
      $proc = Get-Process -Id $pid -ErrorAction SilentlyContinue
      "$($proc.ProcessName)|$title"
    `;
    const result = await execAsync(
      "powershell",
      ["-NoProfile", "-Command", script],
      3000,
    );

    const pipeIdx = result.indexOf("|");
    if (pipeIdx > 0) {
      const processName = result.substring(0, pipeIdx);
      const windowTitle = result.substring(pipeIdx + 1);
      return JSON.stringify({ app: processName, windowTitle });
    }
    return JSON.stringify({ app: result });
  } catch {
    return null;
  }
}

async function getWindowsOpenAppCandidates(): Promise<OpenAppCandidate[]> {
  try {
    const script = `
      $apps = Get-Process |
        Where-Object { $_.MainWindowTitle -and $_.ProcessName } |
        Select-Object -Property ProcessName |
        Sort-Object ProcessName -Unique |
        ConvertTo-Json -Compress
      $apps
    `;
    const result = await execAsync(
      "powershell",
      ["-NoProfile", "-Command", script],
      3000,
    );

    const parsed = JSON.parse(result) as
      | { ProcessName?: string }
      | Array<{ ProcessName?: string }>;
    const apps = Array.isArray(parsed) ? parsed : [parsed];

    return normalizeOpenAppCandidates(
      apps
        .map((entry) => entry.ProcessName?.trim())
        .filter((entry): entry is string => Boolean(entry)),
    );
  } catch {
    return [];
  }
}

// -- Linux: Get active window name + title (Wayland compositors + X11) --
async function getLinuxFrontmostApp(): Promise<string | null> {
  if (isWaylandSession()) {
    return (
      (await getSwayFrontmostApp()) ??
      (await getGnomeFrontmostApp()) ??
      (await getLinuxX11FrontmostApp())
    );
  }
  return getLinuxX11FrontmostApp();
}

interface SwayNode {
  focused?: boolean;
  name?: string;
  app_id?: string | null;
  window_properties?: { class?: string };
  nodes?: SwayNode[];
  floating_nodes?: SwayNode[];
}

function findFocusedSwayNode(node: SwayNode): SwayNode | null {
  if (node.focused) return node;
  for (const child of [...(node.nodes ?? []), ...(node.floating_nodes ?? [])]) {
    const hit = findFocusedSwayNode(child);
    if (hit) return hit;
  }
  return null;
}

async function getSwayFrontmostApp(): Promise<string | null> {
  try {
    const output = await execAsync("swaymsg", ["-t", "get_tree"], 2000);
    const focused = findFocusedSwayNode(JSON.parse(output) as SwayNode);
    if (!focused) return null;
    return JSON.stringify({
      app: focused.app_id ?? focused.window_properties?.class ?? "Unknown",
      windowTitle: focused.name ?? "",
    });
  } catch {
    return null;
  }
}

async function getGnomeFrontmostApp(): Promise<string | null> {
  try {
    const output = await execAsync(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.gnome.Shell",
        "--object-path",
        "/org/gnome/Shell/Introspect",
        "--method",
        "org.gnome.Shell.Introspect.GetWindows",
      ],
      2000,
    );
    for (const win of output.split(/uint64 \d+:/).slice(1)) {
      if (!/'has-focus':\s*<true>/.test(win)) continue;
      const app =
        /'wm-class':\s*<'((?:[^'\\]|\\.)*)'>/.exec(win)?.[1] ?? "Unknown";
      const title = /'title':\s*<'((?:[^'\\]|\\.)*)'>/.exec(win)?.[1] ?? "";
      return JSON.stringify({ app, windowTitle: title });
    }
    return null;
  } catch {
    return null;
  }
}

async function getLinuxX11FrontmostApp(): Promise<string | null> {
  try {
    const windowTitle = await execAsync(
      "xdotool",
      ["getactivewindow", "getwindowname"],
      2000,
    );

    let processName = "";
    try {
      const pid = await execAsync(
        "xdotool",
        ["getactivewindow", "getwindowpid"],
        2000,
      );
      processName = await execAsync("cat", [`/proc/${pid}/comm`], 1000);
    } catch {
      // some windows don't expose PID
    }

    return JSON.stringify({
      app: processName || "Unknown",
      windowTitle,
    });
  } catch {
    return null;
  }
}

async function getLinuxOpenAppCandidates(): Promise<OpenAppCandidate[]> {
  try {
    const result = await execAsync("wmctrl", ["-lx"], 2000);
    const labels = result
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        const wmClass = parts[3] ?? "";
        return wmClass.split(".").at(-1)?.replace(/[_-]+/g, " ") ?? "";
      });

    const candidates = normalizeOpenAppCandidates(labels);
    if (candidates.length > 0) return candidates;
  } catch {
    // Fall back to the current app only when a visible window list is unavailable.
  }

  return normalizeOpenAppCandidates(
    parseContextAppLabel(await getLinuxFrontmostApp()),
  );
}

async function getOpenAppCandidates(): Promise<OpenAppCandidate[]> {
  if (process.platform === "darwin") {
    return getMacOpenAppCandidates();
  }
  if (process.platform === "win32") {
    return getWindowsOpenAppCandidates();
  }
  if (process.platform === "linux") {
    return getLinuxOpenAppCandidates();
  }
  return [];
}

function hidePill(): void {
  pillWanted = false;
  if (mainWindow?.isVisible()) {
    mainWindow.hide();
  }
  mainWindow?.webContents.send("pill:paste-target-missing", false);
  if (pillRebuildPending) schedulePillRebuild("deferred until idle");
  // The next session starts as a bare capsule, so give the extra room back
  // now — the renderer's own collapse only runs when it animates a card away.
  setPillExpanded(false);
  // Session ended (cancel, error, or paste complete). Clear latched hotkey
  // state so the next press starts fresh — e.g. after ESC while still
  // holding the dictation key.
  hotkeyPressed = false;
  clearHotkeyStuckWatchdog();
  try {
    mainWindow?.setFocusable(false);
  } catch {}
  // Unregister Escape shortcut when pill is hidden
  try {
    globalShortcut.unregister("Escape");
  } catch {}
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mechanically deliver final dictation text to the user's focused app — paste
 * or copy, exactly as resolved. The `beforeOutput` plugin hook already ran
 * server-side (`POST /api/output/deliver`, called by the renderer before this
 * is invoked), so `text`/`mode` here are the host's final word: no hook runs
 * in this process anymore. Emits the `outputDelivered` event (relayed to the
 * server's `event` hook sink) with whatever mode was ultimately used.
 */
async function deliverOutput(
  text: string,
  mode: typeof OutputMode.Paste | typeof OutputMode.Clipboard,
): Promise<void> {
  if (!text.trim()) {
    relayServerEvent({
      type: FreestyleEventType.OutputDelivered,
      text,
      mode: OutputMode.None,
    });
    return;
  }

  try {
    if (mode === OutputMode.Paste) {
      await pasteIntoFocusedApp(text);
    } else {
      clipboard.writeText(text);
    }
  } catch (err) {
    // pasteIntoFocusedApp left the transcript on the clipboard — tell the user
    // instead of letting the dictation silently vanish.
    notifyPasteFailed();
    relayServerEvent({
      type: FreestyleEventType.PipelineError,
      stage: PipelineStage.Output,
      message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  relayServerEvent({
    type: FreestyleEventType.OutputDelivered,
    text,
    mode,
  });
}

function resetOnboarding(): void {
  writeSettings({ onboardingComplete: false });
  showSettingsWindow("/onboarding");
}

// Per-request timeout for main-process API calls to the server.
const SERVER_SETTING_TIMEOUT_MS = 5000;
// How long boot waits for the server to answer before registering the hotkey
// with whatever it can read (falling back to the default accelerator).
const SERVER_READY_TIMEOUT_MS = 5000;

async function putServerSetting(key: string, value: string): Promise<boolean> {
  try {
    const res = await serverClient().api.settings[":key"].$put(
      { param: { key }, json: { value } },
      { init: { signal: AbortSignal.timeout(SERVER_SETTING_TIMEOUT_MS) } },
    );
    return res.ok;
  } catch (err) {
    log.warn(`Failed to save setting "${key}":`, err);
    return false;
  }
}

/**
 * Read all server-owned settings in one request. Returns `null` when the server
 * is unreachable — distinct from an empty map (server reachable, nothing
 * stored) so callers don't mistake a network blip for "unset" and clobber
 * last-known-good values (e.g. reverting the hotkey mode to its default).
 *
 * All server-owned state (settings, models, history, plugins) lives behind the
 * server — local or a configured remote — so the main process reads it through
 * the API rather than opening the SQLite file directly. This keeps a single
 * source of truth and makes a configured remote server behave identically.
 */
async function getServerSettings(): Promise<Record<string, string> | null> {
  try {
    const res = await serverClient().api.settings.$get(
      {},
      { init: { signal: AbortSignal.timeout(SERVER_SETTING_TIMEOUT_MS) } },
    );
    if (!res.ok) return null;
    return (await res.json()) as Record<string, string>;
  } catch {
    return null;
  }
}

/** Number of configured models behind the current server (0 when unreachable). */
async function getConfiguredModelCount(): Promise<number> {
  try {
    const res = await serverClient().api.models.configured.$get(
      {},
      { init: { signal: AbortSignal.timeout(SERVER_SETTING_TIMEOUT_MS) } },
    );
    if (!res.ok) return 0;
    const data = (await res.json()) as unknown[];
    return Array.isArray(data) ? data.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Matches the route decision in buildSettingsWindow. Existing users who have
 * configured models are treated as onboarded even if the lightweight setting
 * predates onboardingComplete.
 */
async function isOnboardingActive(): Promise<boolean> {
  if (readSettings().onboardingComplete === true) return false;
  return (await getConfiguredModelCount()) === 0;
}

/**
 * Probe `/api/health` at `baseUrl` and confirm it's actually a Freestyle server
 * (not some other service that happens to hold the port). Returns false on any
 * network error or non-matching identity.
 */
async function probeServerHealth(
  baseUrl: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const res = await net.fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { status?: string; name?: string };
    return data.status === "ok" && data.name === "freestyle";
  } catch {
    return false;
  }
}

/**
 * Resolve once the current server target answers `/api/health`, or after
 * `timeoutMs`. Used at boot before the first settings read, since the local
 * server starts asynchronously (fire-and-forget) and may not be listening yet.
 */
async function waitForServerReady(
  timeoutMs = SERVER_READY_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeServerHealth(getServerBaseUrl(), 1000)) return true;
    await wait(150);
  }
  return false;
}

// Dev-only: reset every sector tone to off and cleanup intensity to medium.
async function resetToneConfiguration(): Promise<void> {
  const resets: ReadonlyArray<readonly [string, string]> = [
    [SETTINGS_KEYS.cleanupPersonalTone, "off"],
    [SETTINGS_KEYS.cleanupWorkTone, "off"],
    [SETTINGS_KEYS.cleanupEmailTone, "off"],
    [SETTINGS_KEYS.cleanupOverallTone, "off"],
    [SETTINGS_KEYS.cleanupIntensity, "medium"],
  ];

  // Always write through the server so the values land in the DB the app reads
  // from — local or a configured remote.
  const results = await Promise.all(
    resets.map(([key, value]) => putServerSetting(key, value)),
  );
  if (results.some((ok) => !ok)) {
    log.warn("Reset tone configuration failed: one or more settings rejected");
  }

  const tonePath = "/settings/tone";
  if (!settingsWindow) {
    void createSettingsWindow(tonePath);
    return;
  }

  const url = getDashboardURL(tonePath);
  const current = settingsWindow.webContents.getURL();
  if (current.includes(tonePath)) {
    settingsWindow.webContents.reloadIgnoringCache();
  } else {
    void settingsWindow.loadURL(url);
  }
  if (process.platform === "darwin") {
    app.dock?.show();
    app.focus({ steal: true });
  }
  settingsWindow.show();
  settingsWindow.focus();
}

async function factoryReset(): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: "warning",
    buttons: ["Cancel", "Hard Reset"],
    defaultId: 0,
    cancelId: 0,
    title: "Hard Reset (Dev)",
    message: "Delete all Freestyle settings & data and restart?",
    detail:
      "Removes settings, API keys, history, and dictionary/vocabulary, then " +
      "relaunches into onboarding. Downloaded voice models are kept. macOS " +
      "Microphone/Accessibility permissions are not affected.",
  });
  if (response !== 1) return;

  try {
    await stopWhisperServer().catch(() => {});
    await stopMlxServer().catch(() => {});

    if (keyListener) {
      keyListener.stop();
      keyListener = null;
    }
    if (micListener) {
      micListener.stop();
      micListener = null;
    }
    if (process.platform === "win32") {
      globalShortcut.unregisterAll();
    }

    try {
      closeDb();
    } catch {}

    if (httpServer) {
      httpServer.close();
      httpServer = null;
    }

    const userData = app.getPath("userData");
    for (const f of [
      "settings.json",
      "freestyle.db",
      "freestyle.db-wal",
      "freestyle.db-shm",
    ]) {
      await rm(join(userData, f), { force: true });
    }

    settingsCache = null;
    if (process.platform === "linux") {
      linuxAutostart.setEnabled(false);
    } else {
      app.setLoginItemSettings({ openAtLogin: false });
    }

    app.relaunch();
    app.exit(0);
  } catch (err) {
    log.error(
      `factory-reset failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    dialog.showErrorBox(
      "Hard Reset failed",
      `${err instanceof Error ? err.message : String(err)}\n\nThe app may be in a partially reset state. Quit and relaunch manually.`,
    );
  }
}

function showSettingsWindow(path?: string): void {
  if (!settingsWindow) {
    void createSettingsWindow(path);
    return;
  }
  if (path) {
    void settingsWindow.loadURL(getDashboardURL(path));
  }
  if (process.platform === "darwin") {
    app.dock?.show();
    app.focus({ steal: true });
  }
  settingsWindow.show();
  settingsWindow.focus();
}

const ACCESSIBILITY_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility";
const MICROPHONE_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone";

function hasCurrentAccessibilityPermission(): boolean {
  if (process.platform !== "darwin") return true;
  const state = resolveAccessibilityPermission(
    process.platform,
    systemPreferences.isTrustedAccessibilityClient(false),
    accessibilityConfirmed,
  );
  if (accessibilityConfirmed && !state.accessibilityConfirmed) {
    hotkeyLog.warn("macOS Accessibility permission is no longer available.");
  }
  accessibilityConfirmed = state.accessibilityConfirmed;
  return state.granted;
}

function getMissingDictationPermission(): DictationPermission | null {
  const microphoneStatus = getCurrentMicrophonePermission();
  return missingDictationPermission(
    process.platform,
    hasCurrentAccessibilityPermission(),
    microphoneStatus,
  );
}

function getCurrentMicrophonePermission(): string {
  return process.platform === "darwin" || process.platform === "win32"
    ? systemPreferences.getMediaAccessStatus("microphone")
    : "unknown";
}

function openAccessibilitySettings(): void {
  if (process.platform !== "darwin") return;
  // Passing true adds Freestyle to the Accessibility list and shows the native
  // prompt; macOS still requires the user to enable the toggle themselves.
  systemPreferences.isTrustedAccessibilityClient(true);
  void shell.openExternal(ACCESSIBILITY_SETTINGS_URL);
}

function openMicrophoneSettings(): void {
  if (process.platform === "darwin") {
    void shell.openExternal(MICROPHONE_SETTINGS_URL);
  } else if (process.platform === "win32") {
    void shell.openExternal("ms-settings:privacy-microphone");
  }
}

let permissionDialogPromise: Promise<void> | null = null;

function showRequiredPermissionDialog(
  permission: StartupPermissionWarning,
): Promise<void> {
  if (permissionDialogPromise) return permissionDialogPromise;

  const accessibility = permission === "accessibility";
  const both = permission === "accessibility-and-microphone";
  permissionDialogPromise = dialog
    .showMessageBox({
      type: "error",
      title: both
        ? "Permissions Required"
        : accessibility
          ? "Accessibility Permission Required"
          : "Microphone Permission Required",
      message: both
        ? "Accessibility and Microphone permissions are required before dictation can work."
        : accessibility
          ? "Accessibility permission is required for dictation and text insertion."
          : "Microphone access is required to record dictation.",
      detail: both
        ? "Enable Freestyle in System Settings > Privacy & Security under Accessibility and Microphone."
        : accessibility
          ? "Enable Freestyle in System Settings > Privacy & Security > Accessibility."
          : process.platform === "darwin"
            ? "Enable Freestyle in System Settings > Privacy & Security > Microphone."
            : "Enable microphone access for Freestyle in Windows Settings.",
      buttons: both
        ? ["Open Accessibility Settings", "Open Microphone Settings", "Not Now"]
        : ["Open System Settings", "Cancel"],
      defaultId: 0,
      cancelId: both ? 2 : 1,
    })
    .then(({ response }) => {
      if (both) {
        if (response === 0) openAccessibilitySettings();
        if (response === 1) openMicrophoneSettings();
      } else if (response === 0 && accessibility) {
        openAccessibilitySettings();
      } else if (response === 0) {
        openMicrophoneSettings();
      }
    })
    .finally(() => {
      permissionDialogPromise = null;
    });
  return permissionDialogPromise;
}

function isRunningFromReadOnlyLocation(): boolean {
  if (process.platform !== "darwin") return false;
  const exePath = app.getPath("exe");
  if (
    exePath.startsWith("/Volumes/") ||
    exePath.includes("/AppTranslocation/")
  ) {
    return true;
  }
  try {
    const { accessSync, constants } = require("node:fs");
    accessSync(dirname(exePath), constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

const READ_ONLY_UPDATE_RE = /EROFS|EACCES|read[- ]only|permission denied/i;

let readOnlyDialogShown = false;

function showMoveToApplicationsDialog(): void {
  if (readOnlyDialogShown) return;
  readOnlyDialogShown = true;
  dialog.showMessageBox({
    type: "warning",
    title: "Move to Applications",
    message:
      "Freestyle is running from a read-only location and can\u2019t update itself.",
    detail:
      "Please drag Freestyle into your Applications folder and relaunch it from there.",
    buttons: ["OK"],
  });
}

function restartAndUpdate(): void {
  isUpdaterQuitting = true;
  autoUpdater.quitAndInstall();
}

/** Mark state as downloading, notify the settings window, and kick off the download. */
function triggerDownloadUpdate(): void {
  updateDownloadState = "downloading";
  settingsWindow?.webContents.send("updater:downloading");
  autoUpdater.downloadUpdate().catch((err) => {
    log.warn(`downloadUpdate rejected: ${err}`);
  });
}

async function checkForUpdatesFromMenu(): Promise<void> {
  if (is.dev) {
    dialog.showMessageBox({
      type: "info",
      title: "Check for Updates",
      message: "Update checking is not available in development mode.",
    });
    return;
  }
  if (isRunningFromReadOnlyLocation()) {
    showMoveToApplicationsDialog();
    return;
  }
  if (updateDownloadState === "downloaded") {
    restartAndUpdate();
    return;
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    // Swallow the auto-download rejection (see runUpdateCheck).
    void result?.downloadPromise?.catch(() => {});
    const latest = result?.updateInfo?.version;
    if (latest && latest !== app.getVersion()) {
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "Update Available",
        message: `A new version (v${latest}) is available.`,
        detail: `You are currently running v${app.getVersion()}.`,
        buttons: ["Download", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) {
        triggerDownloadUpdate();
      }
    } else {
      dialog.showMessageBox({
        type: "info",
        title: "No Updates",
        message: "You are running the latest version.",
        detail: `Current version: v${app.getVersion()}`,
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (READ_ONLY_UPDATE_RE.test(msg) && isRunningFromReadOnlyLocation()) {
      showMoveToApplicationsDialog();
    } else {
      dialog.showMessageBox({
        type: "error",
        title: "Update Check Failed",
        message: "Unable to check for updates. Please try again later.",
      });
    }
  }
}

function buildUpdateMenuItem(): { label: string; click: () => void } {
  return updateDownloadState === "downloaded"
    ? { label: "Restart & Update", click: () => restartAndUpdate() }
    : { label: "Check for Updates...", click: () => checkForUpdatesFromMenu() };
}

function buildTrayContextMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: "Settings",
      click: () => showSettingsWindow("/settings"),
    },
    {
      label: "Help",
      click: () => showSettingsWindow("/help"),
    },
    buildUpdateMenuItem(),
    ...(is.dev
      ? [
          { type: "separator" as const },
          {
            label: "Reset Onboarding",
            click: resetOnboarding,
          },
          {
            label: "Reset Tone Configuration",
            click: () => {
              void resetToneConfiguration();
            },
          },
          {
            label: "Hard Reset",
            click: () => {
              void factoryReset();
            },
          },
        ]
      : []),
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        app.quit();
      },
    },
  ]);
}

function createTray(): void {
  const trayImage = nativeImage.createFromPath(trayIconPath);
  // Mark as template so macOS adapts to menu bar light/dark
  trayImage.setTemplateImage(true);

  tray = new Tray(trayImage);
  tray.setToolTip("Freestyle");

  if (process.platform === "linux") {
    // Linux desktop panels often don't fire the right-click event, so
    // assign the menu natively so the OS can register it via DBusMenu.
    tray.setContextMenu(buildTrayContextMenu());
  } else {
    // macOS/Windows: left-click opens settings, right-click shows menu.
    // Using setContextMenu on macOS would override the click handler.
    tray.on("right-click", () => {
      tray!.popUpContextMenu(buildTrayContextMenu());
    });
  }

  tray.on("click", () => {
    showSettingsWindow();
  });
}

// Rebuild the application menu so update-related labels stay current.
function rebuildMenus(): void {
  const appMenu = Menu.buildFromTemplate([
    ...(process.platform === "darwin"
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              {
                label: "Settings",
                accelerator: "CommandOrControl+,",
                click: () => showSettingsWindow("/settings"),
              },
              { type: "separator" as const },
              buildUpdateMenuItem(),
              ...(is.dev
                ? [
                    { type: "separator" as const },
                    {
                      label: "Reset Onboarding",
                      click: resetOnboarding,
                    },
                    {
                      label: "Reset Tone Configuration",
                      click: () => {
                        void resetToneConfiguration();
                      },
                    },
                    {
                      label: "Hard Reset",
                      click: () => {
                        void factoryReset();
                      },
                    },
                  ]
                : []),
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      role: "window",
      submenu: [{ role: "minimize" }, { role: "close" }],
    },
    {
      role: "help",
      submenu: [
        {
          label: "Freestyle Help",
          click: () => showSettingsWindow("/help"),
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(appMenu);

  // On Linux the tray menu is static (setContextMenu), so rebuild it
  // when update state changes. macOS/Windows rebuild on every right-click.
  if (process.platform === "linux") {
    tray?.setContextMenu(buildTrayContextMenu());
  }
}

// Prevent multiple instances.  If another instance already holds the lock,
// quit immediately and let the primary instance handle activation.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

app.on("second-instance", () => {
  if (settingsWindow) {
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
  } else {
    showSettingsWindow();
  }
});

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  void startLinuxPasteHelper();
  void recoverDuckedVolumeFromCrash();

  // Set app user model id for windows
  electronApp.setAppUserModelId("com.freestyle.app");

  // Override app.name so macOS menu shows "Freestyle" instead of the package name
  app.setName("Freestyle");

  // Register the custom app:// protocol for production SPA support
  registerAppProtocol();

  rebuildMenus();

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  app.on("browser-window-created", (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  // IPC: paste text at cursor. `appContext` is accepted for backward
  // compatibility with the preload signature but is unused here — the
  // `beforeOutput` hook already ran server-side (`POST /api/output/deliver`)
  // with it before the renderer called this.
  ipcMain.handle(
    "paste:text",
    async (_event, text: string, _appContext?: string | null) => {
      // Checked again now rather than trusting hotkey down: the user may
      // have clicked into a text field while talking.
      const target = await probeFocus(FOCUS_PROBE_TIMEOUT_MS);
      if (target?.noTarget && text.trim()) {
        await deliverOutput(text, OutputMode.Clipboard);
        notifyCopiedInsteadOfPasted();
        return;
      }
      await deliverOutput(text, OutputMode.Paste);
    },
  );

  // IPC: copy text to clipboard. See `paste:text` above re: `appContext`.
  ipcMain.handle(
    "copy:text",
    async (_event, text: string, _appContext?: string | null) => {
      await deliverOutput(text, OutputMode.Clipboard);
    },
  );

  ipcMain.handle("audio:prepare", async (_event, mode: unknown) => {
    if (!isActiveAudioPlaybackMode(mode)) return;
    await audioPlaybackController.prepare(mode);
  });

  ipcMain.handle("audio:duck", async () => {
    await audioPlaybackController.duck();
  });

  ipcMain.handle("audio:restore", async () => {
    await audioPlaybackController.restore();
  });

  // IPC: broadcast output mode changes to pill window
  ipcMain.on("settings:output-mode-changed", (_event, mode: string) => {
    mainWindow?.webContents.send("settings:output-mode-changed", mode);
  });

  ipcMain.on("settings:pill-cancel-mode-changed", (_event, mode: unknown) => {
    mainWindow?.webContents.send(
      "settings:pill-cancel-mode-changed",
      normalizePillCancelMode(mode),
    );
  });

  ipcMain.on("settings:audio-ducking-changed", (_event, enabled: boolean) => {
    mainWindow?.webContents.send("settings:audio-ducking-changed", enabled);
  });

  ipcMain.on("settings:audio-playback-mode-changed", (_event, mode: string) => {
    mainWindow?.webContents.send("settings:audio-playback-mode-changed", mode);
  });

  // IPC: relay cleanup-context changes (llm_cleanup / cleanup tones) from the
  // dashboard to the pill so it refreshes its cached routing decision instead
  // of re-fetching /api/settings on every recording start.
  ipcMain.on("settings:cleanup-context-changed", () => {
    mainWindow?.webContents.send("settings:cleanup-context-changed");
  });

  // IPC: hide the pill window on request from renderer
  ipcMain.on("pill:hide", () => {
    hidePill();
  });

  // IPC: the renderer needs (or no longer needs) room for the status card.
  ipcMain.on("pill:set-expanded", (_event, expanded: boolean) => {
    setPillExpanded(expanded === true);
  });

  // null = fully interactive; otherwise click-through outside the rect.
  ipcMain.on("pill:set-hot-rect", (_event, rect: unknown) => {
    if (rect === null) {
      setPillHotRect(null);
      return;
    }
    if (typeof rect !== "object" || rect === null) return;
    const { x, y, width, height } = rect as Record<string, unknown>;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof width !== "number" ||
      typeof height !== "number" ||
      ![x, y, width, height].every(Number.isFinite)
    ) {
      return;
    }
    setPillHotRect({ x, y, width, height });
  });

  // IPC: fan out per-frame audio levels from the pill to other windows
  // (e.g. the Today tutorial demo) so they can render a live waveform.
  ipcMain.on("audio:level", (_event, level: number) => {
    if (typeof level !== "number") return;
    settingsWindow?.webContents.send("audio:level", level);
  });

  // IPC: pill notifies that a transcription has finished + been pasted, so
  // history-driven views (Today, History) can refetch without polling.
  ipcMain.on("transcription:done", () => {
    settingsWindow?.webContents.send("transcription:done");
  });

  ipcMain.on("recording:committed", () => {
    relayServerEvent({
      type: FreestyleEventType.RecordingCommitted,
    });
  });

  ipcMain.on("recording:cancelled", () => {
    relayServerEvent({
      type: FreestyleEventType.RecordingCancelled,
    });
  });

  // IPC: expose the server port to the renderer
  ipcMain.handle("server:port", () => serverPort);

  // IPC: read the configured server URL ("" = use the local server).
  ipcMain.handle("server:url", () => getServerUrl());

  // IPC: persist the server URL. The local server keeps running regardless, so
  // switching between local and a configured URL takes effect immediately —
  // renderers re-point their clients on the "server:changed" broadcast and on
  // the next transcription's refreshApiBase(). Invalid values are ignored.
  ipcMain.handle("server:set-url", (_event, url: unknown) => {
    const parsed = serverUrlSchema.safeParse(url);
    if (parsed.success) {
      writeSettings({ serverUrl: parsed.data });
      broadcastServerChanged();
    }
    return getServerUrl();
  });

  // IPC: read/persist the optional bearer token for a configured server.
  ipcMain.handle("server:token", () => getServerToken());
  ipcMain.handle("server:set-token", (_event, token: unknown) => {
    writeSettings({
      serverToken: typeof token === "string" ? token.trim() : "",
    });
    broadcastServerChanged();
    return getServerToken();
  });

  // IPC: reveal the diagnostic log folder so users can share freestyle.log.
  ipcMain.handle("logs:open-folder", async () => {
    if (!logsDir) return false;
    try {
      const result = await shell.openPath(logsDir);
      if (result) {
        log.error(`Failed to open logs folder: ${result}`);
        return false;
      }
      return true;
    } catch (err) {
      log.error(`Failed to open logs folder: ${String(err)}`);
      return false;
    }
  });

  ipcMain.handle("open:external", async (_event, url: unknown) => {
    if (typeof url !== "string") return false;
    try {
      const parsed = new URL(url);
      // mailto: is allowed for support links; everything else must be
      // http(s).
      if (
        parsed.protocol !== "https:" &&
        parsed.protocol !== "http:" &&
        parsed.protocol !== "mailto:"
      ) {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle("cloud:prompt-sign-in", async () => {
    const { response } = await dialog.showMessageBox({
      type: "info",
      message: "Sign in to Freestyle Transcribe",
      detail:
        "Freestyle Transcribe needs you to sign in before it can transcribe or clean up text. Open Models settings to sign in or switch providers.",
      buttons: ["Open Models", "Not Now"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return false;
    showSettingsWindow("/settings/models");
    return true;
  });

  // Shown when Freestyle Cloud reports its weekly usage limit is exhausted.
  // This build sells nothing, so the way out is a different voice model.
  ipcMain.handle("cloud:prompt-usage-limit", async () => {
    const { response } = await dialog.showMessageBox({
      type: "info",
      message: "Usage limit reached",
      detail:
        "You've used your Freestyle Cloud dictation for this week. Switch to a local or bring-your-own-key model in Settings > Models to keep dictating.",
      buttons: ["Open Models", "Not Now"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return false;
    showSettingsWindow("/settings/models");
    return true;
  });

  ipcMain.handle(
    "dialog:show-error",
    async (_event, title: string, detail: string) => {
      await dialog.showMessageBox({
        type: "error",
        title,
        message: title,
        detail,
        buttons: ["OK"],
      });
    },
  );

  // IPC: permission checks
  ipcMain.handle("permissions:check-mic", async () => {
    if (process.platform === "linux") {
      // Linux has no OS-level mic permission API; the renderer resolves the
      // real state with a getUserMedia probe (see lib/permissions.ts).
      return "unknown";
    }
    // macOS and Windows both report the real privacy-settings state here.
    return systemPreferences.getMediaAccessStatus("microphone");
  });

  ipcMain.handle("permissions:request-mic", async () => {
    if (process.platform === "darwin") {
      const granted = await systemPreferences.askForMediaAccess("microphone");
      return granted ? "granted" : "denied";
    }
    if (process.platform === "win32") {
      // Windows has no programmatic prompt; report the privacy-settings
      // state so the UI can send the user to Settings when it's denied.
      return systemPreferences.getMediaAccessStatus("microphone");
    }
    return "unknown"; // Linux: renderer probes getUserMedia instead
  });

  ipcMain.handle("permissions:check-accessibility", async () => {
    return hasCurrentAccessibilityPermission();
  });

  ipcMain.on("permissions:open-accessibility", () => {
    openAccessibilitySettings();
  });

  ipcMain.on("permissions:open-mic-settings", () => {
    openMicrophoneSettings();
  });

  if (process.env.FREESTYLE_E2E === "1") {
    ipcMain.on("e2e:trigger-hotkey-down", handleNativeHotkeyDown);
    ipcMain.on("e2e:trigger-hotkey-up", handleNativeHotkeyUp);
  }

  // IPC: Linux system setup (input-group access for the hotkey listener and
  // the xdotool/wtype paste fallback). Returns null on other platforms.
  ipcMain.handle("permissions:check-linux-setup", async () => {
    if (process.platform !== "linux") return null;
    return checkLinuxSetup();
  });

  ipcMain.handle("onboarding:complete", () => {
    return readSettings().onboardingComplete === true;
  });

  ipcMain.on("onboarding:set-complete", () => {
    writeSettings({ onboardingComplete: true });
  });

  // IPC: hotkey recording — global native listener + renderer DOM on macOS
  ipcMain.on("hotkey-record:start", () => {
    // Pause the active hotkey listener so it doesn't fire during recording
    if (keyListener) {
      keyListener.stop();
      keyListener = null;
    }
    globalShortcut.unregisterAll();

    stopHotkeyRecorderProcess();
    const target =
      settingsWindow?.webContents ?? mainWindow?.webContents ?? null;
    if (!target) return;

    hotkeyRecorder = new HotkeyRecorder({
      onModifiers: () => {},
      onCaptured: () => {},
      onCancel: () => {
        stopHotkeyRecorderProcess();
        scheduleHotkeyRegistration(currentHotkeyAccel ?? undefined);
      },
      onError: (message) => {
        hotkeyRecorderLog.warn(message);
      },
    });
    hotkeyRecorder.start(target);
  });

  ipcMain.on("hotkey-record:pause-recorder", () => {
    stopHotkeyRecorderProcess();
  });

  ipcMain.on("hotkey-record:stop", (_event, hotkey?: string) => {
    stopHotkeyRecorderProcess();
    scheduleHotkeyRegistration(
      typeof hotkey === "string" && hotkey.length > 0
        ? hotkey
        : (currentHotkeyAccel ?? undefined),
    );
  });

  // Set database path for the server before any API calls
  process.env.FREESTYLE_DB_PATH = join(app.getPath("userData"), "freestyle.db");

  process.env.FREESTYLE_ENV = is.dev ? "development" : "production";
  // Expose the app version to the in-process server so PostHog events
  // (including autocaptured exceptions) carry the release they came from.
  process.env.FREESTYLE_APP_VERSION = app.getVersion();
  if (!is.dev) {
    process.env.FREESTYLE_MLX_ASR_RELEASE_TAG ||= app.getVersion();
  }

  // Run non-critical server startup tasks now that the DB path is set. This is
  // deferred off the boot critical path: reconcileUnsupportedMlxVoiceDefault can
  // synchronously probe Python/MLX (execFileSync) on Apple Silicon without a
  // managed runtime, which would otherwise block window creation. It is
  // idempotent and also runs lazily via getDefaultModels() on first use, so
  // deferring it by a tick is safe. Local ASR servers (whisper/mlx) are no
  // longer pre-warmed at boot — they warm on recording start via the
  // /api/transcribe/pre-warm endpoint, and start lazily at submission as a
  // fallback.
  setImmediate(() => {
    reconcileUnsupportedMlxVoiceDefault();
  });

  // Start the Hono HTTP server with WebSocket support (or reuse an existing one)
  const startServer = (port: number): void => {
    startFreestyleServer({ port, host: "127.0.0.1" })
      .then(({ server, port: boundPort }) => {
        httpServer = server;
        serverPort = boundPort;
        log.info(`Server running on http://localhost:${boundPort}`);
      })
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" && port === DEFAULT_PORT) {
          log.warn(`Port ${DEFAULT_PORT} in use, falling back to random port`);
          startServer(0);
        } else {
          log.error(`Server failed to start: ${err}`);
        }
      });
  };

  // Check if a Freestyle server is already running on the default port. The
  // 1.5s bound matters: a normal cold start fast-fails with ECONNREFUSED, but
  // without a timeout a half-open socket on the port could hang window/tray
  // creation indefinitely.
  const existingServer = await probeServerHealth(
    `http://127.0.0.1:${DEFAULT_PORT}`,
    1500,
  );

  if (existingServer) {
    serverPort = DEFAULT_PORT;
    log.info(
      `Reusing existing Freestyle server on http://localhost:${DEFAULT_PORT}`,
    );
  } else {
    startServer(DEFAULT_PORT);
  }

  if (!is.dev) {
    void activateManagedMlxRuntimeForAppVersion(app.getVersion()).catch(
      (err) => {
        log.warn(
          `Failed to activate MLX runtime for app ${app.getVersion()}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      },
    );
  }

  createTray();

  createAppWindow();

  // Onboarding already has dedicated permission cards. Existing users instead
  // get one actionable warning once a user-facing window can be shown.
  void isOnboardingActive().then((onboardingActive) => {
    const warning = startupPermissionWarning(
      process.platform,
      onboardingActive,
      hasCurrentAccessibilityPermission(),
      getCurrentMicrophonePermission(),
    );
    if (warning) {
      void showRequiredPermissionDialog(warning);
    }
  });

  // Clamp the pill to valid display bounds when monitors change.
  const repositionPillForDisplayChange = (): void => {
    if (!mainWindow) return;
    const before = readSettings().pillPosition as string;
    const { x, y } = getAppWindowPosition();
    setProgrammaticPosition(mainWindow, x, y);
    const after = (readSettings().pillPosition as string) ?? "bottom-center";
    if (before !== after) {
      mainWindow.webContents.send("settings:pill-position-changed", after);
      settingsWindow?.webContents.send("settings:pill-position-changed", after);
    }
  };
  screen.on("display-removed", repositionPillForDisplayChange);
  screen.on("display-metrics-changed", repositionPillForDisplayChange);

  // Pill self-heal triggers (see schedulePillRebuild).
  powerMonitor.on("resume", () => schedulePillRebuild("resumed from sleep"));
  powerMonitor.on("unlock-screen", () =>
    schedulePillRebuild("screen unlocked"),
  );
  screen.on("display-added", () => schedulePillRebuild("display added"));
  screen.on("display-removed", () => schedulePillRebuild("display removed"));
  screen.on("display-metrics-changed", (_event, _display, changedMetrics) => {
    // Work-area changes (taskbar autohide, docking) don't touch composition.
    if (
      changedMetrics.some((m) =>
        ["bounds", "scaleFactor", "rotation"].includes(m),
      )
    ) {
      schedulePillRebuild(`display ${changedMetrics.join("+")} changed`);
    }
  });
  app.on("child-process-gone", (_event, details) => {
    if (details.type !== "GPU") return;
    log.warn(`GPU process gone: ${details.reason} (${details.exitCode})`);
    schedulePillRebuild(`GPU process ${details.reason}`);
  });

  if (readSettings().showDashboardOnLaunch !== false) {
    showSettingsWindow();
  }

  // -- Auto-update helpers --
  const UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  let updateCheckTimer: ReturnType<typeof setInterval> | null = null;

  // With autoDownload on, checkForUpdates() also starts the asset download and
  // exposes it as result.downloadPromise. Swallow that rejection so a transient
  // download failure (e.g. an expired 403 from the release CDN) is handled by
  // the "error" event rather than leaking as an unhandled rejection / false
  // crash report. We avoid checkForUpdatesAndNotify(): it drops the same
  // rejection internally in a way callers can't intercept, and our own
  // "update-downloaded" handler already shows the completion notification.
  function runUpdateCheck(): void {
    autoUpdater
      .checkForUpdates()
      .then((result) => {
        void result?.downloadPromise?.catch(() => {});
      })
      .catch((err) => {
        log.warn(
          `Update check failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  function startUpdateCheckInterval(): void {
    if (updateCheckTimer) return;
    updateCheckTimer = setInterval(runUpdateCheck, UPDATE_CHECK_INTERVAL_MS);
  }

  // -- Auto-updater with IPC notifications --
  // Track versions we already notified about so periodic checks don't spam.
  // Separate flags for "available" vs "downloaded" because both events fire
  // for the same version and each deserves one notification.
  let notifiedAvailableVersion: string | null = null;
  let notifiedDownloadedVersion: string | null = null;

  if (!is.dev) {
    const autoUpdateEnabled = readSettings().autoUpdate !== false;
    autoUpdater.autoDownload = autoUpdateEnabled;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = createAppLogger("updater");

    autoUpdater.on("update-available", (info) => {
      settingsWindow?.webContents.send("updater:available", {
        version: info.version,
      });
      if (autoUpdater.autoDownload) {
        updateDownloadState = "downloading";
        settingsWindow?.webContents.send("updater:downloading");
      }
      // Only show a native notification once per discovered version
      if (
        Notification.isSupported() &&
        notifiedAvailableVersion !== info.version
      ) {
        notifiedAvailableVersion = info.version;
        const note = new Notification({
          title: "Freestyle Update Available",
          body: autoUpdater.autoDownload
            ? `Version ${info.version} is downloading…`
            : `Version ${info.version} is available. Open settings to download.`,
        });
        note.on("click", () => showSettingsWindow("/settings"));
        note.show();
      }
    });

    autoUpdater.on("update-downloaded", (info) => {
      updateDownloadState = "downloaded";
      settingsWindow?.webContents.send("updater:downloaded", {
        version: info.version,
      });
      // Only show a native notification once per version
      if (
        Notification.isSupported() &&
        notifiedDownloadedVersion !== info.version
      ) {
        notifiedDownloadedVersion = info.version;
        const note = new Notification({
          title: "Update Ready to Install",
          body: `Version ${info.version} has been downloaded. Restart to update.`,
        });
        note.on("click", () => showSettingsWindow("/settings"));
        note.show();
      }
      // No need to keep polling once the update is downloaded
      if (updateCheckTimer) {
        clearInterval(updateCheckTimer);
        updateCheckTimer = null;
      }
      rebuildMenus();
      void prefetchManagedMlxRuntimeForAppRelease(info.version).catch((err) => {
        log.warn(
          `Failed to stage MLX runtime for ${info.version}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    });

    autoUpdater.on("error", (err) => {
      if (updateDownloadState === "downloading") {
        updateDownloadState = "idle";
      }
      const msg = err?.message ?? "Update failed";
      if (READ_ONLY_UPDATE_RE.test(msg) && isRunningFromReadOnlyLocation()) {
        showMoveToApplicationsDialog();
        settingsWindow?.webContents.send("updater:error", {
          message:
            "Freestyle is running from a read-only location. Move it to Applications and relaunch.",
        });
      } else {
        settingsWindow?.webContents.send("updater:error", { message: msg });
      }
    });

    if (isRunningFromReadOnlyLocation()) {
      if (Notification.isSupported()) {
        const note = new Notification({
          title: "Move Freestyle to Applications",
          body: "Freestyle can\u2019t update from this location. Move it to your Applications folder and relaunch.",
        });
        note.on("click", () => showSettingsWindow("/settings"));
        note.show();
      }
    } else {
      runUpdateCheck();
      startUpdateCheckInterval();
    }
  }

  ipcMain.on("updater:download", () => {
    triggerDownloadUpdate();
  });

  ipcMain.on("updater:install", () => {
    restartAndUpdate();
  });

  ipcMain.handle("updater:check", async () => {
    if (is.dev) return null;
    try {
      const result = await autoUpdater.checkForUpdates();
      // Swallow the auto-download rejection (see runUpdateCheck).
      void result?.downloadPromise?.catch(() => {});
      const latest = result?.updateInfo?.version;
      if (!latest) return null;
      // Only report an update when the remote version is actually newer
      if (latest === app.getVersion()) return null;
      return { version: latest, downloadState: updateDownloadState };
    } catch {
      return null;
    }
  });

  // -- Auto-update setting IPC --
  ipcMain.handle("settings:auto-update", () => {
    return readSettings().autoUpdate !== false;
  });

  ipcMain.on("settings:set-auto-update", (_event, enabled: boolean) => {
    writeSettings({ autoUpdate: enabled });
    if (!is.dev) {
      autoUpdater.autoDownload = enabled;
    }
  });

  // -- Launch at startup setting IPC --
  ipcMain.handle("settings:launch-at-startup", () => {
    if (process.platform === "linux") return linuxAutostart.isEnabled();
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.on("settings:set-launch-at-startup", (_event, enabled: boolean) => {
    if (process.platform === "linux") {
      linuxAutostart.setEnabled(enabled);
      return;
    }
    app.setLoginItemSettings({ openAtLogin: enabled });
  });

  // -- Show dashboard on launch setting IPC --
  ipcMain.handle("settings:show-dashboard-on-launch", () => {
    return readSettings().showDashboardOnLaunch !== false;
  });

  ipcMain.on(
    "settings:set-show-dashboard-on-launch",
    (_event, enabled: boolean) => {
      writeSettings({ showDashboardOnLaunch: enabled });
    },
  );

  // -- Context-aware dictation: get frontmost app + browser context --
  ipcMain.handle("system:frontmost-app", async () => {
    try {
      if (process.platform === "darwin") {
        return await getMacFrontmostApp();
      }
      if (process.platform === "win32") {
        return await getWindowsFrontmostApp();
      }
      if (process.platform === "linux") {
        return await getLinuxFrontmostApp();
      }
    } catch {
      // graceful fallback
    }
    return null;
  });

  ipcMain.handle("system:open-app-candidates", async () => {
    try {
      return await getOpenAppCandidates();
    } catch {
      return [];
    }
  });

  // -- Pill position setting --
  ipcMain.handle("settings:pill-position", () => {
    const pos = (readSettings().pillPosition as string) ?? "bottom-center";
    // For a custom position, derive the correct top/bottom alignment token
    // from the actual window position relative to its display.
    if (pos === "custom") return getPillAlignmentForCustom();
    return pos;
  });

  ipcMain.on("settings:set-pill-position", (_event, position: string) => {
    if (position === "custom") {
      writeSettings({ pillPosition: position });
    } else {
      writeSettings({ pillPosition: position, pillCustomPosition: undefined });
    }
    // Reposition the window and notify the renderer for CSS alignment.
    if (mainWindow) {
      const { x, y } = getAppWindowPosition();
      setProgrammaticPosition(mainWindow, x, y);
    }
    // For custom, resolve the live alignment; for presets, send as-is.
    const broadcast =
      position === "custom" ? getPillAlignmentForCustom() : position;
    mainWindow?.webContents.send("settings:pill-position-changed", broadcast);
    settingsWindow?.webContents.send(
      "settings:pill-position-changed",
      broadcast,
    );
  });

  // Register the hold-to-record hotkey immediately with the default accelerator
  // so a press right after launch is never dropped. Pass DEFAULT_HOTKEY
  // explicitly so this doesn't fire a settings request at the not-yet-ready
  // server. Once the server answers, re-register with the configured
  // accelerator + activation mode (only if they differ, to avoid a needless
  // native-listener rebuild).
  scheduleHotkeyRegistration(DEFAULT_HOTKEY);
  void waitForServerReady().then(async () => {
    // One request for both keys, instead of a read per key. Skip if the server
    // never answered — the default registered above stands.
    const settings = await getServerSettings();
    if (!settings) return;
    hotkeyActivationMode = hotkeyModeFromSettings(settings);
    const configured = hotkeyFromSettings(settings);
    const accel = configured
      ? normalizeAccelerator(configured)
      : DEFAULT_HOTKEY;
    if (accel !== currentHotkeyAccel) scheduleHotkeyRegistration(configured);
  });

  // Start microphone activity monitoring
  micListener = new MicListener({
    excludePid: process.pid,
    onStateChange: (state) => {
      mainWindow?.webContents.send("mic:activity-changed", state);
      settingsWindow?.webContents.send("mic:activity-changed", state);
    },
  });
  micListener.start();

  // The focus probe's first answer is slow; get it out of the way now.
  if (process.platform === "win32") warmUpFocusProbe();

  // Listen for hotkey changes from the settings UI
  ipcMain.on("hotkey:update", (_event, newHotkey: string) => {
    scheduleHotkeyRegistration(newHotkey);
  });

  ipcMain.on("hotkey:reload", () => {
    void getServerSettings().then((settings) => {
      // Server unreachable — keep last-known-good mode/hotkey rather than
      // silently reverting to defaults on a transient blip.
      if (!settings) return;
      hotkeyActivationMode = hotkeyModeFromSettings(settings);
      scheduleHotkeyRegistration(
        hotkeyFromSettings(settings) ?? currentHotkeyAccel ?? undefined,
      );
    });
  });

  ipcMain.on("hotkey:set-mode", (_event, mode: string) => {
    hotkeyActivationMode = mode === "toggle" ? "toggle" : "hold";
    hotkeyPressed = false;
    clearHotkeyStuckWatchdog();
    scheduleHotkeyRegistration(currentHotkeyAccel ?? undefined);
  });
});

const DEFAULT_HOTKEY = getDefaultHotkey();
const HOTKEY_MODIFIER_PARTS = new Set([
  "alt",
  "option",
  "control",
  "ctrl",
  "command",
  "cmd",
  "commandorcontrol",
  "cmdorctrl",
  "shift",
  "super",
  "meta",
  "win",
  "fn",
  "globe",
  "rightalt",
  "rightoption",
  "rightcontrol",
  "rightctrl",
  "rightshift",
  "rightcommand",
  "rightcmd",
  "rightsuper",
  "rightwin",
  "rightmeta",
]);
const HOTKEY_MACRO_MOUSE_PARTS = new Set(["mousebutton4", "mousebutton5"]);

function isValidAccelerator(accel: string): boolean {
  if (!accel || typeof accel !== "string") return false;
  if (!/^[\x20-\x7E]+$/.test(accel)) return false;
  if (accel.endsWith("+")) return false;
  const parts = accel.split("+");
  if (parts.some((p) => !p.trim())) return false;
  const lowered = parts.map((p) => p.trim().toLowerCase());
  // Fn/Globe is only observable by the macOS native listener; on other
  // platforms a hotkey containing it would silently never fire.
  if (
    process.platform !== "darwin" &&
    lowered.some((p) => p === "fn" || p === "globe")
  ) {
    return false;
  }
  return lowered.some(
    (part) =>
      HOTKEY_MODIFIER_PARTS.has(part) || HOTKEY_MACRO_MOUSE_PARTS.has(part),
  );
}

/** The configured hotkey accelerator from a settings map, if valid. */
function hotkeyFromSettings(
  settings: Record<string, string>,
): string | undefined {
  const value = settings[SETTINGS_KEYS.hotkey];
  return value && isValidAccelerator(value) ? value : undefined;
}

/** The hotkey activation mode from a settings map (defaults to "hold"). */
function hotkeyModeFromSettings(
  settings: Record<string, string>,
): "hold" | "toggle" {
  return settings[SETTINGS_KEYS.hotkeyMode] === "toggle" ? "toggle" : "hold";
}

function sendHotkeyDown(): void {
  const missingPermission = getMissingDictationPermission();
  if (missingPermission) {
    hotkeyPressed = false;
    clearHotkeyStuckWatchdog();
    void showRequiredPermissionDialog(missingPermission);
    return;
  }
  showPill();
  relayServerEvent({ type: FreestyleEventType.RecordingStarted });
  if (pillReadyPromise) {
    // The pill window is still loading — defer IPC until it can receive it.
    void pillReadyPromise.then(() => {
      mainWindow?.webContents.send("hotkey:down");
      settingsWindow?.webContents.send("hotkey:down");
    });
    return;
  }
  mainWindow?.webContents.send("hotkey:down");
  settingsWindow?.webContents.send("hotkey:down");
}

function sendHotkeyUp(): void {
  if (pillReadyPromise) {
    // Preserve IPC ordering: hotkey:up must arrive after hotkey:down.
    void pillReadyPromise.then(() => {
      mainWindow?.webContents.send("hotkey:up");
      settingsWindow?.webContents.send("hotkey:up");
    });
    return;
  }
  mainWindow?.webContents.send("hotkey:up");
  settingsWindow?.webContents.send("hotkey:up");
}

const HOTKEY_STUCK_TIMEOUT_MS = 5 * 60 * 1000;
let hotkeyStuckTimer: NodeJS.Timeout | null = null;

function clearHotkeyStuckWatchdog(): void {
  if (hotkeyStuckTimer) {
    clearTimeout(hotkeyStuckTimer);
    hotkeyStuckTimer = null;
  }
}

function armHotkeyStuckWatchdog(): void {
  clearHotkeyStuckWatchdog();
  hotkeyStuckTimer = setTimeout(() => {
    hotkeyStuckTimer = null;
    if (!hotkeyPressed) return;
    hotkeyLog.warn(
      "Hold-mode hotkey saw no key-up for 5 minutes; forcing release.",
    );
    hotkeyPressed = false;
    sendHotkeyUp();
  }, HOTKEY_STUCK_TIMEOUT_MS);
}

function handleNativeHotkeyDown(): void {
  if (hotkeyActivationMode === "toggle") {
    if (!hotkeyPressed) {
      hotkeyPressed = true;
      sendHotkeyDown();
    } else {
      hotkeyPressed = false;
      sendHotkeyUp();
    }
    return;
  }

  if (!hotkeyPressed) {
    hotkeyPressed = true;
    armHotkeyStuckWatchdog();
    sendHotkeyDown();
  }
}

function handleNativeHotkeyUp(): void {
  if (hotkeyActivationMode === "toggle") return;

  if (hotkeyPressed) {
    hotkeyPressed = false;
    clearHotkeyStuckWatchdog();
    sendHotkeyUp();
  }
}

// Notify once per session when hold-to-talk degrades to toggle mode, so the
// user isn't left wondering why holding the hotkey stopped working.
let hotkeyDegradedNotified = false;
function notifyHotkeyDegraded(accel: string, nativeError: string): void {
  if (hotkeyDegradedNotified || hotkeyActivationMode !== "hold") return;
  hotkeyDegradedNotified = true;
  let fix = "";
  if (
    process.platform === "linux" &&
    nativeError.includes("No accessible input devices")
  ) {
    fix =
      " To enable hold-to-talk, run: sudo usermod -aG input $USER — then log out and back in.";
  }
  const body = `Hold-to-talk isn't available, so "${accel}" now toggles recording on and off.${fix}`;
  hotkeyLog.warn(body);
  if (Notification.isSupported()) {
    new Notification({ title: "Freestyle is in toggle mode", body }).show();
  }
}

/** The dictation had nowhere to go (desktop, taskbar), so it was copied. */
function notifyCopiedInsteadOfPasted(): void {
  if (!Notification.isSupported()) return;
  new Notification({
    title: "Nothing to paste into",
    body: "Your text is on the clipboard. Click where it should go and press Ctrl+V.",
  }).show();
}

// Rate-limited so a broken paste backend doesn't fire a notification per
// dictation.
const PASTE_FAILED_NOTIFY_INTERVAL_MS = 30_000;
let lastPasteFailedNotifyAt = 0;
function notifyPasteFailed(): void {
  const now = Date.now();
  if (now - lastPasteFailedNotifyAt < PASTE_FAILED_NOTIFY_INTERVAL_MS) return;
  lastPasteFailedNotifyAt = now;
  const shortcut = process.platform === "darwin" ? "Cmd+V" : "Ctrl+V";
  let hint = "";
  if (process.platform === "linux") {
    if (isWaylandSession()) {
      const desktop = (process.env.XDG_CURRENT_DESKTOP ?? "").toLowerCase();
      hint = desktop.includes("gnome")
        ? " If a permission dialog appears on the next paste, allow Freestyle to control input."
        : " If a permission dialog appears on the next paste, allow it — or install wtype (e.g. sudo apt install wtype).";
    } else {
      hint =
        " Installing xdotool may fix this (e.g. sudo apt install xdotool).";
    }
  }
  if (Notification.isSupported()) {
    new Notification({
      title: "Freestyle couldn't paste",
      body: `Your transcript is on the clipboard — press ${shortcut} to paste it.${hint}`,
    }).show();
  }
}

/** Electron globalShortcut rejects some combos (e.g. Alt+Super on Linux). */
const LINUX_GLOBAL_SHORTCUT_FALLBACK = "F9";

function registerGlobalShortcutToggle(accel: string): string | null {
  const onToggle = (): void => {
    if (!hotkeyPressed) {
      hotkeyPressed = true;
      sendHotkeyDown();
    } else {
      hotkeyPressed = false;
      sendHotkeyUp();
    }
  };

  const candidates =
    process.platform === "linux" && /super/i.test(accel)
      ? [accel, LINUX_GLOBAL_SHORTCUT_FALLBACK]
      : [accel];

  for (const candidate of candidates) {
    try {
      if (globalShortcut.register(candidate, onToggle)) {
        if (candidate !== accel) {
          hotkeyLog.warn(
            `globalShortcut does not support "${accel}"; using "${candidate}" instead.`,
          );
        }
        return candidate;
      }
    } catch (err) {
      hotkeyLog.warn(
        `globalShortcut.register failed for "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

function scheduleHotkeyRegistration(hotkey?: string): void {
  void registerHotkey(hotkey).catch((err) => {
    hotkeyLog.error(
      `Hotkey registration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

async function registerHotkey(hotkey?: string): Promise<void> {
  try {
    // Tear down previous listener
    if (keyListener) {
      keyListener.stop();
      keyListener = null;
    }
    hotkeyPressed = false;
    clearHotkeyStuckWatchdog();
    globalShortcut.unregisterAll();

    if (!hotkey) {
      // Unreachable server yields no map; registration falls back to the
      // default accelerator below.
      hotkey = hotkeyFromSettings((await getServerSettings()) ?? {});
    }

    const normalized =
      hotkey && isValidAccelerator(hotkey)
        ? normalizeAccelerator(hotkey)
        : null;
    const accel = normalized ?? DEFAULT_HOTKEY;
    currentHotkeyAccel = accel;

    // Try native key listener binary first (all platforms)
    let nativeError = "";
    const listener = new NativeKeyListener({
      hotkey: accel,
      onKeyDown: handleNativeHotkeyDown,
      onKeyUp: handleNativeHotkeyUp,
      onError: (error) => {
        nativeError = error;
        hotkeyLog.error(`Native key listener error: ${error}`);
      },
      onReady: () => {
        hotkeyLog.debug(`Native key listener ready for "${accel}"`);
      },
      onPermanentFailure: () => {
        if (keyListener !== listener) return;
        hotkeyLog.error(
          "Native key listener permanently failed; falling back to Electron globalShortcut (toggle mode).",
        );
        listener.stop();
        keyListener = null;
        if (hotkeyPressed) {
          hotkeyPressed = false;
          clearHotkeyStuckWatchdog();
          sendHotkeyUp();
        }
        const registeredAccel = registerGlobalShortcutToggle(accel);
        if (registeredAccel) {
          notifyHotkeyDegraded(accel, nativeError);
        } else {
          const errorPayload = {
            message: `The hotkey listener stopped working and "${accel}" could not be re-registered. Restart Freestyle or pick a different combination in Settings.`,
          };
          mainWindow?.webContents.send("hotkey:error", errorPayload);
          settingsWindow?.webContents.send("hotkey:error", errorPayload);
        }
      },
    });
    keyListener = listener;

    const started = await listener.start();

    // Another registerHotkey call may have replaced keyListener while we
    // were awaiting — if so, abandon this attempt.
    if (keyListener !== listener) {
      listener.stop();
      return;
    }

    if (started) {
      accessibilityConfirmed = true;
      hotkeyDegradedNotified = false;
    } else {
      hotkeyLog.warn(
        "Native key listener unavailable, falling back to Electron globalShortcut (toggle mode).",
      );
      listener.stop();
      keyListener = null;

      // Fallback: globalShortcut has no key-up — always use toggle semantics
      const registeredAccel = registerGlobalShortcutToggle(accel);
      if (registeredAccel) {
        // Do NOT latch accessibilityConfirmed here. Registering a global
        // shortcut requires no Accessibility permission on macOS, so a
        // successful registration proves nothing about whether the app can
        // post CGEvents / send Apple Events. Latching it here would make
        // permissions:check-accessibility report a false positive, hide the
        // "grant Accessibility" prompt during onboarding, and leave paste
        // silently broken in the notarized prod build. Only the native key
        // listener starting (above) is real proof of Accessibility.
        notifyHotkeyDegraded(accel, nativeError);
      } else {
        let message = `Could not register hotkey "${accel}". Try a different key combination in Settings.`;
        if (
          process.platform === "linux" &&
          nativeError.includes("No accessible input devices")
        ) {
          message = `Hotkey "${accel}" requires access to input devices. Run: sudo usermod -aG input $USER — then log out and back in.`;
        }
        const errorPayload = { message };
        mainWindow?.webContents.send("hotkey:error", errorPayload);
        settingsWindow?.webContents.send("hotkey:error", errorPayload);
      }
    }
  } catch (err) {
    hotkeyLog.error(
      `registerHotkey failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Clean up key listener and mic listener on quit
app.on("will-quit", () => {
  audioPlaybackController.restoreSync();
  stopLinuxPasteHelper();
  stopFocusProbe();
  if (keyListener) {
    keyListener.stop();
    keyListener = null;
  }
  if (micListener) {
    micListener.stop();
    micListener = null;
  }
  globalShortcut.unregisterAll();
});

// Keep app running in background when windows are closed (tray stays active)
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    // On non-macOS, keep the app alive for the tray
    // Only quit explicitly via tray menu
  }
});

// Re-open the dashboard when the app is activated (e.g. clicking the dock
// icon or relaunching) and no dashboard window is currently open.
app.on("activate", () => {
  showSettingsWindow();
});

// Gracefully shut down the HTTP server and flush Sentry before quitting
let isUpdaterQuitting = false;
let isQuitting = false;

let updateDownloadState: "idle" | "downloading" | "downloaded" = "idle";

function cleanupBeforeQuit(): void {
  // No app-host plugin registry to dispose anymore — every hook (including
  // `dispose`) runs server-side, and the server has its own shutdown path.
  void disposeServerPlugins().catch(() => {});
  audioPlaybackController.restoreSync();
  stopLinuxPasteHelper();
  stopWhisperServer().catch(() => {});
  stopMlxServer().catch(() => {});
  if (keyListener) {
    keyListener.stop();
    keyListener = null;
  }
  if (micListener) {
    micListener.stop();
    micListener = null;
  }
  stopHotkeyRecorderProcess();
  globalShortcut.unregisterAll();
  if (httpServer) {
    httpServer.close();
    httpServer = null;
  }
}

app.on("before-quit", (event) => {
  if (isUpdaterQuitting) {
    try {
      cleanupBeforeQuit();
    } catch (err) {
      log.warn(
        `cleanup before updater quit failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return;
  }
  if (isQuitting) return;
  isQuitting = true;
  event.preventDefault();
  // We preventDefault above, so `app.exit(0)` is the only thing that ends the
  // process. Keep it in a `finally` — if any cleanup step throws (a native
  // listener already torn down, a dead child process), the app would otherwise
  // stay alive forever with no windows, which is what a hung quit looks like.
  try {
    cleanupBeforeQuit();
  } catch (err) {
    log.warn(
      `cleanup before quit failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  } finally {
    app.exit(0);
  }
});
