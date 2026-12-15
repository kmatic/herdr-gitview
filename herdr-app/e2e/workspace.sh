#!/usr/bin/env bash
# Workspace mode, as the person meets it: gitview opened from a folder that
# isn't a repo (a folder of repos and their worktrees) lists every repo
# below it with changes, and every action goes to the row's own repo.
#
# In a private app, a scratch folder with repos api and web, a worktree of
# api under worktrees/T-1/api, and a clean repo:
# - the list holds the three repos with changes (not the clean one), and a
#   click on a file of each shows that repo's diff;
# - stage on a file, and on a repo's header, stage in that repo only;
# - the commit row commits the selected file's repo only;
# - a change in the clean repo, and a new repo, show up from the folder's
#   watch;
# - Enter opens nvim on the file in its repo;
# - opened inside a repo, gitview is the single-repo list as before.
#
# Usage: herdr-app/e2e/workspace.sh [ARTIFACTS_DIR]
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh" "${1:-/tmp/gitview-workspace}"

W="$BASE/ws"
mkdir -p "$W"
W=$(cd "$W" && pwd -P) # the terminals report the real path (/private/tmp)
mini_repo "$W/api" a.txt '1\n' '2\n'
printf 'new\n' >"$W/api/new.txt"
mini_repo "$W/web" w.txt 'w\n' 'w2\n'
mini_repo "$W/clean" c.txt 'c\n' 'c\n'
git -C "$W/api" worktree add -q -b feat "$W/worktrees/T-1/api" 2>>"$LOG"
printf 'wt\n' >"$W/worktrees/T-1/api/a.txt"

staged() { git -C "$1" diff --cached --name-only | tr '\n' ' ' | sed 's/ $//'; }
subject() { git -C "$1" log -1 --format=%s; }
shows() { do_ "gitview.click:$1" && [ "$(view_of $TAB root)" = "$2" ] && [ "$(view_of $TAB path)" = "$3" ]; }

step "install, a space on the folder of repos, the Changes panel"
"$REPO/herdr-app/install.sh" >>"$LOG" 2>&1 || fail "install.sh"
TAB=$("$APP" do space.new --name ws --folder "$W" | tab_of)
expect panel_up "the Changes panel" 20
expect 'draws | grep -q "\"header\": \"worktree 4 files\""' "the list counts every repo's files: 4" 15

step "a file of each repo shows that repo's diff"
expect 'shows "api|a.txt" "$W/api" a.txt' "api's a.txt" 10
expect 'shows "web|w.txt" "$W/web" w.txt' "web's w.txt" 10
expect 'shows "worktrees/T-1/api|a.txt" "$W/worktrees/T-1/api" a.txt' "the worktree's a.txt (same name as api's, its own repo)" 10
[ "$(view_of $TAB repo)" = "T-1/api" ] && ok "the diff pane's view names the repo" || fail "view repo: $(view_of $TAB repo)"
do_ "gitview.click:clean|c.txt"
sleep 0.5
[ "$(view_of $TAB root)" != "$W/clean" ] && ok "the clean repo isn't listed" || fail "the clean repo is listed"
shot ws-list

step "stage: a file, then a whole repo from its header"
do_ "gitview.button:stage:web|w.txt"
expect '[ "$(staged "$W/web")" = w.txt ]' "web's w.txt staged" 10
[ -z "$(staged "$W/api")" ] && [ -z "$(staged "$W/worktrees/T-1/api")" ] && ok "nothing staged in api or the worktree" || fail "staged elsewhere: api '$(staged "$W/api")', worktree '$(staged "$W/worktrees/T-1/api")'"
do_ "gitview.button:stage:repo:api"
expect '[ "$(staged "$W/api")" = "a.txt new.txt" ]' "api's header stages both of api's files" 10
[ -z "$(staged "$W/worktrees/T-1/api")" ] && ok "the worktree untouched" || fail "worktree staged: $(staged "$W/worktrees/T-1/api")"

step "commit: the selected file's repo only"
do_ "gitview.click:web|w.txt"
do_ "gitview.commit:web change"
expect '[ "$(subject "$W/web")" = "web change" ]' "committed in web" 15
[ "$(subject "$W/api")" = init ] && [ "$(staged "$W/api")" = "a.txt new.txt" ] && ok "api not committed, still staged" || fail "api: $(subject "$W/api") / $(staged "$W/api")"
expect 'draws | grep -q "\"header\": \"worktree 3 files\""' "web went clean: 3 files left" 10

step "the folder's watch: a change in the clean repo, a new repo"
printf 'c2\n' >"$W/clean/c.txt"
expect 'shows "clean|c.txt" "$W/clean" c.txt' "the clean repo's change shows" 10
mini_repo "$W/fresh" f.txt 'f\n' 'f2\n'
expect 'shows "fresh|f.txt" "$W/fresh" f.txt' "a new repo shows" 15

step "Enter: nvim on the file, in its repo"
do_ "gitview.click:worktrees/T-1/api|a.txt"
do_ gitview.key:enter
expect '[ -n "$(terms | awk '"'"'$2=="nvim"'"'"')" ]' "nvim runs in a new pane" 20
NVIM=$(terms | awk '$2=="nvim"{print $1}')
nvim_file() { local b; b=$(nvim_buf "$NVIM"); case $b in /*) echo "$b" ;; *) echo "$(hc get "$NVIM" --json | python3 -c 'import json,sys; print(json.load(sys.stdin).get("cwd",""))')/$b" ;; esac; }
expect '[ "$(nvim_file)" = "$W/worktrees/T-1/api/a.txt" ]' "on the worktree's a.txt (not api's)" 10
shot ws-nvim

step "inside a repo: the single-repo list as before"
TAB2=$("$APP" do space.new --name api --folder "$W/web" | tab_of)
expect panel_up "the Changes panel there" 20
printf 'w3\n' >"$W/web/w.txt"
expect 'do_ gitview.click:w.txt && [ "$(view_of $TAB2 root)" = "$W/web" ] && [ "$(view_of $TAB2 repo)" = null ]' "web's own list: w.txt, no repo label" 15
shot single-repo
passed
