import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  findNotePath,
  getFrontmatter,
  readNotes,
  setFrontmatter,
  withFrontmatterField,
  INVENTORY_FOLDER,
} from "./obsidian.ts";
import { parseFrontmatter } from "./parse.ts";

// A stand-in for the two GitHub APIs the vault client uses.
const files = new Map<string, string>();
const commits: string[] = [];
let conflicts = 0;
let truncate = "";

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== "Bearer t") return new Response("no", { status: 401 });
    if (url.pathname === "/graphql") {
      const { variables } = (await req.json()) as { variables: { expression: string } };
      const folder = variables.expression.replace(/^main:/, "") + "/";
      const entries = [...files]
        .filter(([p]) => p.startsWith(folder) && !p.slice(folder.length).includes("/"))
        .map(([p, text]) => ({
          name: p.slice(folder.length),
          type: "blob",
          object: p === truncate ? { text: null, isTruncated: true } : { text, isTruncated: false },
        }));
      return Response.json({ data: { repository: { object: entries.length ? { entries } : null } } });
    }
    const path = decodeURIComponent(url.pathname.replace("/repos/o/vault/contents/", ""));
    const text = files.get(path);
    if (req.method === "PUT") {
      const body = (await req.json()) as { content: string; message: string };
      if (conflicts > 0) {
        conflicts--;
        files.set(path, `${text}someone else's line\n`);
        return new Response("moved", { status: 409 });
      }
      files.set(path, Buffer.from(body.content, "base64").toString("utf8"));
      commits.push(body.message);
      return Response.json({});
    }
    if (text === undefined) return new Response("missing", { status: 404 });
    if (req.headers.get("accept") === "application/vnd.github.raw+json") return new Response(text);
    return Response.json({ sha: "s", encoding: "base64", content: Buffer.from(text).toString("base64") });
  },
});
afterAll(() => void server.stop(true));

const cfg = { repo: "o/vault", token: "t", branch: "main", api: `http://localhost:${server.port}` };
const note = `${INVENTORY_FOLDER}/Azul (2017).md`;

beforeEach(() => {
  files.clear();
  commits.length = 0;
  conflicts = 0;
  truncate = "";
  files.set(note, '---\nid: "abc"\nname: "Azul"\ntags: ["game"]\n---\nBody ção\n');
  files.set(`${INVENTORY_FOLDER}/cover.png`, "not a note");
});

describe("reading the vault", () => {
  test("returns only the folder's markdown notes, with their text", async () => {
    const notes = await readNotes(INVENTORY_FOLDER, cfg);
    expect(notes.map((n) => n.name)).toEqual(["Azul (2017).md"]);
    expect(notes[0]!.text).toContain("Body ção");
  });

  test("fetches a note on its own when the listing truncates it", async () => {
    truncate = note;
    expect((await readNotes(INVENTORY_FOLDER, cfg))[0]!.text).toContain("Body ção");
  });

  test("fails loudly instead of returning nothing for a missing folder", async () => {
    await expect(readNotes("Nope", cfg)).rejects.toThrow("no such folder");
  });

  test("finds a note by its frontmatter id", async () => {
    expect(await findNotePath("abc", cfg)).toBe(note);
    expect(await findNotePath("zzz", cfg)).toBeNull();
  });
});

describe("saving a field", () => {
  test("commits it and keeps every other line", async () => {
    await setFrontmatter(note, "box-art/description", 'A "tiled"\nwall', cfg);
    expect(files.get(note)).toBe(
      '---\nid: "abc"\nname: "Azul"\ntags: ["game"]\nbox-art/description: "A \\"tiled\\"\\nwall"\n---\nBody ção\n',
    );
    expect(commits).toEqual(["board-games: set box-art/description in Azul (2017).md"]);
    // Both readers see the same value: the YAML one and the worker's.
    expect((await getFrontmatter(note, cfg))["box-art/description"]).toBe('A "tiled"\nwall');
    expect(parseFrontmatter(files.get(note)!).fm["box-art/description"]).toBe('A "tiled"\nwall');
  });

  test("does not commit when nothing changes", async () => {
    await setFrontmatter(note, "name", "Azul", cfg);
    expect(commits).toEqual([]);
  });

  test("reapplies the edit when the note changed meanwhile", async () => {
    conflicts = 1;
    await setFrontmatter(note, "name", "Azul 2", cfg);
    expect(files.get(note)).toContain('name: "Azul 2"');
    expect(files.get(note)).toContain("someone else's line");
  });

  test("gives up after three conflicts", async () => {
    conflicts = 3;
    await expect(setFrontmatter(note, "name", "x", cfg)).rejects.toThrow("409");
  });
});

describe("withFrontmatterField", () => {
  test("replaces a block value without touching its neighbours", () => {
    const raw = "---\na: 1\nstyle: |-\n  one\n\n  two\nz:\n- x\n---\nbody";
    expect(withFrontmatterField(raw, "style", "new")).toBe('---\na: 1\nstyle: "new"\nz:\n- x\n---\nbody');
    expect(withFrontmatterField(raw, "z", "y")).toBe('---\na: 1\nstyle: |-\n  one\n\n  two\nz: "y"\n---\nbody');
  });

  test("adds frontmatter to a note that has none", () => {
    expect(withFrontmatterField("just text", "a", "b")).toBe('---\na: "b"\n---\njust text');
  });

  test("replaces the occurrence readers use, however it is spaced", () => {
    expect(withFrontmatterField("---\na: 1\na : 2\n---\n", "a", "n")).toBe('---\na: 1\na: "n"\n---\n');
  });

  test("keeps a byte-order mark in front of the frontmatter", () => {
    expect(withFrontmatterField("\uFEFF---\na: 1\n---\n", "a", "n")).toBe('\uFEFF---\na: "n"\n---\n');
  });

  test("does not mistake a longer key for the field", () => {
    expect(withFrontmatterField("---\nnames: 1\n---\n", "name", "n")).toBe('---\nnames: 1\nname: "n"\n---\n');
  });
});
