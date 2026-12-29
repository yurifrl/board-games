/**
 * Single-volume state. The worker writes; the app reads. Layout:
 *
 *   games table (Postgres)  the catalog, when DATABASE_URL is set (src/db.ts);
 *   <root>/catalog.json     otherwise (local dev)
 *   <root>/users.json       roles config + permanent users
 *   <root>/tmp-users.jsonl  runtime temp users (app writes, worker ignores)
 *   <root>/slots.json       game slots synced from the calendar (worker writes)
 *   <root>/signups.jsonl    runtime slot signups (app writes, worker ignores)
 *   <root>/access-requests.jsonl  runtime phone access requests (app writes)
 *   <root>/assets/          asset cache (covers + rulebooks), see src/asset/
 *
 * All of it lives under one path so a single mounted volume persists everything.
 * users.json is additionally mirrored to `_backup/` in the
 * assets GCS bucket (sha256-gated) and restored from it when the volume is
 * fresh/empty — see src/backup.ts.
 */
import { readFile, open, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Game } from "./games.ts";
import type { Slot } from "./slots.ts";
import { db } from "./db.ts";

export type RoleCapabilities = {
  canSeePrices?: boolean;
  canBid?: boolean;
  admin?: boolean;
};

export type RoleConfig = {
  defaultRole: string;
  roles: Record<string, RoleCapabilities>;
};

export type StoredUser = {
  identifier: string;
  role: string;
  password: string;
};

export type UsersFile = RoleConfig & {
  users: StoredUser[];
};

const TTL_MS = 30_000;
/** Postgres is asked for the catalog version this often; a reload only follows a change. */
const DB_CHECK_MS = 2_000;

let catalogCache: { at: number; games: Game[]; version?: string } | null = null;
let usersCache: { at: number; data: UsersFile } | null = null;

export function storePaths(root: string) {
  return {
    catalog: `${root}/catalog.json`,
    users: `${root}/users.json`,
    tmpUsers: `${root}/tmp-users.jsonl`,
    slots: `${root}/slots.json`,
    signups: `${root}/signups.jsonl`,
    accessRequests: `${root}/access-requests.jsonl`,
    members: `${root}/members.jsonl`,
    root,
  };
}

/** Atomic write: temp file + rename, so readers never see a half-written file. */
export async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  // fsync before the rename: without it a killed node can leave the renamed
  // file full of NUL bytes.
  const file = await open(tmp, "w");
  try {
    await file.writeFile(JSON.stringify(data), "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
}

export async function writeCatalog(root: string, games: Game[]): Promise<void> {
  const sql = await db();
  if (sql) {
    await sql.begin(async (tx) => {
      // First, so its row lock makes concurrent writers queue.
      await tx`UPDATE catalog_version SET version = version + 1`;
      await tx`DELETE FROM games`;
      // ::text first, so the JSON string is parsed once rather than stored as a jsonb string.
      await tx`INSERT INTO games (position, id, data)
        SELECT n, value->>'id', value
        FROM jsonb_array_elements(${JSON.stringify(games)}::text::jsonb) WITH ORDINALITY AS t(value, n)`;
    });
  } else {
    await writeJsonAtomic(storePaths(root).catalog, games);
  }
  catalogCache = { at: Date.now(), games };
}

export async function writeUsers(root: string, data: UsersFile): Promise<void> {
  await writeJsonAtomic(storePaths(root).users, data);
  usersCache = { at: Date.now(), data };
}

export async function loadCatalog(root: string, opts: { force?: boolean } = {}): Promise<Game[]> {
  const cached = opts.force ? null : catalogCache;
  try {
    const sql = await db();
    if (cached && Date.now() - cached.at < (sql ? DB_CHECK_MS : TTL_MS)) return cached.games;
    let games: Game[];
    let version: string | undefined;
    if (sql) {
      [{ version }] = await sql`SELECT version::text AS version FROM catalog_version`;
      games = cached && cached.version === version
        ? cached.games
        : (await sql`SELECT data FROM games ORDER BY position`).map((r: { data: Game }) => r.data);
    } else {
      games = JSON.parse(await readFile(storePaths(root).catalog, "utf8")) as Game[];
    }
    catalogCache = { at: Date.now(), games, version };
    return games;
  } catch (e) {
    console.error(`catalog load failed: ${(e as Error).message}`);
    if (catalogCache) catalogCache.at = Date.now(); // don't retry on every request
    return catalogCache?.games ?? []; // stale beats empty
  }
}

export async function loadUsers(root: string, opts: { force?: boolean } = {}): Promise<UsersFile | null> {
  if (!opts.force && usersCache && Date.now() - usersCache.at < TTL_MS) return usersCache.data;
  try {
    const data = JSON.parse(await readFile(storePaths(root).users, "utf8")) as UsersFile;
    usersCache = { at: Date.now(), data };
    return data;
  } catch {
    return null;
  }
}

let slotsCache: { at: number; slots: Slot[] } | null = null;

export async function writeSlots(root: string, slots: Slot[]): Promise<void> {
  await writeJsonAtomic(storePaths(root).slots, slots);
  slotsCache = { at: Date.now(), slots };
}

export async function loadSlots(root: string, opts: { force?: boolean } = {}): Promise<Slot[]> {
  if (!opts.force && slotsCache && Date.now() - slotsCache.at < TTL_MS) return slotsCache.slots;
  try {
    const slots = JSON.parse(await readFile(storePaths(root).slots, "utf8")) as Slot[];
    slotsCache = { at: Date.now(), slots };
    return slots;
  } catch {
    return [];
  }
}
