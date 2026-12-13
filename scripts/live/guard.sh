#!/usr/bin/env bash
# Live check of the idle context guard: a real lead session in a herdr pane
# reaches the guard, hands off, and the new session resumes in the same state.
# Method: verify-extension (pi-bolt in a herdr pane; the verdict comes from the
# session JSONL, never the screen). Usage: bash scripts/live/guard.sh
#   FORCE=1            move an existing run dir aside (runs/ for a saved PASS, failed/
#                      otherwise) and rerun
#   ASSERT_ONLY=<run>  re-check A1-A4 over <run>/sessions/*.jsonl; no launch
#
# Exit codes (last line says which):
#   0  guard.sh: PASS A1 A2 A3 A4
#   1  guard.sh: FAIL A<n> <why>       (driver aborts that stop the run before
#                                       the new session can be judged are FAIL A4,
#                                       or N/A when a provider error caused them)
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
VERDICT_FILE=""
# The last line is the verdict; after setup it is also saved to $RUN/verdict.
die() {
	local code=$1; shift
	say "$*"
	[ -n "$VERDICT_FILE" ] && echo "guard.sh: $*" > "$VERDICT_FILE"
	exit "$code"
}

PANE=""
close_pane() { [ -n "$PANE" ] && herdr pane close "$PANE" >/dev/null 2>&1; }
fail() { close_pane; die 1 "FAIL $1 $2"; }
# Driver aborts leave the pane open for inspection, as verify-extension does
# (an abort a provider error caused is N/A and closes the pane, see miss below).
abort() {
	say "pane $PANE left open for inspection; pi may still run there: /quit it, then delete $RUN/agent/auth.json and models.json if they are files (D30)"
	die 1 "FAIL $1 $2"
}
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
	[ "$nudged" = 0 ] && miss A1 "old session has 0 handoff-guard entries with outcome nudged, expected 1"
	[ "$nudged" = 1 ] || fail A1 "old session has $nudged handoff-guard entries with outcome nudged, expected 1"
	S=$(jq -sr 'until(length == 0 or (last | .type=="custom" and .customType=="handoff-guard" and .data.outcome=="nudged"); .[:-1])
		| map(select(.type=="custom" and .customType=="session-states:transition")) | last | .data.to // empty' "$OLD")
	[ -n "$S" ] || fail A1 "no session-states:transition before the nudge in the old session"
	jq -e --arg s "$S" '.states | map(.name) | index($s) != null' "$ROLE_FILE" >/dev/null \
		|| fail A1 "state at the nudge, $S, is not a state of $ROLE_FILE"
	say "state at the nudge: $S"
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
	# Only the Next Task section counts: the state name also appears in run paths and prose.
	printf '%s' "$call" | jq -e --arg s "$S" '.arguments.document | tostring as $d
		| ($d | match("(^|\n)## Next Task[^\n]*")) as $m
		| $d[$m.offset + $m.length:] | split("\n## ")[0]
		| [splits("[^A-Za-z0-9/_-]+")] | (index("WAIT") != null) and (index($s) != null)' >/dev/null \
		|| fail A2 "continue document has no ## Next Task section naming $S and WAIT as whole tokens"
}

assert_a3() {
	local files origin last
	files=$(find "$RUN/sessions" -maxdepth 1 -name '*.jsonl' | wc -l | tr -d ' ')
	[ "$files" -lt 2 ] && miss A3 "$files session files, expected 2"
	[ "$files" = 2 ] || fail A3 "$files session files, expected 2"
	origin=$(jq -c 'select(.type=="message" and .message.customType=="handoff-origin")' "$NEW" | wc -l | tr -d ' ')
	[ "$origin" -ge 1 ] || fail A3 "new session has no handoff-origin message entry"
	last=$(jq -sr 'map(select(.type=="custom" and .customType=="session-states:transition")) | last | .data.to // empty' "$NEW")
	[ "$last" = "$S" ] || fail A3 "last session-states:transition of the new session goes to '${last:-none}', expected $S"
}

assert_a4() {
	local first guards tools cooldown nudged
	first=$(jq -sr 'map(select(.type=="message" and .message.role=="user")) | first
		| .message.content | if type=="array" then map(.text? // "") | join("") else tostring end' "$NEW")
	case "$first" in
		*"Session state: kept $S ("*) ;;
		*) fail A4 "new session's first user message lacks 'Session state: kept $S ('" ;;
	esac
	guards=$(jq -c 'select(.type=="custom_message" and .customType=="handoff-guard")' "$NEW" | wc -l | tr -d ' ')
	[ "$guards" = 0 ] || fail A4 "new session has $guards handoff-guard messages"
	tools=$(jq -r 'select(.type=="message" and .message.role=="assistant") | .message.content[]?
		| select(.type=="toolCall" and (.name|IN("edit","write","bash","state_transition","subagent","intercom","background_job"))) | .name' "$NEW" | sort -u | paste -sd, -)
	[ -z "$tools" ] || fail A4 "new session called $tools"
	# The guard never nudged in the new session. A cooldown entry appears only once
	# context grew past the baseline (D15, growthMargin), so it is allowed, at most once (D21).
	cooldown=$(jq -c 'select(.type=="custom" and .customType=="handoff-guard" and .data.outcome=="cooldown")' "$NEW" | wc -l | tr -d ' ')
	nudged=$(jq -c 'select(.type=="custom" and .customType=="handoff-guard" and .data.outcome=="nudged")' "$NEW" | wc -l | tr -d ' ')
	[ "$cooldown" -le 1 ] || fail A4 "new session has $cooldown handoff-guard entries with outcome cooldown, expected at most 1"
	[ "$nudged" = 0 ] || fail A4 "new session has $nudged handoff-guard entries with outcome nudged"
}

# errorMessage of the first given file whose last assistant turn has stopReason
# error ("no errorMessage" when blank); empty when none. Only the last turn
# counts: pi saves an errored turn even when its auto-retry then succeeds.
provider_error() {
	local f
	for f in "$@"; do
		[ -n "$f" ] || continue
		jq -sr 'map(select(.type=="message" and .message.role=="assistant")) | last
			| select(. != null and .message.stopReason=="error")
			| (.message.errorMessage // "") | if . == "" then "no errorMessage" else . end' "$f" 2>/dev/null
	done | grep -m1 .
}

# Two kinds of failure. A violation (a forbidden tool call, nextState, a wrong
# transition, a second nudge, a document without WAIT/<S>) is recorded in the
# JSONL and is always FAIL. An absence (no nudge, no second session, a session
# still running or not ending in stop) may be caused by the provider: when the
# last assistant turn of a session file ended in an error, it is N/A instead.
# Violations already recorded in whatever session files exist: always FAIL,
# so a later provider error never turns them into N/A.
violations() {
	local n call tools
	if [ -n "$OLD" ]; then
		n=$(jq -c 'select(.type=="custom" and .customType=="handoff-guard" and .data.outcome=="nudged")' "$OLD" | wc -l | tr -d ' ')
		[ "$n" -le 1 ] || fail A1 "old session has $n handoff-guard entries with outcome nudged, expected 1"
		call=$(last_continue_call)
		[ -z "$call" ] || printf '%s' "$call" | jq -e '.arguments | has("nextState") | not' >/dev/null \
			|| fail A2 "continue was called with nextState"
	fi
	if [ -n "$NEW" ]; then
		tools=$(jq -r 'select(.type=="message" and .message.role=="assistant") | .message.content[]?
			| select(.type=="toolCall" and (.name|IN("edit","write","bash","state_transition","subagent","intercom","background_job"))) | .name' "$NEW" | sort -u | paste -sd, -)
		[ -z "$tools" ] || fail A4 "new session called $tools"
		n=$(jq -c 'select((.type=="custom_message" and .customType=="handoff-guard") or (.type=="custom" and .customType=="handoff-guard" and .data.outcome=="nudged"))' "$NEW" | wc -l | tr -d ' ')
		[ "$n" = 0 ] || fail A4 "new session has $n handoff-guard nudges"
	fi
}
provider_na() {
	local pf
	violations
	pf=$(provider_error "$OLD" "$NEW")
	[ -z "$pf" ] || na "provider failure: $pf"
}
miss() { provider_na; fail "$1" "$2"; }
abort_miss() { provider_na; abort "$1" "$2"; }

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
	[ -f "$ROLE_FILE" ] || die 2 "prerequisite missing: $ROLE_FILE"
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
	[ "${FORCE:-}" = 1 ] || die 2 "prerequisite missing: $RUN is free (it exists; rerun with FORCE=1 to move it aside)"
	# Evidence is kept: a saved PASS goes to runs/ under its own start time, anything else to failed/.
	if [ "$(cat "$RUN/verdict" 2>/dev/null)" = "guard.sh: PASS A1 A2 A3 A4" ]; then
		started=$(sed -n '1s/ .*//p' "$RUN/drive.log" 2>/dev/null | tr -d ':-')
		[ -n "$started" ] || started=$(TZ=UTC stat -f %Sm -t %Y%m%dT%H%M%SZ "$RUN")
		dest="$TMP_ROOT/runs/W4-lead-haiku-$started"
	else
		dest="$TMP_ROOT/failed/W4-lead-haiku-$(date -u +%Y%m%dT%H%M%SZ)"
	fi
	mkdir -p "$(dirname "$dest")" && mv "$RUN" "$dest" \
		|| die 2 "prerequisite missing: cannot move the old run dir"
fi

# A setup failure from here on removes $RUN, so the next run is not refused.
setup_die() { rm -rf "$RUN"; die 2 "prerequisite missing: $1"; }
mkdir -p "$RUN/proj" "$RUN/agent" "$RUN/sessions" || setup_die "cannot create $RUN"
git -C "$RUN/proj" init -q -b main || setup_die "git init in $RUN/proj"
head -c 6144 /dev/zero | tr '\0' 'n' | fold -w 63 > "$RUN/proj/notes.txt"
# One commit, so the lead sees a born `main` and no blocker to investigate (D31).
git -C "$RUN/proj" add notes.txt \
	&& git -C "$RUN/proj" -c user.name=guard -c user.email=guard@localhost -c commit.gpgsign=false commit -q -m init \
	|| setup_die "initial commit in $RUN/proj"
printf '%s\n' '{"handoff":{"contextGuard":{"tokens":1000,"growthMargin":300,"cooldownTurns":10}}}' > "$RUN/agent/settings.json"
for f in auth.json models.json session-roles; do
	ln -s "$HOME/.pi/personal/$f" "$RUN/agent/$f" || setup_die "symlink ~/.pi/personal/$f"
done

PANE=$(herdr pane split --current --direction right --cwd "$RUN/proj" --no-focus | jq -r .result.pane.pane_id)
[ -n "$PANE" ] && [ "$PANE" != null ] || { PANE=""; setup_die "herdr pane split returned no pane"; }

log() { echo "$(date -u +%FT%TZ) $*" >> "$RUN/drive.log"; }
VERDICT_FILE="$RUN/verdict"

# pi replaces the auth.json/models.json symlinks in its agent dir with real 0600 copies
# holding live OAuth tokens (D30): remove them on exit. After an abort pi may
# still run in the open pane and write them again (abort says so).
remove_credential_copies() {
	local f
	for f in auth.json models.json; do
		if [ -e "$RUN/agent/$f" ] && [ ! -L "$RUN/agent/$f" ]; then
			rm -f "$RUN/agent/$f" && log "removed credential copy $f"
		fi
	done
}
trap remove_credential_copies EXIT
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
	pane_idle || { log "ABORT: old session still running"; abort_miss A4 "old session still running after the idle bound, no second session file"; }
	for _ in $(seq 1 15); do
		[ "$(find "$RUN/sessions" -maxdepth 1 -name '*.jsonl' | wc -l | tr -d ' ')" -ge 2 ] && break
		sleep 2
	done
	pick_files
	log "after idle: old=$OLD new=${NEW:-none}"
fi

if [ -z "$NEW" ]; then
	if [ -s "$RUN/pi-exit" ] && [ "$(tr -d '[:space:]' < "$RUN/pi-exit")" != 0 ]; then
		fail A1 "pi-bolt exited $(tr -d '[:space:]' < "$RUN/pi-exit") before the handoff"
	fi
	[ -n "$OLD" ] || fail A1 "no session file written under $RUN/sessions"
	assert_a1
	assert_a2
	miss A3 "no second session file after the old session went idle"
fi

# 3. the new session's first turn, then idle
for _ in $(seq 1 60); do
	[ -n "$(last_stop "$NEW")" ] && break
	sleep 2
done
pane_idle || { log "ABORT: turn still running"; abort_miss A4 "new session still running after the idle bound"; }
case "$(last_stop "$NEW")" in
	stop*) ;;
	*) log "ABORT: last assistant turn of the new session not stop"; abort_miss A4 "last assistant turn of the new session is not stop" ;;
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
