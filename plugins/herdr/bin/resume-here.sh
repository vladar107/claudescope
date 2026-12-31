#!/bin/sh
# Runs in a tab that the search popup of another machine opened here.
CSH_BIN=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) || exit 1
# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$CSH_BIN/lib.sh"

CSH_PRINT_TOASTS=1
stop() {
  csh_wait_close
  exit 0
}

csh_init || stop
trap csh_cleanup EXIT
trap 'exit 130' INT TERM HUP

here=$(csh_local_machine)
if [ -z "$here" ] || [ "$here" != "${CSH_MACHINE:-}" ]; then
  csh_toast "This session belongs to another machine than this one. Nothing was resumed."
  stop
fi

csh_loading
# `live` never starts Claudescope, and one that `session` has just started can still
# answer from the times before it stopped. So only a yes counts then.
"$CSH_CLI" live --json >/dev/null 2>&1
was_up=$?
"$CSH_CLI" session --tail 1 --json -- "$CSH_SESSION" >/dev/null 2>&1
live=$("$CSH_CLI" live --json 2>/dev/null)
live_rc=$?
csh_loaded
csh_save_live "$live"
if [ "$CSH_MODE" != fork ] && ! csh_is_live "$CSH_SESSION" && [ "$was_up$live_rc" != 00 ]; then
  csh_confirm "Claudescope cannot tell whether this session is live. If it is, resuming adds a second writer. Resume anyway?" || exit 0
fi

csh_resume "$CSH_SESSION" "$CSH_MODE" "$HERDR_PANE_ID" here
rc=$?
[ "$rc" -ne 1 ] || stop
