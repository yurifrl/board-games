/**
 * The Obsidian vault, read and written through its GitHub repository: a note is a
 * file on the branch and a save is a commit. No Obsidian app is involved.
 */
import { parse as parseYaml } from "yaml";
import { frontmatterBlock, parseFrontmatter } from "./parse.ts";

export type ObsidianConfig = {
  /** `owner/name` of the vault repository. */
  repo: string;
  token: string;
  branch: string;
  api: string;
};

export type Note = { path: string; name: string; text: string };

export const INVENTORY_FOLDER =
  process.env.OBSIDIAN_INVENTORY_FOLDER || "Yuri/Resources/Board Games/Inventory";

export const obsidianEnabled = (): boolean =>
  !!(process.env.OBSIDIAN_REPO && process.env.OBSIDIAN_GITHUB_TOKEN);

export const defaultObsidianConfig = (): ObsidianConfig => {
  const repo = process.env.OBSIDIAN_REPO;
  if (!repo) throw new Error("OBSIDIAN_REPO is not set");
  const token = process.env.OBSIDIAN_GITHUB_TOKEN;
  if (!token) throw new Error("OBSIDIAN_GITHUB_TOKEN is not set");
  return {
    repo,
    token,
    branch: process.env.OBSIDIAN_BRANCH || "main",
    api: process.env.OBSIDIAN_GITHUB_API || "https://api.github.com",
  };
};

async function req(path: string, cfg: ObsidianConfig, init?: RequestInit): Promise<Response> {
  return fetch(`${cfg.api}${path}`, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${cfg.token}`, "User-Agent": "board-games", ...(init?.headers ?? {}) },
  });
}

const contentsPath = (path: string, cfg: ObsidianConfig): string =>
  `/repos/${cfg.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

const TREE_QUERY = `query($owner: String!, $name: String!, $expression: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $expression) {
      ... on Tree { entries { name type object { ... on Blob { text isTruncated } } } }
    }
  }
}`;

type TreeEntry = { name: string; type: string; object: { text: string | null; isTruncated: boolean } };

/** Every `.md` note directly in a folder, fetched in one request. */
export async function readNotes(folder: string, cfg: ObsidianConfig = defaultObsidianConfig()): Promise<Note[]> {
  const [owner, name] = cfg.repo.split("/");
  const res = await req("/graphql", cfg, {
    method: "POST",
    body: JSON.stringify({ query: TREE_QUERY, variables: { owner, name, expression: `${cfg.branch}:${folder}` } }),
  });
  if (!res.ok) throw new Error(`list ${folder}: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as {
    data?: { repository?: { object?: { entries?: TreeEntry[] } | null } | null };
    errors?: { message: string }[];
  };
  const entries = body.data?.repository?.object?.entries;
  if (!entries) throw new Error(`list ${folder}: ${body.errors?.[0]?.message ?? "no such folder"}`);
  return Promise.all(
    entries
      .filter((e) => e.type === "blob" && e.name.endsWith(".md"))
      .map(async (e) => {
        const path = `${folder}/${e.name}`;
        const whole = !e.object.isTruncated && e.object.text !== null;
        // A byte-order mark would hide the frontmatter.
        return { path, name: e.name, text: whole ? e.object.text!.replace(/^\uFEFF/, "") : await getNote(path, cfg) };
      }),
  );
}

/** Fetch a single note's raw markdown. */
export async function getNote(path: string, cfg: ObsidianConfig = defaultObsidianConfig()): Promise<string> {
  const res = await req(`${contentsPath(path, cfg)}?ref=${cfg.branch}`, cfg, {
    headers: { Accept: "application/vnd.github.raw+json" },
  });
  if (!res.ok) throw new Error(`get ${path}: ${res.status}`);
  return res.text();
}

/** The path of the inventory note whose frontmatter `id` is this one. */
export async function findNotePath(id: string, cfg: ObsidianConfig = defaultObsidianConfig()): Promise<string | null> {
  const notes = await readNotes(INVENTORY_FOLDER, cfg);
  return notes.find((n) => parseFrontmatter(n.text).fm.id === id)?.path ?? null;
}

/** Read a note's frontmatter object. */
export async function getFrontmatter(
  path: string,
  cfg: ObsidianConfig = defaultObsidianConfig(),
): Promise<Record<string, unknown>> {
  const block = frontmatterBlock(await getNote(path, cfg));
  return (parseYaml(block, { uniqueKeys: false }) ?? {}) as Record<string, unknown>;
}

/** `raw` with one top-level frontmatter field set. Every other line is kept. */
export function withFrontmatterField(raw: string, field: string, value: string): string {
  if (raw.startsWith("\uFEFF")) return `\uFEFF${withFrontmatterField(raw.slice(1), field, value)}`;
  // A JSON string is also a YAML double-quoted scalar, always on one line.
  const entry = `${field}: ${JSON.stringify(value)}`;
  const lines = raw.split("\n");
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
  if (lines[0]?.trimEnd() !== "---" || end === -1) return `---\n${entry}\n---\n${raw}`;

  // The last one, because that is the one readers use when a key is repeated.
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const key = new RegExp(`^(["']?)${escaped}\\1\\s*:`);
  const start = lines.findLastIndex((l, i) => i > 0 && i < end && key.test(l));
  if (start === -1) {
    lines.splice(end, 0, entry);
    return lines.join("\n");
  }
  // The old value may continue on indented lines, list items or blank lines.
  let next = start + 1;
  while (next < end && (lines[next] === "" || /^[\s-]/.test(lines[next]))) next++;
  while (next > start + 1 && lines[next - 1] === "") next--;
  lines.splice(start, next - start, entry);
  return lines.join("\n");
}

/** Set (replace or create) a single frontmatter field on a note, as a commit. */
export async function setFrontmatter(
  path: string,
  field: string,
  value: string,
  cfg: ObsidianConfig = defaultObsidianConfig(),
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const res = await req(`${contentsPath(path, cfg)}?ref=${cfg.branch}`, cfg);
    if (!res.ok) throw new Error(`get ${path}: ${res.status}`);
    const file = (await res.json()) as { content: string; encoding: string; sha: string };
    // Larger files come back without content; saving that would erase the note.
    if (file.encoding !== "base64") throw new Error(`patch ${path}: note too large to edit`);
    const old = Buffer.from(file.content, "base64").toString("utf8");
    const next = withFrontmatterField(old, field, value);
    if (next === old) return;
    const put = await req(contentsPath(path, cfg), cfg, {
      method: "PUT",
      body: JSON.stringify({
        message: `board-games: set ${field} in ${path.split("/").pop()}`,
        content: Buffer.from(next, "utf8").toString("base64"),
        sha: file.sha,
        branch: cfg.branch,
      }),
    });
    if (put.ok) return;
    // 409: the note or branch moved meanwhile. Read it again and reapply.
    if (put.status !== 409 || attempt === 3) throw new Error(`patch ${path} (${field}): ${put.status} ${await put.text()}`);
  }
}
