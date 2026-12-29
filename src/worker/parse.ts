/**
 * Obsidian note parsing. Moved here from games.ts — only the worker parses
 * markdown now; the app reads the flattened catalog from the volume.
 */
import { parse as parseYaml } from "yaml";
import type { Game } from "../games.ts";

const NON_GAME_TAGS = new Set(["book", "skip", "tcg"]);

/** Parse `DD/MM/YY` (with `??` allowed) or ISO `YYYY-MM-DD` to epoch ms, or null. */
function parsePurchaseDate(s?: string): number | null {
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const t = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return Number.isNaN(t) ? null : t;
  }
  const m = s.match(/^(\d{1,2}|\?\?)\/(\d{1,2}|\?\?)\/(\d{2,4})$/);
  if (!m) return null;
  const day = m[1] === "??" ? 1 : Number(m[1]);
  const mon = m[2] === "??" ? 1 : Number(m[2]);
  let year = Number(m[3]);
  if (year < 100) year += 2000;
  const t = Date.UTC(year, mon - 1, day);
  return Number.isNaN(t) ? null : t;
}

function str(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim() !== "") return v;
  return undefined;
}

function positiveNumber(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function dimensions(v: unknown): Game["dimensions"] {
  const match = str(v)?.trim().match(/^(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)(?:\s*x\s*(\d+(?:[.,]\d+)?))?(?:\s*cm)?$/i);
  if (!match) return undefined;
  const widthCm = positiveNumber(match[1].replace(",", "."));
  const heightCm = positiveNumber(match[2].replace(",", "."));
  const depthCm = match[3] ? positiveNumber(match[3].replace(",", ".")) : undefined;
  return widthCm && heightCm ? { widthCm, heightCm, depthCm } : undefined;
}

/** Parse a note's markdown frontmatter + body into a Game, or null. */
export function parseGameNote(raw: string): Game | null {
  const { fm, body } = parseFrontmatter(raw);
  return mapGame(fm, body);
}

/** A double-quoted value with its escapes (`\\n`, `\\"`) resolved. */
function unescapeQuoted(val: string): string {
  try {
    return String(JSON.parse(val));
  } catch {
    return val.slice(1, -1);
  }
}

/**
 * Minimal YAML frontmatter parser tailored to the Obsidian board-game notes.
 * Handles: `key: "quoted"`, `key: bare`, `key: []`, `key: ["a","b"]`, `key: true`.
 * Keys can contain slashes (e.g. `purchase/date`, `image/grid`).
 */
export function parseFrontmatter(raw: string): { fm: Record<string, unknown>; body: string } {
  if (!raw.startsWith("---")) return { fm: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { fm: {}, body: raw };
  const block = raw.slice(3, end).trim();
  const body = raw.slice(raw.indexOf("\n", end + 1) + 1).trim();

  const fm: Record<string, unknown> = {};
  for (const line of block.split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (!key) continue;

    if (val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1).trim();
      fm[key] = inner
        ? inner.split(",").map((s) => s.trim().replace(/^["']|["']$/g, ""))
        : [];
      continue;
    }
    const quoted = (val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"));
    if (quoted) {
      fm[key] = val.startsWith('"') ? unescapeQuoted(val) : val.slice(1, -1);
      continue;
    }
    if (val === "true") fm[key] = true;
    else if (val === "false") fm[key] = false;
    else if (val === "null" || val === "~" || val === "") fm[key] = null;
    else fm[key] = val;
  }
  return { fm, body };
}

function mapGame(fm: Record<string, unknown>, body: string): Game | null {
  const id = str(fm["id"]);
  const name = str(fm["name"]);
  if (!id || !name) return null;

  const tags = Array.isArray(fm["tags"]) ? (fm["tags"] as string[]) : [];

  return {
    id,
    name,
    slug: str(fm["slug"]),
    language: str(fm["language"]),
    type: str(fm["type"]),
    expansionOf: str(fm["expansion-of"]),
    price: str(fm["price"]),
    purchaseSource: str(fm["purchase/source"]),
    purchaseDate: str(fm["purchase/date"]),
    partedDate: str(fm["parted/date"]),
    tags,
    playTime: positiveNumber(fm["play_time"] ?? fm["play-time"]),
    played: typeof fm["played"] === "boolean" ? fm["played"] : undefined,
    dimensions: dimensions(fm["dimensions"]),
    isGame: !tags.some((t) => NON_GAME_TAGS.has(String(t).toLowerCase())),
    purchasedAt: parsePurchaseDate(str(fm["purchase/date"])),
    urlBgg: str(fm["bgg/url"]) ?? str(fm["url/bgg"]),
    urlLudopedia: str(fm["ludopedia/url"]) ?? str(fm["url/ludopedia"]),
    bggId: str(fm["bgg/id"]),
    ludopediaId: str(fm["ludopedia/id"]),
    image: str(fm["image/grid"]),
    forSale: fm["for_sale"] === true || fm["for-sale"] === true,
    salePrice: str(fm["sale_price"]) ?? str(fm["sale-price"]),
    description: str(fm["description"]),
    boxArtDescription: str(fm["box-art/description"]) ?? str(fm["box-art-description"]),
    notes: body || undefined,
  };
}

/** The YAML between the `---` fences, for a real parser. */
export function frontmatterBlock(raw: string): string {
  if (!raw.startsWith("---")) return "";
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return "";
  return raw.slice(3, end).trim();
}

/** Parse a Users.md note with real YAML (nested roles + users list). */
export function parseUsersNote(raw: string): {
  defaultRole: string;
  roles: Record<string, Record<string, boolean>>;
  users: { identifier: string; password: string; role: string }[];
} {
  // Plain errors: the default ones quote the source line, which holds passwords.
  const fm = (parseYaml(frontmatterBlock(raw), { prettyErrors: false }) ?? {}) as Record<string, unknown>;
  const roles = (fm["roles"] ?? {}) as Record<string, Record<string, boolean>>;
  const defaultRole = String(fm["defaultRole"] ?? "viewer");

  const users: { identifier: string; password: string; role: string }[] = [];
  const rawUsers = fm["users"];
  if (Array.isArray(rawUsers)) {
    for (const u of rawUsers) {
      if (typeof u !== "object" || u === null) continue;
      const obj = u as Record<string, unknown>;
      const identifier = str(obj["identifier"]);
      const password = str(obj["password"]);
      const role = str(obj["role"]) ?? defaultRole;
      if (identifier && password) users.push({ identifier: identifier.toLowerCase(), password, role });
    }
  }
  return { defaultRole, roles, users };
}
