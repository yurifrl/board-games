/**
 * Worker sidecar. Polls the Obsidian Local REST API and syncs everything the app
 * needs into a single volume: the game catalog, the users file, and covers.
 *
 *   bun run src/worker/index.ts           # long-running: polls every N ms, and
 *                                         # syncs on POST :$SYNC_PORT/sync
 *   SYNC_ONCE=1 bun run src/worker/index.ts   # one cycle, then exit
 *
 * The app reads only from the volume; it never talks to Obsidian directly.
 */
import { type Game } from "../games.ts";
import { buildAssetPlatform } from "../asset/platform.ts";
import { runPipeline } from "../asset/pipeline.ts";
import { dominantColor } from "../asset/tint.ts";
import type { AssetService } from "../asset/service.ts";
import type { Entity } from "../asset/types.ts";
import { defaultObsidianConfig, listNotes, getNote } from "./obsidian.ts";
import { parseGameNote, parseUsersNote } from "./parse.ts";
import { enrichProviderData } from "./provider-data.ts";
import { syncCalendar } from "../calendar.ts";
import { loadCatalog, writeCatalog, writeUsers, type UsersFile } from "../store.ts";
import { closeDb } from "../db.ts";
import { backupStoreFiles, openBackupBucket, restoreMissingFiles } from "../backup.ts";

const env = (k: string, d?: string): string => process.env[k] ?? d ?? "";

const OBSIDIAN_INVENTORY_FOLDER = env("OBSIDIAN_INVENTORY_FOLDER", "Yuri/Resources/Board Games/Inventory");
const OBSIDIAN_USERS_NOTE = env("OBSIDIAN_USERS_NOTE", "Yuri/Resources/Board Games/Users.md");
const DATA_DIR = env("DATA_DIR", "./data");
const SYNC_INTERVAL_MS = Number(env("SYNC_INTERVAL_MS", "300000"));
const SYNC_ONCE = env("SYNC_ONCE") === "1";
const SYNC_PORT = Number(env("SYNC_PORT", "0"));
const FORCE_RESYNC = env("RESYNC_COVERS") === "1";

/** Volume files mirrored to GCS under `_backup/` (see src/backup.ts). The catalog
 * is in Postgres and rebuilds from Obsidian. */
const STORE_BACKUP_FILES = ["users.json"];

const slugOf = (url?: string) => url?.match(/jogo\/([^/?#]+)/)?.[1]?.toLowerCase();

function toEntity(g: Game): Entity {
  return {
    id: g.id,
    name: g.name,
    bggId: g.bggId,
    ludopediaId: g.ludopediaId,
    ludopediaSlug: slugOf(g.urlLudopedia),
  };
}

async function syncCatalog(): Promise<Game[]> {
  const cfg = defaultObsidianConfig();
  const files = await listNotes(OBSIDIAN_INVENTORY_FOLDER, cfg);
  const games: Game[] = [];
  const queue = [...files];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      try {
        const g = parseGameNote(await getNote(`${OBSIDIAN_INVENTORY_FOLDER}/${name}`, cfg));
        if (g) games.push(g);
      } catch (e) {
        console.error(`  skip ${name}: ${(e as Error).message}`);
      }
    }
  }));
  games.sort((a, b) => a.name.localeCompare(b.name));
  return games;
}

/** Save the freshly parsed notes before the slow provider and cover steps, keeping
 * what the previous run added so nothing disappears from the page meanwhile. */
async function publishNotes(games: Game[]): Promise<void> {
  const previous = new Map((await loadCatalog(DATA_DIR, { force: true })).map((g) => [g.id, g]));
  await writeCatalog(DATA_DIR, games.map((g) => {
    const old = previous.get(g.id);
    return { ...g, tint: old?.tint, facts: old?.facts, providerData: old?.providerData };
  }));
  console.log(`  catalog: published ${games.length} games`);
}

async function syncUsers(): Promise<void> {
  const cfg = defaultObsidianConfig();
  const raw = await getNote(OBSIDIAN_USERS_NOTE, cfg);
  const parsed = parseUsersNote(raw);
  const data: UsersFile = {
    defaultRole: parsed.defaultRole,
    roles: parsed.roles,
    users: parsed.users,
  };
  await writeUsers(DATA_DIR, data);
}

async function syncAssets(games: Game[], service: AssetService, sources: import("../asset/types.ts").AssetSource[]): Promise<void> {
  const tally: Record<string, number> = {};
  const problems: string[] = [];
  await runPipeline(games.map(toEntity), sources, service, (r) => {
    tally[r.outcome] = (tally[r.outcome] ?? 0) + 1;
    if (r.outcome === "stored") console.log(`  stored   ${r.entity} <- ${r.source}/${r.kind}`);
    if (r.outcome === "failed" || r.outcome === "deferred") problems.push(`  ${r.outcome.toUpperCase()} ${r.entity} <- ${r.source}/${r.kind}`);
  }, { force: FORCE_RESYNC });
  console.log(`  assets: ${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join(" ")}${FORCE_RESYNC ? " (forced)" : ""}`);
  if (problems.length) {
    console.error(`  ⚠ ${problems.length} cover(s) not updated — these keep serving stale/wrong art:`);
    problems.forEach((p) => console.error(p));
    // Fail a one-shot run so CI / a manual `task sync` surfaces the breakage
    // (a bad BGG token or rate-limit) instead of swallowing it into a tally.
    if (SYNC_ONCE && tally.failed) process.exitCode = 1;
  }
}

/** Enrich each game with its cover's dominant color, read from the stored cover. */
async function enrichTint(games: Game[], service: AssetService): Promise<void> {
  for (const g of games) {
    const source = g.bggId ? "bgg" : g.ludopediaId ? "ludopedia" : null;
    if (!source) continue;
    const blob = await service.render({ entity: g.id, kind: "cover", source, variant: "original", ext: "jpg" }, new URLSearchParams());
    if (blob) g.tint = (await dominantColor(blob)) ?? undefined;
  }
}

async function syncSlots(): Promise<void> {
  const slots = await syncCalendar(DATA_DIR);
  const open = slots.filter((s) => s.isBlock).length;
  console.log(`  calendar: ${slots.length} events (${open} open blocks, ${slots.length - open} booked)`);
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(`  ${name} failed: ${(e as Error).message}`);
    // A one-shot run that could not save the catalog must not report success.
    if (SYNC_ONCE && name.startsWith("catalog-")) process.exitCode = 1;
  }
}

/** The quick part, seconds: notes and users into the store. This is what makes a
 * change visible. */
async function publish(): Promise<Game[]> {
  console.log(`[${new Date().toISOString()}] sync start`);
  let games: Game[] = [];
  // Restore FIRST: a fresh/lost volume is repopulated from the last-good GCS
  // backup before any sync attempt.
  await step("restore", async () => {
    await restoreMissingFiles(openBackupBucket(), DATA_DIR, STORE_BACKUP_FILES);
  });
  await step("catalog", async () => {
    games = await syncCatalog();
    console.log(`  catalog: ${games.length} games`);
  });
  if (games.length) await step("catalog-publish", () => publishNotes(games));
  await step("users", async () => {
    await syncUsers();
    console.log(`  users: synced`);
  });
  return games;
}

/** Apply a run's provider data and tint to what is published now, which may be newer. */
async function ontoPublished(enriched: Game[]): Promise<Game[]> {
  const byId = new Map(enriched.map((g) => [g.id, g]));
  const published = await loadCatalog(DATA_DIR, { force: true });
  if (!published.length) return enriched;
  return published.map((g) => {
    const e = byId.get(g.id);
    return e ? { ...g, tint: e.tint, facts: e.facts, providerData: e.providerData } : g;
  });
}

/** The slow part, minutes on a small node: provider data, covers, tint, calendar,
 * backup. Each step is isolated so one failure doesn't block the others. */
async function enrich(games: Game[]): Promise<void> {
  const { service, sources } = buildAssetPlatform({
    dataDir: DATA_DIR,
    bgg: { bearerToken: env("BGG_BEARER_TOKEN") },
    ludopedia: { token: env("LUDOPEDIA_ACCESS_TOKEN") || env("LUDOPEDIA_ACESS_TOKEN"), cookie: env("LUDOPEDIA_COOKIE") },
  });
  if (games.length) {
    await step("provider-data", () => enrichProviderData(games, {
      dataDir: DATA_DIR,
      bggToken: env("BGG_BEARER_TOKEN"),
      ludopediaToken: env("LUDOPEDIA_ACCESS_TOKEN") || env("LUDOPEDIA_ACESS_TOKEN"),
    }));
    await step("assets", () => syncAssets(games, service, sources));
    await step("tint", () => enrichTint(games, service));
    await step("catalog-write", async () => writeCatalog(DATA_DIR, await ontoPublished(games)));
  }
  // Slots come from the calendar, not Obsidian — sync even if catalog failed.
  await step("slots", () => syncSlots());
  // Backup LAST, after this cycle's writes.
  await step("backup", () => backupStoreFiles(openBackupBucket(), DATA_DIR, STORE_BACKUP_FILES));
  console.log(`[${new Date().toISOString()}] sync done`);
}

// Publishes run one at a time and never wait for enrichment. Enrichment also runs
// one at a time; only the newest games queued behind it are processed.
let publishing: Promise<void> = Promise.resolve();
let queued: Game[] | null = null;
let enriching = false;

async function drain(): Promise<void> {
  if (enriching) return;
  enriching = true;
  try {
    while (queued) {
      const games = queued;
      queued = null;
      await enrich(games).catch((e) => console.error(`enrich failed: ${(e as Error).message}`));
    }
  } finally {
    enriching = false;
  }
}

function sync(): Promise<void> {
  publishing = publishing
    .then(async () => {
      queued = await publish();
      void drain();
    })
    .catch((e) => console.error(`sync failed: ${(e as Error).message}`));
  return publishing;
}

if (SYNC_ONCE) {
  await enrich(await publish());
  await closeDb();
} else {
  // Cluster-internal only (the event sensor), and all it can do is start a sync.
  if (SYNC_PORT) {
    Bun.serve({
      port: SYNC_PORT,
      async fetch(req) {
        if (req.method !== "POST" || new URL(req.url).pathname !== "/sync") return new Response("not found\n", { status: 404 });
        console.log(`[${new Date().toISOString()}] sync requested: ${(await req.text()).slice(0, 200)}`);
        void sync();
        return new Response("ok\n", { status: 202 });
      },
    });
  }
  setInterval(sync, SYNC_INTERVAL_MS);
  console.log(`worker polling every ${SYNC_INTERVAL_MS}ms${SYNC_PORT ? `, POST :${SYNC_PORT}/sync` : ""} (DATA_DIR=${DATA_DIR})`);
  await sync();
}
