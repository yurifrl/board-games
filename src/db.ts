/**
 * Postgres access. Enabled by DATABASE_URL; without it the catalog stays in
 * <DATA_DIR>/catalog.json (local dev). Migrations in ./migrations run once, on
 * first use, under an advisory lock so app, admin and sync can start together.
 */
import { SQL } from "bun";
import { readdir, readFile } from "node:fs/promises";

const MIGRATIONS = new URL("./migrations/", import.meta.url);

let ready: Promise<SQL> | null = null;

async function migrate(sql: SQL): Promise<SQL> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('board-games:migrations'))`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const applied = new Set((await tx`SELECT name FROM schema_migrations`).map((r: { name: string }) => r.name));
    for (const name of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
      if (applied.has(name)) continue;
      await tx.unsafe(await readFile(new URL(name, MIGRATIONS), "utf8"));
      await tx`INSERT INTO schema_migrations (name) VALUES (${name})`;
      console.log(`  migration applied: ${name}`);
    }
  });
  return sql;
}

/** The migrated connection pool, or null when DATABASE_URL is unset. */
export async function db(): Promise<SQL | null> {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  // Small pool: app, admin and sync all share one Postgres cluster with other apps.
  ready ??= migrate(new SQL({ url, max: 3, idleTimeout: 60 })).catch((e) => {
    ready = null; // retry on the next call
    throw e;
  });
  return ready;
}

export async function closeDb(): Promise<void> {
  const open = ready;
  ready = null;
  if (open) await (await open).close();
}
