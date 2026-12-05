import { getDb } from "./db.js";

/** Drop the retired provider and restore an existing usable default, if any. */
export function removeFreestyleCloudModels(): void {
  const db = getDb();
  const provider = "freestyle-cloud";
  const defaults = db
    .prepare(
      "SELECT type FROM model_configs WHERE provider = ? AND is_default = 1",
    )
    .all(provider) as { type: "voice" | "llm" }[];

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM model_configs WHERE provider = ?").run(provider);
    const restoreDefault = db.prepare(`
      UPDATE model_configs SET is_default = 1 WHERE id = (
        SELECT id FROM model_configs
        WHERE type = ?
          AND (
            provider IN ('local-whisper', 'local-mlx', 'local-llm')
            OR EXISTS (SELECT 1 FROM api_keys WHERE api_keys.provider = model_configs.provider)
          )
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      )
      AND NOT EXISTS (SELECT 1 FROM model_configs WHERE type = ? AND is_default = 1)
    `);
    for (const { type } of defaults) restoreDefault.run(type, type);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
