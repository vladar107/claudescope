#!/bin/sh
# The manifest's [[build]] hook: runs at `herdr plugin install` and again on
# every update, with no herdr runtime env. Records where the CLI is, then sets
# up the key bindings (install-keys.sh --build). Never fails an install.
CSH_BIN=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) || exit 0
# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$CSH_BIN/lib.sh"

[ -n "${HERDR_PLUGIN_CONFIG_DIR:-}" ] ||
  HERDR_PLUGIN_CONFIG_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/herdr/plugins/config/$CSH_PLUGIN_ID
export HERDR_PLUGIN_CONFIG_DIR

csh_record_cli
exec sh "$CSH_BIN/install-keys.sh" --build
