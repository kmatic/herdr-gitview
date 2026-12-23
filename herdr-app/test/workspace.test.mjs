// Workspace mode (workspace.js): every repo below a folder in one list.
// Which rows show, which repo a row acts on, where the selection goes, J/K
// across repos, notes from several repos, and the folder watch's routing.
import { world, reset } from "./stub.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
const { Workspace, discoverRepos, parseFind, routeBatch, shortName } = await import("../mods/gitview/workspace.js");
const { sendNotes } = await import("../mods/gitview/actions.js");
const { addNote, notesKey, setIgnoredDirs } = await import("../mods/gitview/shared.js");

const F = "/w";
const f = (path) => ({ path, kind: "modified", letter: "M", add: 2, del: 1, rev: `rev-${path}` });
const status = (changes, staged = [], branch = "main") => ({
  scope: "worktree",
  branch,
  sections: [
    ...(staged.length ? [{ id: "staged", title: "staged", cached: true, files: staged.map(f) }] : []),
    ...(changes.length ? [{ id: "changes", title: "changes", files: changes.map(f) }] : []),
  ],
});

// A workspace with repos {rel: status}.
function ws(repos, tree = false) {
  const w = new Workspace(F, null, "worktree");
  const roots = Object.keys(repos).map((rel) => `${F}/${rel}`);
  w.setRoots(roots);
  for (const [rel, st] of Object.entries(repos)) w.put(`${F}/${rel}`, st, { root: `${F}/${rel}`, on: null, base: null });
  w.rebuild(tree);
  return w;
}
const keys = (w) => w.rows.map((r) => r.key);

beforeEach(() => reset());

test("discovery: .git folders and worktree .git files, sorted, the folder's own .git kept for the caller", () => {
  const out = "/w/web/.git\n/w/worktrees/T-1/mobile/.git\n/w/api/.git\n\n/w/api/.git\n";
  assert.deepEqual(parseFind(out), ["/w/api", "/w/web", "/w/worktrees/T-1/mobile"]);
});

test("discovery on Windows: PowerShell in the folder, not find.exe; a remote folder still uses find", async () => {
  reset({ platform: "windows" });
  const calls = [];
  world.exec = async (bin, args, options) => {
    calls.push([bin, options.cwd ?? null]);
    return { code: 0, stdout: "C:/w/web/.git\r\nC:/w/api/.git\r\n", stderr: "" };
  };
  assert.deepEqual(await discoverRepos("C:/w"), ["C:/w/api", "C:/w/web"]);
  await discoverRepos("/w", "box");
  assert.deepEqual(calls, [["powershell.exe", "C:/w"], ["find", null]]);
});

test("rows: a header per repo with changes, in path order, then its own sections and files; clean repos hidden", () => {
  const w = ws({ web: status(["a.js"]), api: status(["b.js"], ["c.js"]), clean: status([]) });
  assert.deepEqual(keys(w), [
    "r:api", "api|h:staged", "api|staged:c.js", "api|h:changes", "api|changes:b.js",
    "r:web", "web|h:changes", "web|changes:a.js",
  ]);
  assert.equal(w.files(), 3);
  assert.deepEqual(w.totals(), { add: 6, del: 3 });
  assert.equal(w.rows[0].count, 2);
  assert.deepEqual(w.rows[0].ops, ["stage", "unstage", "discard"]);
});

test("a row's view, ops and where are its own repo's; the view names the repo for the diff pane", () => {
  const w = ws({ "worktrees/T-1/mobile": status(["x.js"]), web: status(["x.js"]) });
  const row = w.find("web|x.js");
  const view = w.viewFor(row);
  assert.equal(view.root, "/w/web");
  assert.equal(view.path, "x.js");
  assert.equal(view.repo, "web");
  assert.equal(w.whereOf(row).root, "/w/web");
  assert.equal(w.viewFor(w.find("worktrees/T-1/mobile|x.js")).repo, "T-1/mobile");
  assert.equal(shortName("worktrees/T-1/mobile"), "T-1/mobile");
});

test("the selection's repo is `where` (commit, history): nothing selected means no repo", () => {
  const w = ws({ api: status(["b.js"]), web: status(["a.js"]) });
  assert.equal(w.where.root, null);
  w.select(w.find("web|a.js"));
  assert.equal(w.where.root, "/w/web");
  assert.equal(w.row().key, "web|changes:a.js");
  w.select(w.find("repo:api"));
  assert.equal(w.where.root, "/w/api");
  assert.equal(w.row().key, "r:api");
});

test("j/k walk every repo (repo headers count, section headers don't)", () => {
  const w = ws({ api: status(["b.js"]), web: status(["a.js"]) });
  const order = [];
  for (let row = w.step(1); row && !order.includes(row.key); row = w.step(1)) {
    order.push(row.key);
    w.select(row);
  }
  assert.deepEqual(order, ["r:api", "api|changes:b.js", "r:web", "web|changes:a.js"]);
});

test("J/K go across repos, and into a folded repo (unfolding it)", () => {
  const w = ws({ api: status(["b.js"]), web: status(["a.js"]) });
  w.toggleFold(w.find("repo:web"));
  assert.ok(!keys(w).includes("web|changes:a.js"));
  const next = w.stepFile(w.viewFor(w.find("api|b.js")), 1);
  assert.equal(next.key, "web|changes:a.js");
  assert.ok(keys(w).includes("web|changes:a.js"));
  assert.equal(w.stepFile(w.viewFor(next), 1), null);
});

test("a file just staged stays selected in its repo's staged section", () => {
  const w = ws({ api: status(["b.js", "c.js"]), web: status(["a.js"]) });
  w.select(w.find("api|c.js"));
  w.put("/w/api", status(["b.js"], ["c.js"]), { root: "/w/api", on: null, base: null });
  w.relayout();
  assert.equal(w.row().key, "api|staged:c.js");
});

test("a repo that went clean (committed) drops out; the selection goes to the file now where it was", () => {
  const w = ws({ api: status(["b.js"]), web: status(["a.js"]) });
  w.select(w.find("api|b.js"));
  w.put("/w/api", status([]), { root: "/w/api", on: null, base: null });
  w.relayout();
  assert.deepEqual(keys(w), ["r:web", "web|h:changes", "web|changes:a.js"]);
  assert.equal(w.row().key, "web|changes:a.js");
});

test("repos found again: new ones join, gone ones leave (with their selection)", () => {
  const w = ws({ api: status(["b.js"]), web: status(["a.js"]) });
  w.select(w.find("api|b.js"));
  w.setRoots(["/w/web", "/w/new"]);
  w.put("/w/new", status(["n.js"]), { root: "/w/new", on: null, base: null });
  w.relayout();
  assert.deepEqual(keys(w).filter((k) => k.startsWith("r:")), ["r:new", "r:web"]);
  assert.equal(w.row().kind, "file");
});

test("a repo header's ops act section by section; filesOf a repo is all its files", () => {
  const w = ws({ api: status(["b.js"], ["c.js"]) });
  const repo = w.find("repo:api").repo;
  assert.deepEqual(w.opSections(repo, "stage"), [{ section: "changes", paths: ["b.js"] }]);
  assert.deepEqual(w.opSections(repo, "unstage"), [{ section: "staged", paths: ["c.js"] }]);
  assert.deepEqual(w.filesOf(w.find("repo:api")), ["c.js", "b.js"]);
  assert.deepEqual(w.filesOf(w.find("api|section:changes")), ["b.js"]);
});

test("tree mode: folders indent under their repo; h on a top-level file goes to its repo", () => {
  const w = ws({ api: status(["src/b.js", "c.js"]) }, true);
  assert.deepEqual(keys(w), ["r:api", "api|h:changes", "api|d:changes:src/", "api|changes:src/b.js", "api|changes:c.js"]);
  assert.equal(w.find("api|src/b.js").depth, 2);
  assert.equal(w.parent(w.find("api|src/b.js")).key, "api|d:changes:src/");
  assert.equal(w.parent(w.find("api|c.js")).key, "r:api");
});

test("findFile takes a repo, or a path from the workspace folder", () => {
  const w = ws({ api: status(["x.js"]), web: status(["x.js"]) });
  assert.equal(w.findFile("x.js", "changes", "/w/web").key, "web|changes:x.js");
  assert.equal(w.findFile("web/x.js").key, "web|changes:x.js");
  assert.equal(w.findFile("x.js").key, "api|changes:x.js");
  assert.ok(w.holds({ root: "/w/web", on: null }));
  assert.ok(!w.holds({ root: "/elsewhere", on: null }));
});

test("notes: every repo's, labelled from the folder; sending names files from the folder and clears each repo's", async () => {
  const w = ws({ api: status(["b.js"]), web: status(["a.js"]) });
  addNote(notesKey(null, "/w/web"), { file: "a.js", start: 2, end: 3, text: "keep it", side: "new", section: "changes" });
  addNote(notesKey(null, "/w/api"), { file: "b.js", start: 1, end: 1, text: "why", side: "new", section: "changes" });
  const notes = w.notes();
  assert.deepEqual(notes.map((n) => n.label), ["api/b.js", "web/a.js"]);
  let sentJson = null;
  world.exec = async (_bin, args) => {
    if (args.includes("notes")) sentJson = JSON.parse(args[args.length - 1]);
    return { stdout: JSON.stringify({ message: "m" }), code: 0 };
  };
  world.readTextFile = async () => JSON.stringify({ bin: "gv" });
  const ok = await sendNotes(w.noteGroups(), "s1");
  assert.ok(ok);
  assert.deepEqual(sentJson.map((n) => n.file).sort(), ["api/b.js", "web/a.js"]);
});

test("watch batches go to the repo they're in; git's own noise and ignored folders don't count", () => {
  setIgnoredDirs("/w/web", ["node_modules/"]);
  const roots = ["/w/web", "/w/worktrees/T-1/web"];
  assert.deepEqual(routeBatch(F, roots, ["/w/web/src/a.js"]), { roots: ["/w/web"], rediscover: false });
  assert.deepEqual(routeBatch(F, roots, ["/w/worktrees/T-1/web/a.js"]), { roots: ["/w/worktrees/T-1/web"], rediscover: false });
  assert.deepEqual(routeBatch(F, roots, ["/w/web/node_modules/x/y.js", "/w/web/.git/objects/ab/cd"]), { roots: [], rediscover: false });
  assert.deepEqual(routeBatch(F, roots, ["/w/notes.txt"]), { roots: [], rediscover: false });
  assert.deepEqual(routeBatch(F, roots, ["/w/new/.git/HEAD"]), { roots: [], rediscover: true });
  assert.deepEqual(routeBatch(F, roots, ["/w"]), { all: true });
});
