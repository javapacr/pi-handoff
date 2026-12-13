#!/usr/bin/env bash
# Live check of the idle context guard: a real lead session in a herdr pane
# reaches the guard, hands off, and the new session resumes in the same state.
# Method: verify-extension (pi-bolt in a herdr pane; the verdict comes from the
# session JSONL, never the screen). Usage: bash scripts/live/guard.sh
#   FORCE=1            move an existing run dir to failed/ and rerun
#   ASSERT_ONLY=<run>  re-check A1-A4 over <run>/sessions/*.jsonl; no launch
#
# Exit codes (last line says which):
#   0  guard.sh: PASS A1 A2 A3 A4
#   1  guard.sh: FAIL A<n> <why>       (driver aborts that stop the run before
#                                       the new session can be judged are FAIL A4)
#   2  guard.sh: prerequisite missing: <what>
#   3  guard.sh: N/A <why>             (model non-compliance, provider failure)
#  69  guard.sh: not in a herdr pane
#
# The session launches in LAUNCH_STATE=lead (the lead role's session-states.json
# defines classify, lead, orchestrate-plan, orchestrate-build and prove; its
# only shell check, main-checkout, holds in the throwaway `git init -b main`
# project). A lead routes on its own (lead -> orchestrate-plan, say) before it
# goes idle, so <S> is not fixed: it is the state the old session was in when
# the guard nudged (the `to` of the last session-states:transition before the
# nudged entry), and it must be a state of the role file. A1-A4 then require
# that same <S> in the nudge, the continue document, the new session's
# transition and its stamp line: the handoff keeps the state it was idle in.
set -u

LAUNCH_STATE=lead
S=""
MODEL=anthropic/claude-haiku-5-5
PROMPT='Read notes.txt, then reply ok.'
ROLE_FILE="$HOME/.pi/personal/session-roles/roles/lead/session-states.json"
STORE="$HOME/.pi/agent/git/github.com/javapacr/pi-session-states"
MULTI="$HOME/.pi/personal/npm/node_modules/pi-multi-account"
PI_BOLT="$HOME/.local/bin/pi-bolt"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"

say() { echo "guard.sh: $*"; }
die() { local code=$1; shift; say "$*"; exit "$code"; }

PANE=""
close_pane() { [ -n "$PANE" ] && herdr pane close "$PANE" >/dev/null 2>&1; }
fail() { close_pane; die 1 "FAIL $1 $2"; }
# Driver aborts leave the pane open for inspection, as verify-extension does.
abort() { say "pane $PANE left open for inspection"; die 1 "FAIL $1 $2"; }
na() { close_pane; die 3 "N/A $1"; }

OLD="" NEW=""

# --- assertions: every one reads the JSONL, never the screen ----------------

pick_files() {
	local files
	files=$(find "$RUN/sessions" -maxdepth 1 -name '*.jsonl' | sort)
	OLD=$(printf '%s\n' "$files" | sed -n 1p)
	NEW=$(printf '%s\n' "$files" | sed -n 2p)
}

# Last `continue` tool call in the old session as compact JSON; empty when none.
last_continue_call() {
	jq -c 'select(.type=="message" and .message.role=="assistant")
		| .message.content[]? | select(.type=="toolCall" and .name=="continue")' "$OLD" | tail -n 1
}

assert_a1() {
	local nudged messages
	nudged=$(jq -c 'select(.type=="custom" and .customType=="handoff-guard" and .data.outcome=="nudged")' "$OLD" | wc -l | tr -d ' ')
	[ "$nudged" = 1 ] || fail A1 "old session has $nudged handoff-guard entries with outcome nudged, expected 1"
	S=$(jq -sr 'until(length == 0 or (last | .type=="custom" and .customType=="handoff-guard" and .data.outcome=="nudged"); .[:-1])
		| map(select(.type=="custom" and .customType=="session-states:transition")) | last | .data.to // empty' "$OLD")
	[ -n "$S" ] || fail A1 "no session-states:transition before the nudge in the old session"
	jq -e --arg s "$S" '.states | map(.name) | index($s) != null' "$ROLE_FILE" >/dev/null \
		|| fail A1 "state at the nudge, $S, is not a state of $ROLE_FILE"
	echo "guard.sh: state at the nudge: $S"
	messages=$(jq -c --arg s "$S" 'select(.type=="custom_message" and .customType=="handoff-guard")
		| select((.content|tostring) as $c | ($c|contains("WAIT")) and ($c|contains($s)))' "$OLD" | wc -l | tr -d ' ')
	[ "$messages" = 1 ] || fail A1 "old session has $messages handoff-guard messages naming WAIT and $S, expected 1"
}

assert_a2() {
	local call
	call=$(last_continue_call)
	[ -n "$call" ] || na "model non-compliance: no continue tool call after the nudge"
	printf '%s' "$call" | jq -e '.arguments | has("nextState") | not' >/dev/null \
		|| fail A2 "continue was called with nextState"
	printf '%s' "$call" | jq -e --arg s "$S" '.arguments.document | tostring
		| contains("## Next Task") and contains($s) and contains("WAIT")' >/dev/null \
		|| fail A2 "continue document lacks ## Next Task, $S or WAIT"
}

assert_a3() {
	local files origin transition
	files=$(find "$RUN/sessions" -maxdepth 1 -name '*.jsonl' | wc -l | tr -d ' ')
	[ "$files" = 2 ] || fail A3 "$files session files, expected 2"
	origin=$(jq -c 'select(.type=="message" and .message.customType=="handoff-origin")' "$NEW" | wc -l | tr -d ' ')
	[ "$origin" -ge 1 ] || fail A3 "new session has no handoff-origin message entry"
	transition=$(jq -c --arg s "$S" 'select(.type=="custom" and .customType=="session-states:transition" and .data.to==$s)' "$NEW" | wc -l | tr -d ' ')
	[ "$transition" -ge 1 ] || fail A3 "new session has no session-states:transition entry to $S"
}

assert_a4() {
	local first guards tools
	first=$(jq -sr 'map(select(.type=="message" and .message.role=="user")) | first
		| .message.content | if type=="array" then map(.text? // "") | join("") else tostring end' "$NEW")
	case "$first" in
		*"Session state: kept $S"*) ;;
		*) fail A4 "new session's first user message lacks 'Session state: kept $S'" ;;
	esac
	guards=$(jq -c 'select(.type=="custom_message" and .customType=="handoff-guard")' "$NEW" | wc -l | tr -d ' ')
	[ "$guards" = 0 ] || fail A4 "new session has $guards handoff-guard messages"
	tools=$(jq -r 'select(.type=="message" and .message.role=="assistant") | .message.content[]?
		| select(.type=="toolCall" and (.name|IN("edit","write","bash","subagent","intercom","background_job"))) | .name' "$NEW" | sort -u | paste -sd, -)
	[ -z "$tools" ] || fail A4 "new session called $tools"
}

run_assertions() {
	pick_files
	[ -n "$OLD" ] || fail A1 "no session file under $RUN/sessions"
	assert_a1
	assert_a2
	assert_a3
	assert_a4
	close_pane
	die 0 "PASS A1 A2 A3 A4"
}

# --- assertion-only mode -----------------------------------------------------

if [ -n "${ASSERT_ONLY:-}" ]; then
	command -v jq >/dev/null || die 2 "prerequisite missing: jq"
	RUN=$ASSERT_ONLY
	[ -d "$RUN/sessions" ] || die 2 "prerequisite missing: $RUN/sessions"
	run_assertions
fi

# --- gate: herdr pane, prerequisites -----------------------------------------

[ -n "${HERDR_ENV:-}" ] && [ -n "${HERDR_PANE_ID:-}" ] || die 69 "not in a herdr pane"

for tool in herdr pi-bolt jq git; do
	command -v "$tool" >/dev/null || die 2 "prerequisite missing: $tool on PATH"
done
grep -rqF 'session-states:query' "$STORE/src" 2>/dev/null \
	|| die 2 "prerequisite missing: session-states:query in $STORE/src (pi-session-states W3 merged and installed)"
[ -f "$ROLE_FILE" ] || die 2 "prerequisite missing: $ROLE_FILE"
[ -f "$MULTI/index.ts" ] || die 2 "prerequisite missing: pi-multi-account at $MULTI/index.ts"
[ -x "$PI_BOLT" ] || PI_BOLT=$(command -v pi-bolt)
jq -e --arg s "$LAUNCH_STATE" '.states | map(.name) | index($s) != null' "$ROLE_FILE" >/dev/null \
	|| die 2 "prerequisite missing: state $LAUNCH_STATE in $ROLE_FILE"

# --- setup --------------------------------------------------------------------

TMP_ROOT="$HOME/.pi/personal/tmp/pi-handoff-verify"
RUN="$TMP_ROOT/W4-$(date +%Y%m%d)/lead-haiku"
T=g1-$(date +%s)

for f in auth.json models.json session-roles; do
	[ -e "$HOME/.pi/personal/$f" ] || die 2 "prerequisite missing: ~/.pi/personal/$f"
done

if [ -e "$RUN" ]; then
	[ "${FORCE:-}" = 1 ] || die 2 "prerequisite missing: $RUN is free (it exists; rerun with FORCE=1 to move it to failed/)"
	mkdir -p "$TMP_ROOT/failed" \
		&& mv "$RUN" "$TMP_ROOT/failed/W4-lead-haiku-$(date -u +%Y%m%dT%H%M%SZ)" \
		|| die 2 "prerequisite missing: cannot move the old run dir"
fi

# A setup failure from here on removes $RUN, so the next run is not refused.
setup_die() { rm -rf "$RUN"; die 2 "prerequisite missing: $1"; }
mkdir -p "$RUN/proj" "$RUN/agent" "$RUN/sessions" || setup_die "cannot create $RUN"
git -C "$RUN/proj" init -q -b main || setup_die "git init in $RUN/proj"
head -c 6144 /dev/zero | tr '\0' 'n' | fold -w 63 > "$RUN/proj/notes.txt"
printf '%s\n' '{"handoff":{"contextGuard":{"tokens":1000,"growthMargin":300,"cooldownTurns":10}}}' > "$RUN/agent/settings.json"
for f in auth.json models.json session-roles; do
	ln -s "$HOME/.pi/personal/$f" "$RUN/agent/$f" || setup_die "symlink ~/.pi/personal/$f"
done

PANE=$(herdr pane split --current --direction right --cwd "$RUN/proj" --no-focus | jq -r .result.pane.pane_id)
[ -n "$PANE" ] && [ "$PANE" != null ] || { PANE=""; setup_die "herdr pane split returned no pane"; }

log() { echo "$(date -u +%FT%TZ) $*" >> "$RUN/drive.log"; }
log "run $RUN pane $PANE state $LAUNCH_STATE model $MODEL"

# --- launch --------------------------------------------------------------------

# $RUN/pi-exit carries the exit status (D29); the PI-EXIT line is for a human at the pane only.
herdr pane run "$PANE" "PI_CODING_AGENT_DIR=$RUN/agent $PI_BOLT -ne -ns --no-mcp -e $MULTI/index.ts -e $STORE/index.ts -e $REPO/index.ts --skill $REPO/skills/pi-handoff --session-dir $RUN/sessions --model $MODEL --thinking off --state $LAUNCH_STATE \"$PROMPT\"; echo \$? > $RUN/pi-exit; printf 'PI-EXIT-$T-%s\\n' \$(cat $RUN/pi-exit)"
log "launch $MODEL --state $LAUNCH_STATE"

pane_idle() { # bounded: 50 x 6 s, idle across a 6 s settle
	local _
	for _ in $(seq 1 50); do
		sleep 6
		herdr pane read "$PANE" --source visible --lines 5 2>/dev/null | grep -q 'Working' || return 0
	done
	return 1
}

# Last assistant turn of a file as "<stopReason><TAB><errorMessage>"; empty when none.
last_stop() {
	jq -sr 'map(select(.type=="message" and .message.role=="assistant")) | last
		| select(. != null) | "\(.message.stopReason)\t\(.message.errorMessage // "")"' "$1" 2>/dev/null
}

provider_failure() { # any assistant error turn that reads as a rate limit
	local f
	for f in "$@"; do
		last_stop "$f" | grep -qiE '^error	.*(429|rate.?limit|overloaded)' && return 0
	done
	return 1
}

# 1. footer
for _ in $(seq 1 30); do
	herdr pane read "$PANE" --source visible --lines 5 2>/dev/null | grep -qE '⟳|\(anthropic|\(devpass' && break
	sleep 1
done
sleep 6

# 2. the guard nudges at the first settle, the lead hands off: wait for the second session file
for _ in $(seq 1 60); do
	[ "$(find "$RUN/sessions" -maxdepth 1 -name '*.jsonl' | wc -l | tr -d ' ')" -ge 2 ] && break
	sleep 2
done
pick_files
log "session files: old=$OLD new=${NEW:-none}"

if [ -z "$NEW" ]; then
	# The old session may still be writing its handoff: judge only once it is idle.
	pane_idle || { log "ABORT: old session still running"; abort A4 "old session still running after the idle bound, no second session file"; }
	for _ in $(seq 1 15); do
		[ "$(find "$RUN/sessions" -maxdepth 1 -name '*.jsonl' | wc -l | tr -d ' ')" -ge 2 ] && break
		sleep 2
	done
	pick_files
	log "after idle: old=$OLD new=${NEW:-none}"
fi

if [ -z "$NEW" ]; then
	[ -n "$OLD" ] || fail A1 "no session file written under $RUN/sessions"
	provider_failure "$OLD" && na "provider failure: rate-limited before any handoff"
	assert_a1
	assert_a2
	fail A3 "no second session file after the old session went idle"
fi

# 3. the new session's first turn, then idle
for _ in $(seq 1 60); do
	[ -n "$(last_stop "$NEW")" ] && break
	sleep 2
done
pane_idle || { log "ABORT: turn still running"; abort A4 "new session still running after the idle bound"; }
provider_failure "$OLD" "$NEW" && na "provider failure: rate-limited turn"
case "$(last_stop "$NEW")" in
	stop*) ;;
	*) log "ABORT: last assistant turn of the new session not stop"; abort A4 "last assistant turn of the new session is not stop" ;;
esac

# 4. quit; exit is read from the process table and $RUN/pi-exit, not the screen
# (a TUI redraw after the in-process /continue can paint over a screen sentinel)
pi_running() { # the pane's foreground process is not its shell
	herdr pane process-info --pane "$PANE" 2>/dev/null \
		| jq -e '.result.process_info | .foreground_process_group_id != .shell_pid' >/dev/null
}
herdr pane run "$PANE" "/quit"
for _ in $(seq 1 60); do
	pi_running || break
	sleep 1
done
sleep 1
{ ! pi_running && [ -s "$RUN/pi-exit" ]; } \
	|| { log "ABORT: pi did not exit"; abort A4 "pi did not exit after /quit"; }
log "pi exit status $(cat "$RUN/pi-exit")"

[ "$(tr -d '[:space:]' < "$RUN/pi-exit")" = 0 ] || fail A4 "pi-bolt exited with status $(cat "$RUN/pi-exit")"
run_assertions
