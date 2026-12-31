# shellcheck shell=sh

umask 077

CSH_PLUGIN_ID=${HERDR_PLUGIN_ID:-claudescope}
CSH_HERDR=${HERDR_BIN_PATH:-herdr}

# shellcheck disable=SC2016 # a jq program, not shell
CSH_JQ_DEFS='
def clean: tostring | gsub("\\p{Cc}"; " ");
def pad($n): (. + (" " * $n))[0:$n];
def lpad($n): ((" " * $n) + .)[-$n:];
def money: if type != "number" then "" else
  (. * 100 | round) as $c
  | "$" + (($c / 100) | floor | tostring) + "." + ((($c % 100) + 100) | tostring | .[1:]) end;
def tok: if type != "number" then "" elif . >= 1000000 then ((. / 100000 | round) / 10 | tostring) + "M"
  elif . >= 1000 then ((. / 100 | round) / 10 | tostring) + "k" else tostring end;
def day: (. // "") | tostring | .[0:10];
def remote($here): if $here == "" or (.machineId | type) != "string" or .machineId == $here then ""
  else (.machineName // "" | clean) as $n
    | if $n == "" or $n == .machineId then .machineId[0:8] | clean else $n end end;
'

csh_toast() {
  [ -z "${CSH_PRINT_TOASTS:-}" ] || printf '%s\n' "$1" | tr -d '\000-\011\013-\037\177'
  "$CSH_HERDR" notification show claudescope --body "$(printf '%s' "$1" | tr -d '\000-\037\177')" >/dev/null 2>&1 || :
}

csh_expand_home() {
  case $1 in
    \~) printf '%s\n' "$HOME" ;;
    \~/*) printf '%s/%s\n' "$HOME" "${1#\~/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

csh_env_value() {
  [ -r "$2" ] || return 1
  cev_v=$(sed -n "s/^[[:space:]]*\\(export[[:space:]][[:space:]]*\\)\\{0,1\\}$1[[:space:]]*=[[:space:]]*//p" "$2" |
    tail -n 1 |
    sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\\(.*\\)'\$/\\1/")
  [ -n "$cev_v" ] || return 1
  csh_expand_home "$cev_v"
}

csh_env_file() {
  printf '%s/.env\n' "${HERDR_PLUGIN_CONFIG_DIR:-$HOME/.config/herdr/plugins/config/$CSH_PLUGIN_ID}"
}

csh_try_dir() {
  [ -n "$1" ] && [ -f "$1/claudescope" ] && [ -x "$1/claudescope" ] && printf '%s/claudescope\n' "$1"
}

csh_derived_state_dir() {
  printf '%s/herdr/plugins/%s\n' "${XDG_STATE_HOME:-$HOME/.local/state}" "$CSH_PLUGIN_ID"
}

csh_recorded_cli() {
  [ -z "${CSH_SKIP_RECORD:-}" ] || return 1
  for crc_dir in ${HERDR_PLUGIN_STATE_DIR:+"$HERDR_PLUGIN_STATE_DIR"} "$(csh_derived_state_dir)"; do
    crc_v=
    [ -r "$crc_dir/cli-path" ] || continue
    IFS= read -r crc_v <"$crc_dir/cli-path" || [ -n "$crc_v" ] || continue
    case $crc_v in /*) ;; *) continue ;; esac
    if [ -f "$crc_v" ] && [ -x "$crc_v" ]; then
      printf '%s\n' "$crc_v"
      return 0
    fi
  done
  return 1
}

csh_npm_bin() {
  command -v npm >/dev/null 2>&1 || return 1
  cnb_v=$(npm config get prefix 2>/dev/null) && [ -n "$cnb_v" ] && printf '%s/bin\n' "$cnb_v"
}

csh_find_cli() {
  if cfc_v=$(csh_env_value CLAUDESCOPE_BIN "$(csh_env_file)"); then
    if [ -f "$cfc_v" ] && [ -x "$cfc_v" ]; then
      printf '%s\n' "$cfc_v"
      return 0
    fi
    return 1
  fi
  if cfc_v=$(command -v claudescope 2>/dev/null) && [ -n "$cfc_v" ]; then
    printf '%s\n' "$cfc_v"
    return 0
  fi
  { [ -n "${FNM_DIR:-}" ] && csh_try_dir "$FNM_DIR/aliases/default/bin"; } ||
    csh_try_dir "${XDG_DATA_HOME:-$HOME/.local/share}/fnm/aliases/default/bin" ||
    csh_try_dir "$HOME/.local/share/fnm/aliases/default/bin" ||
    csh_try_dir "$HOME/Library/Application Support/fnm/aliases/default/bin" ||
    csh_recorded_cli ||
    csh_try_dir "$(csh_npm_bin)" ||
    csh_try_dir "$HOME/.npm-global/bin" ||
    csh_try_dir "$HOME/.volta/bin" ||
    csh_try_dir /opt/homebrew/bin ||
    csh_try_dir /usr/local/bin ||
    csh_try_dir /home/linuxbrew/.linuxbrew/bin ||
    csh_try_dir "$HOME/.nix-profile/bin" ||
    csh_try_dir "/etc/profiles/per-user/${USER:-}/bin" ||
    csh_try_dir /run/current-system/sw/bin
}

csh_record_cli() {
  crec_state=$(csh_derived_state_dir)
  crec_file=$crec_state/cli-path
  crec_v=$(
    CSH_SKIP_RECORD=1
    csh_find_cli
  ) || crec_v=
  case $crec_v in
    */fnm_multishells/*/bin/claudescope)
      crec_t=$(readlink -- "${crec_v%/bin/claudescope}" 2>/dev/null) || crec_t=
      case $crec_t in
        /*) crec_v=$crec_t/bin/claudescope ;;
      esac
      ;;
  esac
  case $crec_v in
    *[[:cntrl:]]* | [!/]*) crec_v= ;;
  esac
  if [ -z "$crec_v" ] || [ ! -f "$crec_v" ] || [ ! -x "$crec_v" ]; then
    rm -f "$crec_file"
    printf 'claudescope CLI not found; actions will search for it (or set CLAUDESCOPE_BIN in %s)\n' "$(csh_env_file)"
    return 0
  fi
  if mkdir -p "$crec_state" && printf '%s\n' "$crec_v" >"$crec_file.tmp" && mv -f "$crec_file.tmp" "$crec_file"; then
    printf 'claudescope CLI: %s\n' "$crec_v"
  else
    rm -f "$crec_file.tmp"
    printf 'claudescope CLI: could not record %s in %s\n' "$crec_v" "$crec_state"
  fi
  return 0
}

csh_init() {
  if ! CSH_CLI=$(csh_find_cli); then
    csh_toast "claudescope CLI not found. Set CLAUDESCOPE_BIN=/path/to/claudescope in $(csh_env_file)"
    return 1
  fi
  PATH="$(dirname -- "$CSH_CLI"):$PATH"
  if ci_home=$(csh_env_value CLAUDESCOPE_HOME "$(csh_env_file)"); then
    CLAUDESCOPE_HOME=$ci_home
    export CLAUDESCOPE_HOME
  fi
  export PATH CSH_CLI
  if ! command -v jq >/dev/null 2>&1; then
    csh_toast "The claudescope herdr plugin needs jq. Install it (brew install jq / apt install jq) and retry."
    return 1
  fi
  CSH_TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudescope-herdr.XXXXXX") || {
    csh_toast "claudescope plugin: could not create a temp dir"
    return 1
  }
  export CSH_TMP
}

csh_cleanup() {
  [ -n "${CSH_TMP:-}" ] && rm -rf "$CSH_TMP"
}

csh_source_pane() {
  if [ -n "${CSH_SRC_PANE:-}" ]; then
    printf '%s\n' "$CSH_SRC_PANE"
  elif [ -n "${HERDR_PANE_ID:-}" ]; then
    printf '%s\n' "$HERDR_PANE_ID"
  elif [ -n "${HERDR_PLUGIN_CONTEXT_JSON:-}" ] && command -v jq >/dev/null 2>&1; then
    printf '%s' "$HERDR_PLUGIN_CONTEXT_JSON" | jq -r '.focused_pane_id // empty | strings' 2>/dev/null
  fi
}

# shellcheck disable=SC2034 # read by the entry scripts
csh_pane_info() {
  CSH_PANE_SESSION=
  CSH_PANE_CWD=
  if [ -n "$1" ]; then
    cpi_json=$("$CSH_HERDR" pane get "$1" 2>/dev/null) || cpi_json=
    if [ -n "$cpi_json" ]; then
      CSH_PANE_SESSION=$(printf '%s' "$cpi_json" | jq -r '.result.pane.agent_session.value // empty | strings' 2>/dev/null)
      CSH_PANE_CWD=$(printf '%s' "$cpi_json" | jq -r '.result.pane.foreground_cwd // .result.pane.cwd // empty | strings' 2>/dev/null)
    fi
  fi
  if [ -z "$CSH_PANE_CWD" ] && [ -n "${HERDR_PLUGIN_CONTEXT_JSON:-}" ]; then
    CSH_PANE_CWD=$(printf '%s' "$HERDR_PLUGIN_CONTEXT_JSON" | jq -r '.focused_pane_cwd // empty | strings' 2>/dev/null)
  fi
  :
}

csh_live_report() {
  case $1 in
    0) cat "$2" ;;
    3)
      csh_toast "starting claudescope…"
      printf '%s\n' '{"sessions":[]}'
      ;;
    4)
      csh_toast "claudescope is not responding (if it stays that way: claudescope restart)"
      return 1
      ;;
    *) printf '%s\n' '{"sessions":[]}' ;;
  esac
}

csh_live_json() {
  "$CSH_CLI" live --json >"$CSH_TMP/live.out" 2>/dev/null
  csh_live_report $? "$CSH_TMP/live.out"
}

csh_resolve_run() {
  crr_sid=$1 crr_cwd=$2
  if [ -z "$crr_sid" ] && [ -z "$crr_cwd" ]; then
    printf '%s\n' '{"match":"none","project":null,"sessions":[]}'
    return 0
  fi
  set -- resolve --json
  [ -n "$crr_sid" ] && set -- "$@" "--session=$crr_sid"
  [ -n "$crr_cwd" ] && set -- "$@" "--cwd=$crr_cwd"
  "$CSH_CLI" "$@"
}

csh_resolve_report() {
  if [ "$1" -ne 0 ]; then
    if grep -q 'Unknown command' "$3"; then
      csh_toast "This claudescope is too old for the herdr plugin. Upgrade it: claudescope update"
    else
      csh_toast "claudescope resolve failed: $(head -n 1 "$3" | jq -Rr "$CSH_JQ_DEFS clean" 2>/dev/null)"
    fi
    return 1
  fi
  cat "$2"
}

csh_resolve() {
  csh_resolve_run "$1" "$2" >"$CSH_TMP/resolve.out" 2>"$CSH_TMP/resolve.err"
  csh_resolve_report $? "$CSH_TMP/resolve.out" "$CSH_TMP/resolve.err"
}

# shellcheck disable=SC2034 # read by the entry scripts
csh_live_and_resolve() {
  clr_sid=$1 clr_cwd=$2
  "$CSH_CLI" live --json >"$CSH_TMP/live.out" 2>/dev/null &
  clr_live_pid=$!
  csh_resolve_run "$clr_sid" "$clr_cwd" >"$CSH_TMP/resolve.out" 2>"$CSH_TMP/resolve.err" &
  clr_res_pid=$!
  wait "$clr_live_pid"
  clr_live_rc=$?
  wait "$clr_res_pid"
  clr_res_rc=$?
  CSH_LIVE=$(csh_live_report "$clr_live_rc" "$CSH_TMP/live.out") || return 1
  CSH_RESOLVE=$(csh_resolve_report "$clr_res_rc" "$CSH_TMP/resolve.out" "$CSH_TMP/resolve.err") || return 1
}

csh_loading() {
  printf '  loading…'
}
csh_loaded() {
  if [ -t 1 ]; then printf '\r\033[2K'; else printf '\n'; fi
}

csh_url() {
  cu_home=$(csh_expand_home "${CLAUDESCOPE_HOME:-$HOME/.claudescope}")
  cu_port=$(jq -r '.port | select(type == "number" and . == floor and . >= 1 and . <= 65535)' \
    "$cu_home/daemon.json" 2>/dev/null) || return 1
  [ -n "$cu_port" ] || return 1
  if [ -n "${1:-}" ]; then
    printf 'http://127.0.0.1:%s/sessions/%s\n' "$cu_port" "$(jq -rn --arg id "$1" '$id | @uri')"
  else
    printf 'http://127.0.0.1:%s\n' "$cu_port"
  fi
}

csh_local_machine() {
  jq -r '.id | strings' "$(csh_expand_home "${CLAUDESCOPE_HOME:-$HOME/.claudescope}")/machine.json" 2>/dev/null || :
}

csh_open_session() {
  if ! "$CSH_CLI" open "--session=$1" >/dev/null 2>&1; then
    csh_toast "claudescope could not open session $1"
    return 1
  fi
  cos_url=$(csh_url "$1") || cos_url=
  csh_toast "${3:-}$2${cos_url:+ — $cos_url}"
}

csh_is_live() {
  [ -r "$CSH_TMP/live.json" ] && jq -e --arg id "$1" 'index([$id]) != null' "$CSH_TMP/live.json" >/dev/null 2>&1
}

csh_save_live() {
  printf '%s' "$1" | jq '[.sessions[]?.meta.id | strings]' >"$CSH_TMP/live.json" 2>/dev/null ||
    printf '[]\n' >"$CSH_TMP/live.json"
}

# shellcheck disable=SC2016 # a jq program, not shell
CSH_JQ_ROW='
  ($l[0] // [] | map({(.): true}) | add // {}) as $live
  | def row($id; $title): [($id | clean), (if $live[$id] then "●" else " " end),
      (.connectorId // "" | clean | pad(12)), (.endedAt | day | pad(10)),
      (.totalCostUsd | money | lpad(8)),
      (remote($here) | if . == "" then "" else "on \(if length > 16 then .[0:15] + "…" else . end) · " end) + $title] | join("\t");'

csh_rows_sessions() {
  [ -r "$CSH_TMP/live.json" ] || printf '[]\n' >"$CSH_TMP/live.json"
  jq -r --arg here "$(csh_local_machine)" --slurpfile l "$CSH_TMP/live.json" "$CSH_JQ_DEFS $CSH_JQ_ROW"'
    .[]? | row(.id; (.title // "" | clean))'
}

csh_rows_search() {
  [ -r "$CSH_TMP/live.json" ] || printf '[]\n' >"$CSH_TMP/live.json"
  jq -r --arg here "$(csh_local_machine)" --slurpfile l "$CSH_TMP/live.json" "$CSH_JQ_DEFS $CSH_JQ_ROW"'
    reduce (.sessions // [])[] as $h ({seen: {}, out: []};
      if .seen[$h.sessionId] then . else .seen[$h.sessionId] = true | .out += [$h] end)
    | .out[] | row(.sessionId; ((.title // "" | clean) + "  · " + (.snippet // "" | clean | .[0:160])))'
}

csh_scope() {
  if [ -n "${CSH_PROJECT:-}" ] && [ "$(cat "$CSH_TMP/scope" 2>/dev/null)" != all ]; then
    printf 'project\n'
  else
    printf 'all\n'
  fi
}

csh_rows() {
  if [ "$(csh_scope)" = project ]; then
    set -- "$1" "--project=$CSH_PROJECT"
  fi
  case $1 in
    *[![:space:]]*)
      cr_q=$1
      shift
      "$CSH_CLI" search "$@" --json -- "$cr_q" 2>/dev/null | csh_rows_search
      ;;
    *)
      shift
      "$CSH_CLI" sessions "$@" --limit 100 --json 2>/dev/null | csh_rows_sessions
      ;;
  esac
}

csh_preview() {
  [ -n "$1" ] || return 0
  "$CSH_CLI" session --tail 8 -- "$1" 2>&1 | jq -Rr 'gsub("[^\\P{Cc}\t]"; "")'
}

csh_confirm() {
  printf '%s [y/N] ' "$1"
  IFS= read -r cc_ans || cc_ans=
  case $cc_ans in y | Y | yes | YES) return 0 ;; *) return 1 ;; esac
}

# Sets CSH_PROFILE to the id of the herdr machine called $1, or of the one the user picks.
# Returns 2 when the user goes back.
csh_pick_machine() {
  "$CSH_HERDR" machine list --json 2>/dev/null |
    jq -r "$CSH_JQ_DEFS"' .[] | select(.enabled and (.id | type) == "string")
      | [.id, (.label // "" | clean), "(\(.target // "" | clean))"] | join("\t")' >"$CSH_TMP/machines.tsv" 2>/dev/null
  if [ ! -s "$CSH_TMP/machines.tsv" ]; then
    csh_toast "This session belongs to $1, and herdr has no enabled machine to reach it. Add it with herdr machine add <ssh-target>, or enable it with herdr machine enable <id>"
    return 1
  fi
  CSH_PROFILE=$(jq -Rrs --arg name "$1" '[split("\n")[] | split("\t")
    | select(length > 1 and (.[1] | ascii_downcase) == ($name | ascii_downcase)) | .[0]]
    | if length == 1 then .[0] else empty end' "$CSH_TMP/machines.tsv")
  [ -z "$CSH_PROFILE" ] || return 0
  printf '\nThis session belongs to %s. Which herdr machine is that?\n\n' "$1"
  csh_print_rows "$CSH_TMP/machines.tsv" 99
  printf '\nTo skip this question, give one machine in herdr the label %s.\nNumber, or Enter to go back: ' "$1"
  IFS= read -r cpm_ans || return 2
  cpm_line=$(csh_row_at "$CSH_TMP/machines.tsv" "$cpm_ans" 2>/dev/null) || return 2
  CSH_PROFILE=$(csh_row_id "$cpm_line")
}

csh_open_resume_pane() {
  "$CSH_HERDR" --machine "$CSH_PROFILE" plugin pane open --plugin "$CSH_PLUGIN_ID" --entrypoint resume \
    --placement tab --focus --env "CSH_SESSION=$1" --env "CSH_MODE=$2" --env "CSH_MACHINE=$3" \
    >"$CSH_TMP/remote.out" 2>"$CSH_TMP/remote.err"
}

csh_remote_code() {
  jq -r '.error.code // empty | strings' "$CSH_TMP/remote.err" 2>/dev/null
}

csh_remote_reason() {
  { jq -r '.error.message | strings' "$CSH_TMP/remote.err" 2>/dev/null ||
    sed -n 's/^Error: Custom { kind: [A-Za-z]*, error: "\(.*\)" }$/\1/; 1p' "$CSH_TMP/remote.err"; } |
    jq -Rrs "$CSH_JQ_DEFS"' rtrimstr("\n") | clean | .[0:200]'
}

csh_open_there() {
  csh_pick_machine "$4" || return
  printf '\nConnecting to %s…\n' "$4"
  # Changes nothing there, so a failure here means that nothing was opened.
  if ! "$CSH_HERDR" --machine "$CSH_PROFILE" plugin list --json >/dev/null 2>"$CSH_TMP/remote.err"; then
    csh_toast "Could not reach $4: $(csh_remote_reason)"
    return 1
  fi
  if ! csh_open_resume_pane "$1" "$2" "$3"; then
    if [ "$(csh_remote_code)" = no_active_workspace ]; then
      "$CSH_HERDR" --machine "$CSH_PROFILE" workspace create --focus >/dev/null 2>&1
      csh_open_resume_pane "$1" "$2" "$3"
    fi
  fi
  crt_tab=$(jq -r '.result.plugin_pane.pane.tab_id // empty | strings' "$CSH_TMP/remote.out" 2>/dev/null)
  if [ -z "$crt_tab" ]; then
    case $(csh_remote_code) in
      plugin_not_found) csh_toast "herdr on $4 does not have the Claudescope plugin" ;;
      plugin_disabled) csh_toast "The Claudescope plugin is disabled in herdr on $4" ;;
      plugin_pane_not_found) csh_toast "The Claudescope plugin on $4 is too old. Update it there: herdr plugin update" ;;
      '') csh_toast "The connection to $4 failed, but the session may have been opened there: $(csh_remote_reason)" ;;
      *) csh_toast "herdr on $4 could not open the session: $(csh_remote_reason)" ;;
    esac
    return 1
  fi
  # --focus alone leaves a client that has viewed that machine before on its old tab.
  "$CSH_HERDR" --machine "$CSH_PROFILE" tab focus "$crt_tab" >/dev/null 2>&1 || :
  csh_toast "Opened on $4. Select that machine in the sidebar to continue."
}

csh_resume_there() {
  # herdr shows no notifications by default, so the popup has to say it too.
  CSH_PRINT_TOASTS=1
  csh_open_there "$@"
  crt_rc=$?
  CSH_PRINT_TOASTS=
  case $crt_rc in
    0) csh_wait_close ;;
    1) csh_wait_close "go back" ;;
  esac
  return "$crt_rc"
}

# Returns 2 when the user declines. With "here" as $4 it never goes to another machine.
csh_resume() {
  if ! crs_json=$("$CSH_CLI" session --tail 1 --json -- "$1" 2>/dev/null); then
    csh_toast "claudescope could not load session $1"
    return 1
  fi
  printf '%s' "$crs_json" >"$CSH_TMP/session.json"
  crs_agent=$(jq -r "$CSH_JQ_DEFS"' .meta.connectorId // "this agent" | clean' "$CSH_TMP/session.json")
  crs_cwd=$(jq -r '.resume.cwd // empty | strings' "$CSH_TMP/session.json")
  if [ "$2" = fork ]; then
    crs_cmd=$(jq -r '.resume.forkCommand // empty | strings' "$CSH_TMP/session.json")
  else
    crs_cmd=$(jq -r '.resume.resumeCommand // empty | strings' "$CSH_TMP/session.json")
  fi
  if [ -z "$crs_cwd" ] || ! jq -e '.resume.resumeCommand | strings' "$CSH_TMP/session.json" >/dev/null 2>&1; then
    crs_machine=$(jq -r --arg here "$(csh_local_machine)" "$CSH_JQ_DEFS"' .meta | remote($here)' "$CSH_TMP/session.json")
    if [ -n "$crs_machine" ] && [ "${4:-}" != here ]; then
      csh_resume_there "$1" "$2" "$(jq -r .meta.machineId "$CSH_TMP/session.json")" "$crs_machine"
      return
    fi
    csh_toast "No resume command for this $crs_agent session"
    return 1
  fi
  if [ -z "$crs_cmd" ]; then
    csh_toast "$crs_agent has no fork command; Enter resumes the session instead"
    return 1
  fi
  # herdr types into a shell where control characters can edit the command line.
  case $crs_cmd$crs_cwd in
    *[[:cntrl:]]*)
      csh_toast "The $crs_agent resume command or folder contains control characters; not running it"
      return 1
      ;;
  esac
  if [ ! -d "$crs_cwd" ]; then
    csh_toast "The session's folder no longer exists: $(printf '%s' "$crs_cwd" | jq -Rr "$CSH_JQ_DEFS clean")"
    return 1
  fi
  if [ "$2" != fork ] && csh_is_live "$1"; then
    csh_confirm "This session is live: an agent may still be writing to it, and resuming adds a second writer. Resume anyway?" ||
      return 2
  fi
  crs_new=$("$CSH_HERDR" pane split "$3" --direction right --cwd "$crs_cwd" --focus 2>/dev/null |
    jq -r '.result.pane.pane_id // empty | strings' 2>/dev/null)
  if [ -z "$crs_new" ]; then
    csh_toast "herdr could not split the pane"
    return 1
  fi
  if ! "$CSH_HERDR" pane run "$crs_new" "$crs_cmd" >/dev/null 2>&1; then
    csh_toast "herdr could not run the resume command"
    return 1
  fi
}

csh_date_ago() {
  jq -nr --argjson n "$1" \
    'now | localtime | .[3] = 12 | .[4] = 0 | .[5] = 0 | mktime - ($n * 86400) | strftime("%Y-%m-%d")'
}

csh_read_key() {
  if [ -t 0 ]; then
    crk_old=$(stty -g)
    stty -icanon -echo min 1 time 0
    crk_key=$(dd bs=1 count=1 2>/dev/null; printf x)
    stty "$crk_old"
    crk_key=${crk_key%x}
    [ -n "$crk_key" ] || crk_key=q
    crk_key=$(printf '%s' "$crk_key" | tr -d '\n')
  else
    IFS= read -r crk_key || crk_key=q
  fi
  printf '%s\n' "$crk_key"
}

csh_wait_close() {
  printf '\n  press any key to %s' "${1:-close}"
  csh_read_key >/dev/null
}

CSH_TAB=$(printf '\t')

csh_print_rows() {
  cpr_n=0
  while IFS= read -r cpr_line; do
    cpr_n=$((cpr_n + 1))
    [ "$cpr_n" -le "$2" ] || continue
    printf '%3d  %s\n' "$cpr_n" "$(printf '%s' "$cpr_line" | cut -f 2- | tr '\t' ' ')"
  done <"$1"
  if [ "$cpr_n" -eq 0 ]; then
    printf '     No sessions match.\n'
  elif [ "$cpr_n" -gt "$2" ]; then
    printf '     … %s more (narrow with /text)\n' "$((cpr_n - $2))"
  fi
}

csh_row_at() {
  case $2 in '' | *[!0-9]*) return 1 ;; esac
  cra_line=$(sed -n "$2p" "$1")
  [ -n "$cra_line" ] && printf '%s\n' "$cra_line"
}

csh_row_id() { printf '%s\n' "${1%%"$CSH_TAB"*}"; }
csh_row_title() { printf '%s' "$1" | cut -f 6 | jq -Rr '.[0:80]'; }

csh_prompt() {
  if [ "$(csh_scope)" = project ]; then
    printf '%s> ' "${CSH_PROJECT_NAME:-project}"
  else
    printf 'all projects> '
  fi
}
