// Workspace mode: gitview aimed at a folder that isn't inside a git repo
// (a folder of repos, like a multi-root editor workspace) lists the changes
// of every repo below it, one section per repo with changes. Each repo is a
// FileList of its own (filelist.js); Workspace puts them in one list behind
// the FileList interface, so the list view, its keys and the diff pane work
// on it unchanged. Every row carries its repo, and every op, diff and note
// goes to that repo (`row.repo.list.where`).

import { exec, watchFolder } from "herdr";
import { gv, message, onArgs } from "./engine.js";
import { FileList } from "./filelist.js";
import { fileOrder, lineTotals } from "./model.js";
import { batchPaths } from "./modkit.js";
import { canonical, key, windows } from "./path.js";
import { changedAt, notesKey, notesOf, stampChanged } from "./shared.js";

// Folders discovery never looks into: dependencies and build output.
const PRUNE = ["node_modules", ".cache", "build", "dist", "target", "Pods", ".expo", ".next", "vendor"];
const DEPTH = 4; // folder/worktrees/<ticket>/<repo>/.git
const CONCURRENCY = 6;
const STAMP_MS = 250; // as modkit's watch

// The same search on Windows, whose find.exe searches text. It runs in the
// folder, so no path needs quoting; links aren't followed, as find doesn't.
const WINDOWS_FIND = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$prune = '${PRUNE.join(",")}'.Split(',')
$level = @(New-Object IO.DirectoryInfo (Get-Location).ProviderPath)
for ($depth = 1; $depth -le ${DEPTH}; $depth++) {
  $next = New-Object Collections.ArrayList
  foreach ($dir in $level) {
    $git = [IO.Path]::Combine($dir.FullName, '.git')
    if ([IO.Directory]::Exists($git) -or [IO.File]::Exists($git)) { [Console]::Out.WriteLine($git.Replace('\\', '/')) }
    if ($depth -eq ${DEPTH}) { continue }
    try { $subs = $dir.GetDirectories() } catch { continue }
    foreach ($sub in $subs) {
      if ($sub.Name -ne '.git' -and $prune -notcontains $sub.Name -and -not ($sub.Attributes -band [IO.FileAttributes]::ReparsePoint)) { [void]$next.Add($sub) }
    }
  }
  $level = $next
}
exit 0`;

// The repos below `folder`: each `.git` folder, or file (a worktree's), up
// to DEPTH levels down. Sorted by path. On `on`, run there.
export async function discoverRepos(folder, on = null) {
  if (!on && windows()) {
    const r = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_FIND], { cwd: folder, timeout: 20000 });
    if (r.code) throw new Error(r.stderr?.trim() || "could not look for repositories");
    return parseFind(r.stdout ?? "");
  }
  const prune = PRUNE.flatMap((n, i) => [...(i ? ["-o"] : []), "-name", n]);
  const args = [folder, "-maxdepth", String(DEPTH), "(", ...prune, ")", "-prune", "-o", "-name", ".git", "-print", "-prune"];
  const r = await exec("find", args, { on: on ?? undefined, timeout: 20000 });
  return parseFind(r.stdout ?? "");
}

export const parseFind = (stdout) =>
  [...new Set(stdout.split("\n").map((l) => l.trim()).filter((l) => l.endsWith("/.git")).map((l) => l.slice(0, -5)))].sort();

// `status` for each root, CONCURRENCY at a time. A poll in "vs base" passes
// each repo's base back, as a single repo's poll does. Resolves with
// [{root, status} | {root, error}].
export async function loadStatuses(roots, { scope, on = null, old = null, poll = false, skipSubmodules = () => false }) {
  const out = [];
  let next = 0;
  const one = async (root) => {
    const prev = old?.repos.get(root)?.list;
    const base = poll && scope === "branch" && prev?.where.base
      ? ["--base", prev.where.base.label, "--merge-base", prev.where.base.merge_base, ...(prev.status.head ? ["--head", prev.status.head] : [])]
      : [];
    const sub = skipSubmodules(root) ? ["--ignore-submodules"] : [];
    try {
      return { root, status: await gv(["status", "--repo", root, "--root", "--scope", scope, ...base, ...sub, ...onArgs(on)]) };
    } catch (e) {
      return { root, error: message(e) };
    }
  };
  const worker = async () => {
    while (next < roots.length) out.push(await one(roots[next++]));
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, roots.length) }, worker));
  return out;
}

// A repo's status that means it's gone (a worktree removed, a clone deleted).
export const goneRepo = (error) => /not (inside )?a git repository|no such file|does not exist|cannot change to/i.test(error ?? "");

// "a/b/c" → "b/c": how the diff pane's header names a repo.
export const shortName = (rel) => rel.split("/").slice(-2).join("/");

export class Workspace {
  constructor(folder, on, scope) {
    this.workspace = true;
    this.folder = folder;
    this.on = on ?? null;
    this.scope = scope;
    this.repos = new Map(); // root → {root, rel, list: FileList | null, error}
    this.folded = new Set(); // roots whose rows are hidden
    this.current = null; // the selected row's repo
    this.onRepo = false; // its header row is the selection
    this.tree = false;
    this.rows = [];
  }

  // ---- the repos ----------------------------------------------------------

  // The repos discovery found; ones that went are dropped.
  setRoots(roots) {
    const keep = new Set(roots);
    for (const root of [...this.repos.keys()]) if (!keep.has(root)) this.drop(root);
    for (const root of roots) {
      if (!this.repos.has(root)) this.repos.set(root, { root, rel: this.relOf(root), list: null, error: null });
    }
  }

  relOf(root) {
    const base = this.folder.endsWith("/") ? this.folder : `${this.folder}/`;
    return root.startsWith(base) ? root.slice(base.length) : root;
  }

  // (A selection in it moves to the row now where it was: relayout.)
  drop(root) {
    this.repos.delete(root);
    this.folded.delete(root);
  }

  // One repo's new status.
  put(root, status, where) {
    const repo = this.repos.get(root);
    if (!repo) return;
    repo.error = null;
    if (repo.list && repo.list.status?.scope === status.scope) repo.list.update(status, where);
    else {
      repo.list = new FileList(status, where);
      repo.list.rebuild(this.tree);
    }
  }

  fail(root, error) {
    const repo = this.repos.get(root);
    if (repo) repo.error = error;
  }

  // Repos with files, in path order: the ones the list shows.
  shown() {
    return [...this.repos.values()].filter((r) => r.list && r.list.files() > 0).sort((a, b) => a.rel.localeCompare(b.rel));
  }

  listOf(root) {
    return this.repos.get(root)?.list ?? null;
  }

  // Whether a view (the diff pane's file, a handoff) is one of these repos'.
  holds(view) {
    return Boolean(view && this.repos.has(view.root) && (view.on ?? null) === this.on);
  }

  // ---- rows -----------------------------------------------------------------

  // The rows again, after any repo changed: the selection stays on its row,
  // else (its repo went clean) goes to the row now where it was.
  relayout() {
    const at = this.selectedIndex();
    const had = this.current !== null;
    this.rebuild(this.tree);
    if (!had || this.row()) return;
    const files = (r) => r.kind === "file";
    const near = this.rows.slice(Math.max(0, at)).find(files) ?? this.rows.findLast(files);
    this.select(near ?? null);
  }

  rebuild(tree) {
    this.tree = tree;
    this.rows = [];
    for (const repo of this.shown()) {
      if (repo.list.tree !== tree) repo.list.rebuild(tree);
      const folded = this.folded.has(repo.root);
      this.rows.push({ kind: "repo", key: `r:${repo.rel}`, repo, collapsed: folded, depth: 0, ops: this.opsOf(repo), count: repo.list.files(), branch: repo.list.status?.branch ?? null });
      if (folded) continue;
      for (const r of repo.list.rows) this.rows.push(this.wrapRow(repo, r));
    }
  }

  wrapRow(repo, r) {
    return { ...r, key: `${repo.rel}|${r.key}`, repo, inner: r, depth: (r.depth ?? 0) + 1 };
  }

  // The ops a repo's header offers: those whose sections have files.
  opsOf(repo) {
    return ["stage", "unstage", "discard"].filter((op) => this.opSections(repo, op).length > 0);
  }

  // [{section, paths}] an op on the whole repo acts on.
  opSections(repo, op) {
    const ids = { stage: ["conflicts", "changes"], unstage: ["staged"], discard: ["changes"] }[op] ?? [];
    return (repo.list?.status?.sections ?? [])
      .filter((s) => ids.includes(s.id) && s.files.length)
      .map((s) => ({ section: s.id, paths: s.files.map((f) => f.path) }));
  }

  // (tabs.js and the list's `t` reset every list's folds this way.)
  set collapsed(_v) {
    for (const repo of this.repos.values()) if (repo.list) repo.list.collapsed = new Set();
  }

  get collapsed() {
    return new Set();
  }

  // ---- selection (the FileList interface) -------------------------------------

  selectedKey() {
    const repo = this.current ? this.repos.get(this.current) : null;
    if (!repo) return null;
    if (this.onRepo) return `r:${repo.rel}`;
    const inner = repo.list?.row();
    return inner ? `${repo.rel}|${inner.key}` : null;
  }

  select(row) {
    if (!row) {
      this.current = null;
      this.onRepo = false;
      return;
    }
    this.current = row.repo.root;
    this.onRepo = row.kind === "repo";
    if (!this.onRepo) row.repo.list.select(row.inner);
  }

  isSelected(row) {
    return row.key === this.selectedKey();
  }

  row() {
    const k = this.selectedKey();
    return k ? this.rows.find((r) => r.key === k) ?? null : null;
  }

  index(row) {
    return row ? this.rows.findIndex((r) => r.key === row.key) : -1;
  }

  selectedIndex() {
    const k = this.selectedKey();
    return k ? this.rows.findIndex((r) => r.key === k) : -1;
  }

  shownFile() {
    const row = this.row();
    return row?.kind === "file" ? row : this.rows.find((r) => r.kind === "file") ?? null;
  }

  selectIntoFolder() {
    const repo = this.current ? this.repos.get(this.current) : null;
    repo?.list?.selectIntoFolder();
  }

  step(delta) {
    const rows = this.rows.filter((r) => r.kind !== "header");
    if (!rows.length) return null;
    const at = this.selectedIndex() >= 0 ? rows.findIndex((r) => r.key === this.selectedKey()) : -1;
    if (at < 0) return rows[delta > 0 ? 0 : rows.length - 1];
    return rows[Math.min(rows.length - 1, Math.max(0, at + delta))];
  }

  edge(last) {
    const rows = this.rows.filter((r) => r.kind !== "header");
    return rows.length ? rows[last ? rows.length - 1 : 0] : null;
  }

  toggleFold(row) {
    if (row.kind === "repo") {
      if (this.folded.has(row.repo.root)) this.folded.delete(row.repo.root);
      else this.folded.add(row.repo.root);
    } else row.repo.list.toggleFold(row.inner);
    this.rebuild(this.tree);
  }

  // The row above `row` it sits in: its folder, else its repo.
  parent(row) {
    if (row.kind === "repo") return null;
    const inner = row.repo.list.tree ? row.repo.list.parent(row.inner) : null;
    return inner ? this.wrap(row.repo.root, inner) : this.rows.find((r) => r.kind === "repo" && r.repo === row.repo) ?? null;
  }

  // ---- what a row stands for ----------------------------------------------------

  // The selected row's repo's: what a commit, history, Enter's label go to.
  get where() {
    const repo = this.current ? this.repos.get(this.current) : null;
    return repo?.list?.where ?? { root: null, on: this.on, base: null };
  }

  // The selected row's repo's status ({scope, sections: []} without one).
  get status() {
    const repo = this.current ? this.repos.get(this.current) : null;
    return repo?.list?.status ?? { scope: this.scope, branch: null, base: null, sections: [] };
  }

  currentRepo() {
    return this.current ? this.repos.get(this.current) ?? null : null;
  }

  whereOf(row) {
    return row.repo.list.where;
  }

  viewFor(row, line = null) {
    return { ...row.repo.list.viewFor(row.inner, line), repo: shortName(row.repo.rel) };
  }

  filesOf(row) {
    if (row.kind === "repo") return (row.repo.list.status?.sections ?? []).flatMap((s) => s.files.map((f) => f.path));
    return row.repo.list.filesOf(row.inner);
  }

  files() {
    return this.shown().reduce((n, r) => n + r.list.files(), 0);
  }

  totals() {
    return lineTotals(this.shown().flatMap((r) => r.list.status?.sections ?? []));
  }

  // ---- finding rows ---------------------------------------------------------------

  // A repo's own row as a row of this list, unfolding its repo.
  wrap(root, inner) {
    const repo = this.repos.get(root);
    if (!repo || !inner) return null;
    if (this.folded.delete(root)) this.rebuild(this.tree);
    return this.rows.find((r) => r.key === `${repo.rel}|${inner.key}`) ?? null;
  }

  // A script's name for a row: "repo:<rel>", "<rel>|<what>" (what as
  // FileList.find takes it), or <what> in the first repo that has it.
  find(what) {
    if (what.startsWith("repo:")) return this.rows.find((r) => r.kind === "repo" && r.repo.rel === what.slice(5)) ?? null;
    const bar = what.indexOf("|");
    if (bar > 0) {
      const repo = this.shown().find((r) => r.rel === what.slice(0, bar));
      return repo ? this.wrap(repo.root, repo.list.find(what.slice(bar + 1))) : null;
    }
    for (const repo of this.shown()) {
      const inner = repo.list.find(what);
      if (inner) return this.wrap(repo.root, inner);
    }
    return null;
  }

  // A file row: in `root`'s repo, else the first repo that has it (a path
  // may also be "<rel>/<path>", relative to the workspace folder).
  findFile(path, section, root = null) {
    const repos = root ? [this.repos.get(root)].filter(Boolean) : this.shown();
    for (const repo of repos) {
      const inner = repo.list?.findFile(path, section);
      if (inner) return this.wrap(repo.root, inner);
    }
    if (!root) {
      const repo = this.shown().find((r) => path.startsWith(`${r.rel}/`));
      if (repo) return this.findFile(path.slice(repo.rel.length + 1), section, repo.root);
    }
    return null;
  }

  // J/K: every repo's files in the order the list shows them.
  stepFile(view, delta) {
    const order = this.shown().flatMap((repo) => fileOrder(repo.list.status, this.tree).map((r) => ({ root: repo.root, r })));
    const at = order.findIndex(({ root, r }) => root === view.root && r.file.path === view.path && r.section.id === view.section);
    const next = at >= 0 ? order[at + delta] : null;
    return next ? this.findFile(next.r.file.path, next.r.section.id, next.root) : null;
  }

  // ---- notes ----------------------------------------------------------------------

  // Every repo's notes, each with its repo: {_key, _root, _rel, label}.
  notes() {
    const repos = [...this.repos.values()].sort((a, b) => a.rel.localeCompare(b.rel));
    return repos.flatMap((repo) => {
      const k = notesKey(this.on, repo.root);
      return notesOf(k).map((n) => ({ ...n, _key: k, _root: repo.root, _rel: repo.rel, label: `${repo.rel}/${n.file}` }));
    });
  }

  // What sendNotes sends: each repo's notes, their files named from the
  // workspace folder (where the agent works).
  noteGroups() {
    return [...this.repos.values()]
      .map((repo) => ({ key: notesKey(this.on, repo.root), prefix: repo.rel }))
      .filter((g) => notesOf(g.key).length > 0);
  }
}

// ---- the folder's watch ---------------------------------------------------------------

// A watch batch, by repo: {all} when it names the folder itself, else
// {roots: [repos it changes], rediscover: a .git appeared or went outside
// the known repos}. Each repo's paths are filtered as its own watch would
// (modkit.js batchPaths: git's objects, logs and locks, its ignored folders).
export function routeBatch(folder, roots, batch) {
  const f = key(canonical(folder)).replace(/\/$/, "");
  const sorted = [...roots].map((r) => ({ root: r, k: key(canonical(r)) })).sort((a, b) => b.k.length - a.k.length);
  const byRoot = new Map();
  let rediscover = false;
  for (const path of batch ?? []) {
    const p = key(canonical(path));
    if (p === f || p === `${f}/`) return { all: true };
    const hit = sorted.find(({ k }) => p === k || p.startsWith(`${k}/`));
    if (hit) {
      if (!byRoot.has(hit.root)) byRoot.set(hit.root, []);
      byRoot.get(hit.root).push(path);
      if (p === hit.k) rediscover = true; // the repo's folder itself: gone, or new
    } else if (/\/\.git(\/|$)/.test(p)) rediscover = true;
  }
  const changed = [];
  for (const [root, paths] of byRoot) {
    const kept = batchPaths(root, paths);
    if (kept === "all" || kept.length) changed.push(root);
  }
  return { roots: changed, rediscover };
}

// Calls `changed(cx, {all} | {roots, rediscover})` when something that
// matters changes below the workspace folder, until `watcher.root` is
// something else. One watch for the folder (the app caps pending watches),
// stamped under the folder for the other gitview copies (followStamp: its
// paths are the {roots, rediscover} it saw). `roots()`: the known repos now.
export function watchWorkspace(watcher, folder, roots, cx, changed) {
  if (watcher.root === folder) return;
  watcher.root = folder;
  watcher.seen = changedAt(folder);
  cx.spawn(async (cx) => {
    try {
      while (watcher.root === folder) {
        const batch = await watchFolder(folder);
        const r = routeBatch(folder, roots(), batch);
        if (!r.all && !r.roots.length && !r.rediscover) continue;
        const wait = STAMP_MS - (Date.now() - changedAt(folder));
        if (wait > 0) await cx.sleep(wait);
        if (watcher.root !== folder) break;
        const at = Date.now();
        stampChanged(folder, at, r.all ? "all" : r);
        if (changed(cx, r.all ? "all" : r) !== false) watcher.seen = at;
      }
    } catch {
      if (watcher.root === folder) watcher.root = null;
    }
  });
}
