import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUNDLED_CLEANUP_PROMPT_CONFIG,
  ensureCleanupPromptConfigFresh,
  getCleanupPromptConfig,
  refreshCleanupPromptConfig,
} from "../src/lib/editor/prompt-config.js";

/**
 * Upstream fetched these prompts from Freestyle Cloud at runtime. This fork
 * ships them instead, so the contract under test is the inverse of upstream's:
 * the bundled config is always what gets used, and nothing reaches the network.
 */
describe("cleanup prompt config", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves the bundled config", () => {
    expect(getCleanupPromptConfig()).toBe(BUNDLED_CLEANUP_PROMPT_CONFIG);
  });

  it("keeps serving the bundled config after a refresh", async () => {
    await refreshCleanupPromptConfig();
    await ensureCleanupPromptConfigFresh();

    expect(getCleanupPromptConfig()).toBe(BUNDLED_CLEANUP_PROMPT_CONFIG);
  });

  it("never fetches anything", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("no network calls expected"));

    await refreshCleanupPromptConfig();
    await ensureCleanupPromptConfigFresh();
    getCleanupPromptConfig();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps every intensity preset inside a per-request token budget", () => {
    // Groq's free tier caps tokens-per-minute per model (8k for the
    // gpt-oss-20b class). The cloud-served `medium` preset was ~39.5k chars
    // (~9.9k tokens) on its own, which failed every cleanup call before the
    // transcript was even appended. Budget the preset bodies well under that
    // so a prompt edit can't silently break cleanup again: ~4 chars/token, so
    // 20k chars is ~5k tokens, leaving room for tone/language blocks and the
    // transcript itself.
    const MAX_PRESET_CHARS = 20_000;

    for (const [level, body] of Object.entries(
      BUNDLED_CLEANUP_PROMPT_CONFIG.presets,
    )) {
      expect(
        body.length,
        `${level} preset is ${body.length} chars, over the ${MAX_PRESET_CHARS} budget`,
      ).toBeLessThanOrEqual(MAX_PRESET_CHARS);
    }
  });
});
