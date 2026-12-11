import fs from "node:fs/promises";
import postgres from "postgres";
import { expect, it } from "vitest";

const databaseUrl = process.env.STORAGE_SETTINGS_TEST_DATABASE_URL;

it.skipIf(!databaseUrl)("adds the transfer item limit to existing preferences and rolls it back independently", async () => {
  if (!databaseUrl) throw new Error("STORAGE_SETTINGS_TEST_DATABASE_URL is required");
  const sql = postgres(databaseUrl, { max: 1 });
  const up = await fs.readFile(new URL("../migrations/0132_transfer_item_limit.up.sql", import.meta.url), "utf8");
  const down = await fs.readFile(new URL("../migrations/0132_transfer_item_limit.down.sql", import.meta.url), "utf8");
  try {
    await sql.begin(async transaction => {
      await transaction`CREATE TEMP TABLE owner_preferences (
        owner_id text PRIMARY KEY, upload_buffer_gib int NOT NULL, maximum_upload_file_gib int NOT NULL
      ) ON COMMIT DROP`;
      await transaction`INSERT INTO owner_preferences VALUES ('owner', 60, 50)`;
      await transaction.unsafe(up);
      expect((await transaction<{ data: Record<string, unknown> }[]>`SELECT to_jsonb(p) AS data FROM owner_preferences p`).map(row => row.data)).toEqual([
        { owner_id: "owner", upload_buffer_gib: 60, maximum_upload_file_gib: 50, maximum_transfer_items: 10_000 },
      ]);
      await expect(transaction.savepoint(async savepoint => {
        await savepoint`UPDATE owner_preferences SET maximum_transfer_items = 10_001`;
      })).rejects.toMatchObject({ code: "23514" });
      await transaction`UPDATE owner_preferences SET maximum_transfer_items = 5000`;
      await transaction.unsafe(down);
      expect((await transaction<{ data: Record<string, unknown> }[]>`SELECT to_jsonb(p) AS data FROM owner_preferences p`).map(row => row.data)).toEqual([
        { owner_id: "owner", upload_buffer_gib: 60, maximum_upload_file_gib: 50 },
      ]);
    });
  } finally {
    await sql.end();
  }
});
