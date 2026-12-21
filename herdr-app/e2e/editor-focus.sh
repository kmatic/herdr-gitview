#!/usr/bin/env bash
# The keys come back when the editor Enter opened quits, in cmd-g's tab
# (where the diff pane stays beside the editor): the app's focus falls back
# to the pane the editor left, but sends that copy no "focus" (only pane.go
# and a closed popup do), so it must take the keyboard itself.
#
# - a popup over the diff pane (the keys card) keeps the keys, though the
#   app's focus stays on the pane under it; closed, they come back;
# - Enter in the diff pane (it holds the keys), :qa in nvim: the diff pane
#   holds the keys again, its cursor line on;
# - Enter in the list (it holds the keys), :qa: wherever the app's focus
#   lands holds the keys (one focus shows, not none);
# - leaving the tab and coming back: the same.
#
# Usage: herdr-app/e2e/editor-focus.sh [ARTIFACTS_DIR]
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh" "${1:-/tmp/gitview-editor-focus}"

R="$BASE/repo"
mini_repo "$R" a.txt '1\n2\n3\n4\n5\n6\n' '1\n2\nthree\n4\n5\n6\n'
R=$(cd "$R" && pwd -P)
GVCONF="$XDG_CONFIG_HOME/herdr/plugins/config/chmarax.gitview"
mkdir -p "$GVCONF" && printf 'editor = ["nvim"]\n' >"$GVCONF/config.toml"

nvim_up() { [ -n "$(terms | awk '$2=="nvim"')" ]; }
ed_sock() { shared "s.get('gitview.editors',{}).get('$OWN',{}).get('sock') or ''"; }
ed_nv() { nvim --headless --server "$(ed_sock)" "$@" 2>/dev/null; }
# The last draw of a copy ("pane" or "list") in cmd-g's tab: a field. A
# copy draws a line per change and writes its trace once a second, so a
# check after an action settles first (else it reads the draw before).
last_drew() { draws | python3 -c '
import json, sys
mod, tab, field = sys.argv[1:4]
val = ""
for l in sys.stdin:
    d = json.loads(l)
    if d.get("mod") == mod and d.get("tab") == tab:
        val = d.get(field)
print(json.dumps(val))' "$1" "$OWN" "$2"; }
settle() { sleep 1.5; }
diff_has_keys() { [ "$(last_drew pane focused)" = true ] && [ "$(last_drew pane ring)" = true ]; }
list_has_keys() { [ "$(last_drew list focused)" = true ]; }
someone_has_keys() { diff_has_keys || list_has_keys; }
pane_id() { mod_panes | awk -v t="$OWN" -v m="$1" '$1==t && $3==m {print $2}'; }
quit_nvim() {
  expect 'nvim_up && [ "$(ed_nv --remote-expr 1)" = 1 ]' "nvim runs and answers" 15
  ed_nv --remote-send '<esc>:qa<cr>' >/dev/null
  expect '! nvim_up' ":qa: nvim quits" 15
  settle
}

step "install, a space on the repo, cmd-g's tab"
"$REPO/herdr-app/install.sh" >>"$LOG" 2>&1 || fail "install.sh"
"$APP" do space.new --name r --folder "$R" >>"$LOG"
do_ mod.open --name gitview-tab
expect '[ "$(tab_active)" = gitview ]' "cmd-g's tab" 15
OWN=$(tab_id)
expect '[ -n "$(pane_id gitview-diff)" ] && [ "$(view_of $OWN path)" = a.txt ]' "its diff pane on a.txt" 15

step "a popup over the diff pane keeps the keys (the app's focus stays on the pane under it)"
do_ pane.focus --pane "$(pane_id gitview)"
do_ pane.go --direction left
settle
expect diff_has_keys "pane.go: the diff pane holds the keys" 5
arrived() { cat "$TRD"/*.jsonl | grep -c '"focus":"arrived"' || true; }
A0=$(arrived)
do_ gitview-diff.key:?
expect 'overlay_open gitview-keys' "? opens the keys card" 5
settle
[ "$(arrived)" = "$A0" ] && [ "$(last_drew pane focused)" = false ] && ok "the diff pane leaves the keys to the card" || fail "the diff pane took the keys back ($(arrived) arrivals, focused $(last_drew pane focused))"
do_ overlay.close # what Esc runs
expect '! overlay_open gitview-keys' "Esc closes it" 5
settle
expect diff_has_keys "the diff pane holds the keys again" 5

step "Enter in the diff pane, then :qa: the diff pane has the keys again"
do_ pane.focus --pane "$(pane_id gitview)"
do_ pane.go --direction left
settle
expect diff_has_keys "pane.go: the diff pane holds the keys" 5
do_ gitview-diff.key:enter
quit_nvim
expect diff_has_keys "back from nvim: the diff pane holds the keys (cursor line on)" 5
shot ef-diff-back 1

step "Enter in the list, then :qa: one of gitview's panes has the keys"
do_ pane.focus --pane "$(pane_id gitview-diff)"
do_ pane.go --direction right
settle
expect list_has_keys "pane.go: the list holds the keys" 5
do_ gitview.key:enter
quit_nvim
expect someone_has_keys "back from nvim: the keys are on the list or the diff pane" 5
expect 'focus_check >/dev/null' "and one focus shows" 5

step "another tab and back: the keys come back too"
do_ pane.focus --pane "$(pane_id gitview)"
do_ pane.go --direction left
settle
expect diff_has_keys "the diff pane holds the keys" 5
do_ tab.select --index 1
expect '[ "$(tab_active)" != gitview ]' "on the first tab" 5
sleep 1 # a moment there, as a person would
do_ tab.select --index 2
expect '[ "$(tab_active)" = gitview ]' "back on cmd-g's tab" 5
settle
expect someone_has_keys "the keys are on gitview again" 5
passed
