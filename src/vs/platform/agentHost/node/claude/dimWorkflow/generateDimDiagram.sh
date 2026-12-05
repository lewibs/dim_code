#!/bin/sh
# ---------------------------------------------------------------------------------------------
#  Copyright (c) Microsoft Corporation. All rights reserved.
#  Licensed under the MIT License. See License.txt in the project root for license information.
# ---------------------------------------------------------------------------------------------
# Dim diagram generator. Given one source file, draws the mermaid diagrams of each
# kind that applies to that code and writes a companion "<file>.dim" record for it.
#
# This is the single generation step shared by every Dim trigger: the agent Stop
# hook (updateDimHook.sh) calls it for each code file changed in a turn, and the
# editor's file-open path (the `_dim.generateRecord` command) calls it for the
# file being opened. The kinds of diagram are not hard-coded: Claude Haiku draws
# each kind from the Dim catalog (the diagram-writing skill) that applies to the code.
#
# Haiku is not handed the code. It runs in the workspace folder with read-only tools
# (Read, Grep, Glob) and reads the whole file itself, then follows the types, base
# classes and services the file uses to their definitions, at any depth, so it can draw
# them whole and put inherited members on the parent. Only the diff is handed over, as
# working it out needs git, which Haiku is not given.
#
# Arguments:
#   $1  SRC  - absolute path of the source file to describe.
#   $2  OUT  - absolute path of the ".dim" record to write.
#   $3  REL  - the source file's workspace-relative path (stored in the record so
#              the viewer can offer a "Raw" view of it).
#   $4  FOCUS_KIND   - optional: class, function or attribute, to describe one symbol
#                      of the file rather than the whole file (a "focused" view,
#                      opened by clicking that symbol in a diagram).
#   $5  FOCUS_SYMBOL - optional, with $4: the symbol, e.g. Session.state.
# The focus kinds mirror `DimFocusKind` in dimHookStorage.ts; keep the two in sync.
#
# Environment:
#   DIM_DIFF_BASE - optional: a git revision for the diagrams to show changes against.
#                   By default they show the changes waiting for review: the ones not
#                   accepted (staged in git) yet, see `dimPendingEdits.ts`. Lets another
#                   caller draw the changes between two versions instead.
#
# Regeneration is gated on the source's content hash, which is stamped into the
# record as `sourceHash`: the record is (re)generated only when it does not exist
# yet, when the source has changed since it was last generated, when the
# diagram-writing skill has changed (`skillHash`), or when another file the diagrams link
# to has changed or gone (`linksHash`), so repeated opens of an unchanged file cost nothing.
#
# When the file differs from the diff base, the diagrams also mark what changed
# (see "Showing changes" in the diagram-writing skill), and the record is stamped
# with a `diff` object naming the base commit. Committing the changes resets the
# record without regenerating it: the editor drops the marks and the removed
# elements (see `dimDiff.ts` in the mermaid-markdown-features extension).
#
# Exit status tells the caller what happened, so the editor can show it (the agent
# hook ignores it). On a failure, stderr carries any detail (e.g. Claude's error).
#   0  generated, already up to date, or nothing to do
#   3  the Claude CLI was not found
#   5  Claude exited with an error
#   6  Claude's reply was not the expected JSON object
# Keep these codes in sync with `dimGenerate.ts` in the mermaid-markdown-features extension.
#
# While it works, it prints a "DIM_PROGRESS <step>" line on stdout as it starts each
# step (reading, claude, checking, fixing, saving), which the editor shows as live
# progress. "fixing" only runs when the check (validateDimDiagrams.ts) finds something
# to correct: a diagram that does not build, no diagrams, missing links, a link to a file
# that does not exist, or a change that names nothing drawn.

SRC="$1"
OUT="$2"
REL="$3"
FOCUS_KIND="$4"
FOCUS_SYMBOL="$5"

if [ -z "$SRC" ] || [ -z "$OUT" ] || [ -z "$REL" ]; then
	echo "generateDimDiagram: missing argument (src/out/rel); skipping."
	exit 0
fi
if [ ! -f "$SRC" ]; then
	echo "generateDimDiagram: source not found: $SRC"
	exit 0
fi

# One generation per record at a time. The Stop hook and opening the file can both ask
# for the same record; the later one waits for the first to finish and then, finding the
# record up to date below, keeps it instead of asking Claude again. A lock left behind by
# a run that was killed is taken over.
mkdir -p "$(dirname "$OUT")"
lockDir="$OUT.lock"
while ! mkdir "$lockDir" 2>/dev/null; do
	lockPid=$(cat "$lockDir/pid" 2>/dev/null)
	if [ -n "$lockPid" ] && ! kill -0 "$lockPid" 2>/dev/null; then
		rm -rf "$lockDir"
		continue
	fi
	sleep 1
done
echo $$ > "$lockDir/pid"
trap 'rm -rf "$lockDir"; rm -f "$OUT.err.$$"' EXIT
trap 'exit 130' INT TERM HUP

# Content hash of the source, used as the freshness stamp. Prefer a real digest;
# fall back to cksum where none is available. Whatever is used here must match the
# algorithm the editor compares against, so the record stores the hex it produced.
hashSource() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d' ' -f1
	else
		cksum "$1" | cut -d' ' -f1
	fi
}
srcHash=$(hashSource "$SRC")

# The workspace folder: SRC with REL taken off its end. Claude runs there, so the
# workspace-relative paths in its links are the paths it reads. When REL is not the end
# of SRC, fall back to the file's own folder.
root="${SRC%"$REL"}"
[ "$root" != "$SRC" ] && [ -d "$root" ] || root=$(dirname "$SRC")

# Hash of the other files the record on stdin links to, with each one's content, so a
# record is redrawn when code it draws from another file changes or is deleted. Stamped as
# `linksHash`.
hashLinkedFiles() {
	grep -o '"file"[[:space:]]*:[[:space:]]*"[^"]*"' \
		| sed 's/.*"\([^"]*\)"$/\1/' \
		| sort -u \
		| while IFS= read -r linked; do
			[ "$linked" = "$REL" ] && continue
			if [ -f "$root/$linked" ]; then
				printf '%s %s\n' "$linked" "$(hashSource "$root/$linked")"
			else
				printf '%s missing\n' "$linked"
			fi
		done \
		| { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1
}

# A test file's README also lists its tests (see the TESTS block of the prompt below).
# Recognized by the common naming conventions for test files and test folders.
isTestFile=0
case "$REL" in
	*.test.* | *.spec.* | *_test.* | test_* | */test_* | test/* | tests/* | */test/* | */tests/* | */__tests__/*)
		isTestFile=1
		;;
esac
# A focused view describes one symbol, not the file, so it gets no tests table.
[ -n "$FOCUS_KIND" ] && isTestFile=0

# How the file differs from the diff base, so the diagrams can show it:
#   none    - not in a git repository, no base commit yet, or an ignored new file;
#   clean   - the same as in the base;
#   changed - edited since the base ($diffText holds the diff);
#   new     - not in the base at all.
# Run from the file's own folder with its bare name, so the workspace does not have
# to be the repository root.
diffState=none
diffText=""
baseSha=""
pendingHash=""
srcDir=$(dirname "$SRC")
srcName=$(basename "$SRC")
if [ -z "$DIM_DIFF_BASE" ] && git -C "$srcDir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
	# The changes waiting for review: the file against its staged (accepted) version.
	# The staged blob stamps the record, so accepting some of the changes redraws it.
	indexSha=$(git -C "$srcDir" ls-files -s -- "$srcName" 2>/dev/null | head -n1 | cut -d' ' -f2)
	if [ -n "$indexSha" ]; then
		pendingHash=$indexSha
		diffText=$(git -C "$srcDir" diff --no-color --no-ext-diff -- "$srcName" 2>/dev/null | head -c 30000)
		if [ -n "$diffText" ]; then
			diffState=changed
		else
			diffState=clean
		fi
	elif ! git -C "$srcDir" check-ignore -q -- "$srcName" 2>/dev/null; then
		diffState=new
		pendingHash=new
	fi
elif git -C "$srcDir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
	baseSha=$(git -C "$srcDir" rev-parse --verify -q "${DIM_DIFF_BASE:-HEAD}^{commit}" 2>/dev/null)
	if [ -n "$baseSha" ]; then
		if git -C "$srcDir" cat-file -e "$baseSha:./$srcName" 2>/dev/null; then
			diffText=$(git -C "$srcDir" diff --no-color --no-ext-diff "$baseSha" -- "$srcName" 2>/dev/null | head -c 30000)
			if [ -n "$diffText" ]; then
				diffState=changed
			else
				diffState=clean
			fi
		elif ! git -C "$srcDir" check-ignore -q -- "$srcName" 2>/dev/null; then
			diffState=new
		fi
	fi
fi

# The diagram-writing skill is the single source of truth, read here at runtime. Its
# SKILL.md holds the general method AND a markdown table of the kinds (keyword + label +
# per-kind skill file); each kind's detailed drawing instructions live in its own file
# next to SKILL.md. We inject the general method (with its table) plus the skill for each
# kind so Haiku follows the right instructions for the view it picks, and we build the
# allowed-label list from the same table. The DimDiagramType enum in dimDiagramTypes.ts
# mirrors the table's keywords for TypeScript, guarded by a drift test, so there is
# nothing to keep in sync by hand. The skill dir sits in a fixed spot relative to the
# source tree, but the generator is copied into the CLI-terminal plugin's hooks/ folder
# while the skills are copied into its skills/ folder, so resolve whichever of the two
# known layouts exists.
skillsDir=""
for cand in \
	"$(dirname "$0")/../skills/diagram-writing" \
	"$(dirname "$0")/../../../../../sessions/skills/diagram-writing"; do
	if [ -d "$cand" ]; then
		skillsDir="$cand"
		break
	fi
done

# A record is drawn by one version of the skill: changing the skill redraws each record
# the next time it is checked, so old diagrams follow the new rules. Stamped as `skillHash`.
skillHash=""
if [ -n "$skillsDir" ]; then
	skillHash=$(cat "$skillsDir"/*.md 2>/dev/null | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)
fi

# Already up to date for this exact source content: nothing to do. A test file's record
# from before the tests table existed has no "tests" field; regenerate it once so it
# gains one (the generator always writes the field for a test file, even when empty).
# Likewise a record must show changes exactly when the file has them: one drawn before
# the file was edited (e.g. from before changes were shown) is regenerated to mark them.
# A record whose changes were committed since is reset by the editor, not regenerated.
# A changed test file's record must also mark its tests (its diff stamp says "tests": true);
# one drawn before tests were marked is regenerated once to mark them.
if [ -f "$OUT" ]; then
	existingHash=$(sed -n 's/.*"sourceHash"[[:space:]]*:[[:space:]]*"\([0-9a-zA-Z]*\)".*/\1/p' "$OUT" 2>/dev/null | head -n1)
	hasDiff=0
	grep -q '[{,[:space:]]"diff"[[:space:]]*:' "$OUT" 2>/dev/null && hasDiff=1
	wantsDiff=0
	case "$diffState" in changed | new) wantsDiff=1 ;; esac
	# The record must also be measured against the same staged version: accepting some of
	# the changes redraws it.
	existingPending=$(sed -n 's/.*"pending"[[:space:]]*:[[:space:]]*"\([0-9a-zA-Z]*\)".*/\1/p' "$OUT" 2>/dev/null | head -n1)
	[ "$wantsDiff" = 1 ] || pendingHash=""
	existingSkillHash=$(sed -n 's/.*"skillHash"[[:space:]]*:[[:space:]]*"\([0-9a-zA-Z]*\)".*/\1/p' "$OUT" 2>/dev/null | head -n1)
	existingLinksHash=$(sed -n 's/.*"linksHash"[[:space:]]*:[[:space:]]*"\([0-9a-zA-Z]*\)".*/\1/p' "$OUT" 2>/dev/null | head -n1)
	linksHash=$(hashLinkedFiles < "$OUT")
	if [ -n "$existingHash" ] && [ "$existingHash" = "$srcHash" ] && [ "$existingSkillHash" = "$skillHash" ] && [ "$existingLinksHash" = "$linksHash" ] && [ "$hasDiff" = "$wantsDiff" ] && [ "$existingPending" = "$pendingHash" ]; then
		testsMarked=1
		if [ "$isTestFile" = 1 ] && [ "$diffState" = changed ] && ! tr -d '\n' < "$OUT" 2>/dev/null | grep -q '"diff"[[:space:]]*:[[:space:]]*{[^}]*"tests"[[:space:]]*:[[:space:]]*true'; then
			testsMarked=0
		fi
		if [ "$testsMarked" = 1 ] && { [ "$isTestFile" = 0 ] || grep -q '"tests"[[:space:]]*:' "$OUT" 2>/dev/null; }; then
			echo "generateDimDiagram: $REL unchanged; keeping existing record."
			exit 0
		fi
	fi
fi

mkdir -p "$(dirname "$OUT")"

# Writes an empty record (no diagrams), so the file shows as raw source. Used when
# Claude is unavailable or its output cannot be used: no placeholder or default
# diagram is ever shown, only a real diagram chosen from the file's own code.
# Written without a `sourceHash` so a later run retries.
writeEmptyRecord() {
	cat > "$OUT" <<DIM_RECORD
{
	"version": 1,
	"source": "$REL",
	"diagrams": []
}
DIM_RECORD
	echo "generateDimDiagram: wrote empty record (raw view) for $REL"
}

# Run Claude through the user's start command (the `dim.startCommand` setting), handed
# over as DIM_START_COMMAND without Dim's plugin folder, so this run does not fire Dim's
# own hooks. runClaude's arguments are added to the end of its last line. Without one,
# run the Claude CLI directly. Either is normally on PATH; also look in the per-user
# install location in case the hook runs with a minimal desktop-launch environment.
PATH="$PATH:$HOME/.local/bin"
if [ -z "$DIM_START_COMMAND" ] && ! command -v claude >/dev/null 2>&1; then
	echo "generateDimDiagram: claude CLI not found; leaving $REL as raw."
	[ -f "$OUT" ] || writeEmptyRecord
	exit 3
fi
# Claude Code takes a run whose environment says it is inside VS Code (TERM_PROGRAM=vscode
# and the VSCODE_* handles Dim inherits from the editor it was started from) to be running
# in that editor's terminal, and connects to it or installs its extension there through the
# `code` CLI, which opens a VS Code window. These headless runs belong to no editor: drop
# those variables and turn Claude's editor integration off.
detachFromEditor() {
	for name in $(env | sed -n 's/^\(VSCODE_[A-Za-z0-9_]*\)=.*/\1/p'); do
		unset "$name"
	done
	unset TERM_PROGRAM TERM_PROGRAM_VERSION CLAUDE_CODE_SSE_PORT
	export CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL=1 CLAUDE_CODE_AUTO_CONNECT_IDE=false
}

# Claude runs in the workspace folder with only the read-only tools it reads the code
# with, and none of the user's MCP servers. Each run may spend at most DIM_DIAGRAM_BUDGET
# US dollars (default 1); one that would spend more fails, and the file stays as it was.
runClaude() {
	(detachFromEditor && cd "$root" && sh -c "${DIM_START_COMMAND:-claude} \"\$@\"" claude "$@" \
		--tools Read,Grep,Glob --allowedTools Read,Grep,Glob --strict-mcp-config \
		--max-budget-usd "${DIM_DIAGRAM_BUDGET:-1}")
}

# Reports the step now starting (see the header); the step names are a contract with
# `dimGenerate.ts`.
progress() {
	echo "DIM_PROGRESS $1"
}

progress reading

skillFile="$skillsDir/SKILL.md"

# The general diagram-writing method (with the kinds table), from SKILL.md's body —
# everything after its YAML front matter, i.e. after the second "---" line.
skillGeneral=""
if [ -n "$skillsDir" ] && [ -f "$skillFile" ]; then
	skillGeneral=$(awk 'BEGIN{fm=0} /^---[[:space:]]*$/{fm++; next} fm>=2{print}' "$skillFile")
fi
if [ -z "$skillGeneral" ]; then
	# Degraded fallback when the skill files are missing (e.g. a stale plugin install):
	# describe the kinds inline so the model can still pick a sensible view.
	skillGeneral="Choose from these kinds (type = label): architecture = Architecture (a flowchart with one subgraph per component, file.symbol nodes and numbered edges, for code that crosses components), classDiagram = Structure, sequenceDiagram = Sequence, flowchart = Logic, stateDiagram = States, erDiagram = Data. Draw every kind that applies to the code, each inclusive of everything the code touches: every type, function, field, collaborator and call. Never invent a box for something the code does not declare, and put each member (injected services included) on the type that declares it. When the file is standalone functions + interfaces, prefer a Structure view of the whole module (its interfaces + functions with call edges), not a flowchart of one function. Base every diagram on THIS code using its real identifiers, and read the definitions of the types it references to draw them whole instead of leaving empty boxes. Draw every element whole: a box lists ALL its members, a routine shows ALL its branches and calls, a state diagram ALL values and transitions. Keep diagrams readable by drawing fewer elements, never by leaving parts of an element out."
fi

# Parse the kinds table in SKILL.md for the allowed-label list and to pull in each kind's
# own skill file. A table row starts with "|", so its leading cell (before the first "|")
# is empty; skip prose (non-empty leading cell), the --- divider, and the header row.
catalogLabels=""
skillSections=""
if [ -n "$skillsDir" ] && [ -f "$skillFile" ]; then
	headerDone=0
	while IFS='|' read -r _lead entity diagram keyword label skill _rest; do
		# Not a table row (prose/blank): the text before the first "|" is non-empty.
		if [ -n "$(printf '%s' "$_lead" | tr -d ' \t')" ]; then
			continue
		fi
		# A row with no cells at all (e.g. a blank line) is not a table row either.
		if [ -z "$(printf '%s' "$entity$diagram$keyword$label" | tr -d ' \t')" ]; then
			continue
		fi
		# The |---|---| divider.
		case "$entity$diagram$keyword$label" in
			*---*) continue ;;
		esac
		# The first surviving row is the table header; skip it, keep the rest as data.
		if [ "$headerDone" = 0 ]; then
			headerDone=1
			continue
		fi
		keyword=$(printf '%s' "$keyword" | sed 's/^[ \t]*//;s/[ \t]*$//')
		label=$(printf '%s' "$label" | sed 's/^[ \t]*//;s/[ \t]*$//')
		skill=$(printf '%s' "$skill" | sed 's/^[ \t]*//;s/[ \t]*$//')
		catalogLabels="${catalogLabels}${label}, "
		# Pull in this kind's skill so the prompt carries how to draw it, headed so the
		# model can match the table row to the instructions for the kind it chooses.
		if [ -n "$skill" ] && [ -f "$skillsDir/$skill" ]; then
			skillSections="${skillSections}
=== Skill for ${label} (${keyword}) ===
$(cat "$skillsDir/$skill")
"
		fi
	done < "$skillFile"
	catalogLabels=$(printf '%s' "$catalogLabels" | sed 's/, $//')
fi
if [ -z "$catalogLabels" ]; then
	# Degraded fallback when the skill files are missing (e.g. a stale plugin install).
	catalogLabels="a short title for the view"
fi

# A focused view describes one symbol of the file (see "Focused views" in the skill).
# The kind and symbol come from the editor's own URI parsing, which only accepts
# dotted identifiers, so they are safe to put into the prompt as they are.
focusBlock=""
case "$FOCUS_KIND" in
	class | function | attribute)
		if [ -n "$FOCUS_SYMBOL" ]; then
			focusBlock="
FOCUS: this is a focused view. Document ONLY the ${FOCUS_KIND} \"${FOCUS_SYMBOL}\" of this file, following the skill's Focused views rules for a ${FOCUS_KIND}; the readme describes only that symbol.
"
		fi
		;;
esac

# A test file additionally gets a "tests" table in its README: one row per test, saying
# what it checks, its input, the expected result and what it mocks, so a reader can see
# at a glance what is tested and how much of the real code each test exercises.
testsBlock=""
testsShape=""
if [ "$isTestFile" = 1 ]; then
	testsBlock='
TESTS: this is a test file. Also output a "tests" array with one entry per test case (every test/it call, in file order; expand a table-driven loop into one entry per case when the cases are listed in the file). Each entry has:
- "suite": the enclosing suite/describe names joined with " > " ("" when there is none);
- "name": the test name exactly as written;
- "checks": what behavior or rule the test verifies, in plain words (not a restatement of the name);
- "input": the concrete input or setup the code under test is driven with (values, fixtures, state);
- "expected": the concrete result the test asserts (return value, thrown error, emitted event, final state);
- "mocks": everything the test replaces with a mock, stub, spy, fake or test double instead of the real implementation (e.g. "IFileService (in-memory fake)", "Date.now (stubbed)", "fetch (sinon stub)"), including ones created in a shared setup/beforeEach the test relies on; [] when the test runs only real code. Do not count plain test data, fixtures or real in-memory implementations shipped by the product as mocks.
Keep each field short (one sentence or a compact value). Output "tests": [] if the file contains no tests.
'
	testsShape=',"tests":[{"suite":"...","name":"...","checks":"...","input":"...","expected":"...","mocks":["..."]}]'
fi

# Changes since the diff base are marked in the diagrams (see "Showing changes" in the
# skill). A new file is shown as wholly added by the viewer, so it needs no marks.
changesBlock=""
changesShape=""
if [ -n "$pendingHash" ]; then
	changesLead="this file has changes that the user has not reviewed yet"
	changesFrom="the reviewed code"
	newSince="the user last reviewed the code"
else
	changesLead="this file has changes since its last commit"
	changesFrom="the committed code"
	newSince="the last commit"
fi
case "$diffState" in
	changed)
		changesBlock="
CHANGES: $changesLead. The diff below goes from $changesFrom (\"-\" lines) to the current code (\"+\" lines, the CODE above). Show the changes in every diagram as the skill's \"Showing changes\" section and your kind's skill describe: list each added, changed and removed element in the diagram's \"changes\", and keep each removed element drawn, wrapped in \"%% dim:removed\" / \"%% dim:end\" lines. The readme still describes only the current code: do not mention the changes or the diff in it, as it is kept after they are committed.
--- BEGIN DIFF ---
$diffText
--- END DIFF ---
"
		changesShape=',"changes":[{"label":"Foo.bar","change":"added"}]'
		if [ "$isTestFile" = 1 ]; then
			changesBlock="$changesBlock
Also mark the tests the diff touched: give each such entry of \"tests\" a \"change\" field: \"added\" (a new test), \"changed\" (its name, setup, input or assertions changed) or \"removed\" (it is gone from the current code). Keep each removed test listed, described as it was before the change, at its old place in the order. Leave \"change\" out of tests the diff did not touch.
"
			testsShape=',"tests":[{"suite":"...","name":"...","checks":"...","input":"...","expected":"...","mocks":["..."],"change":"added"}]'
		fi
		;;
	new)
		changesBlock="
CHANGES: this file is new since $newSince. The viewer shows the whole diagram as added, so output no \"changes\" and no removed markers.
"
		;;
esac

# The README the user reads now ("<file>.md" beside the record; see dimReadme.ts in the
# editor extension), without its front matter, normalized the way the editor hashes it:
# no carriage returns, no trailing spaces, no leading or trailing blank lines. The user
# may have written or edited it, so Claude is asked to revise it with the fewest edits
# that make it correct rather than write a new one. The record is stamped with its hash
# (`readmeBase`), and the editor only puts the revision into the file while the file still
# holds this text, so an edit made while this run lasts is never lost.
readmeFile="${OUT%.dim}.md"
currentReadme=""
readmeBase=""
if [ -f "$readmeFile" ]; then
	currentReadme=$(tr -d '\r' < "$readmeFile" \
		| awk 'NR == 1 && /^---[ \t]*$/ { inFrontMatter = 1; next } inFrontMatter && /^---[ \t]*$/ { inFrontMatter = 0; next } !inFrontMatter { print }' \
		| sed 's/[[:space:]]*$//' | sed '/./,$!d')
	[ -n "$currentReadme" ] && readmeBase=$(printf '%s' "$currentReadme" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)
fi
readmeRule='- "readme" is a short Markdown description of THIS file (prose, with `code` for identifiers; no headings): what it is for, the role/intent of its main class, functions or module, the responsibility it owns and the problem it solves (not just a restatement of its name). Keep it to a few sentences.'
readmeBlock=""
if [ -n "$currentReadme" ]; then
	readmeRule='- "readme" is the file'"'"'s README, given below as CURRENT README. The user reads it and may have written or edited it. Return it with the fewest edits that make it correct for the current code: change only statements that are now wrong or outdated, and add a sentence only for an important part of the code it says nothing about. Keep everything else exactly as written: wording, formatting, order, links, notes, plans and task lists. Do not rephrase, reorder or tidy text that is still correct. If nothing in it is wrong, return it unchanged, character for character. Only if it says nothing about the file at all, write a short Markdown description of the file (prose, with `code` for identifiers; no headings) after what is there.'
	readmeBlock="
--- BEGIN CURRENT README ---
$currentReadme
--- END CURRENT README ---
"
fi

prompt=$(cat <<PROMPT_HEADER
You document source files shown inside an IDE. For the file named below, do two things: (1) write a plain-English description of what the file is for and the role/intent of its main class, functions or module, and (2) draw the Mermaid diagrams of THIS code, one for each kind that applies, each inclusive of everything the code touches.

Method (includes the catalog of kinds you may choose from):
${skillGeneral}

For the kind(s) you choose, follow that kind's skill below (match the catalog label to its skill heading):
${skillSections}
Output rules:
${readmeRule}
- "type" MUST be exactly the catalog's Type for the kind (e.g. "stateDiagram", even though its source begins "stateDiagram-v2"; "architecture", even though its source begins "flowchart").
- "label" MUST be exactly one of: ${catalogLabels} (matching the type you chose).
- "mermaid" MUST be valid Mermaid source beginning with the diagram's keyword ("flowchart" for an Architecture view).
- "diagrams" holds at least one diagram: every kind that applies to the code, several of one kind when one would be too large to read. Together they cover everything the code declares and touches; never leave an element out.
- Each diagram has a "links" list that maps every box, member, participant and message it draws to the code it stands for, as the skill's links section describes. "file" is the workspace-relative path: "$REL" for this file's own symbols, and the path you read each other definition from for its symbols.
- Output ONLY a JSON object, no markdown fences and no prose outside it, shaped EXACTLY like (note the leading "{"):
  {"readme":"..."${testsShape},"diagrams":[{"type":"classDiagram","label":"Structure","mermaid":"classDiagram\n ...","links":[{"label":"Foo","symbol":"Foo","kind":"class","file":"$REL","detail":"One sentence on what Foo does."}]${changesShape}},{"type":"sequenceDiagram","label":"Sequence","mermaid":"sequenceDiagram\n ...","links":[]}]}
${focusBlock}${testsBlock}${changesBlock}
File: $REL (absolute path: $SRC). The workspace is the current directory.
${readmeBlock}
Before drawing, use your Read, Grep and Glob tools to read the code:
- Read the WHOLE file, page by page when it is long; never draw from part of it.
- Find and read the definition of every type, base class, interface and service the file uses (follow its imports, then theirs, as deep as needed), so you can draw each one whole and put inherited members on the parent that declares them.
- Read only what these diagrams need; do not explore the rest of the workspace.
PROMPT_HEADER
)

progress claude

# No time limit: Claude runs until it answers or fails, and the editor shows progress
# meanwhile. Keep Claude's stderr (rather than discarding it) so a failure can say why.
errFile="$OUT.err.$$"
result=$(printf '%s' "$prompt" | runClaude -p --model haiku 2>"$errFile")
claudeStatus=$?
claudeError=$(head -c 500 "$errFile" 2>/dev/null)
rm -f "$errFile"
if [ "$claudeStatus" -ne 0 ]; then
	echo "generateDimDiagram: Claude exited with $claudeStatus for $REL; leaving as raw."
	# Claude may report its error on stdout instead (e.g. a login prompt).
	[ -n "$claudeError" ] || claudeError=$(printf '%s' "$result" | head -c 500)
	printf '%s\n' "$claudeError" >&2
	[ -f "$OUT" ] || writeEmptyRecord
	exit 5
fi

# Strip any stray markdown code fences the model may have added, then drop any leading
# blank lines so the opening brace lands on the first line for the inject step below.
result=$(printf '%s\n' "$result" | sed '/^[[:space:]]*```/d' | sed '/./,$!d')

# Accept only output that actually looks like the requested JSON object. Only the first
# line is checked: `cut` works per line, and the reply may be pretty-printed.
firstChar=$(printf '%s\n' "$result" | head -n1 | sed -e 's/^[[:space:]]*//' | cut -c1)
if [ "$firstChar" != "{" ]; then
	echo "generateDimDiagram: Claude output unusable for $REL; leaving as raw."
	[ -f "$OUT" ] || writeEmptyRecord
	exit 6
fi

progress checking

# Check that the reply builds before saving it: that it parses as JSON and that Mermaid
# can parse every diagram (see validateDimDiagrams.ts), so the viewer never shows a
# diagram that only renders as "Syntax error". The check needs Node and the Mermaid
# package the Dim editor renders with; without either it is skipped and the reply kept.
# Mermaid is looked up in DIM_MERMAID_DIR (set by callers that know where the editor
# extension lives), else in the extension's node_modules relative to this script in
# the build output (out/vs/platform/agentHost/node/claude/dimWorkflow).
nodeBin="${DIM_NODE:-$(command -v node 2>/dev/null)}"
# The check is compiled next to this script; the CLI-terminal plugin's copy is an .mjs,
# as its folder has no package.json marking .js files as ES modules.
validator="$(dirname "$0")/validateDimDiagrams.js"
[ -f "$validator" ] || validator="$(dirname "$0")/validateDimDiagrams.mjs"
mermaidDir="${DIM_MERMAID_DIR:-$(dirname "$0")/../../../../../../../extensions/mermaid-markdown-features/node_modules}"

# Runs the check on $1. Sets checkStatus to the validator's exit code (see its header),
# checkErrors to what failed and checkFiltered to the reply without its broken diagrams.
checkReply() {
	checkErrFile="$OUT.check.$$"
	checkFiltered=$(printf '%s\n' "$1" | "$nodeBin" "$validator" "$mermaidDir" "$root" 2>"$checkErrFile")
	checkStatus=$?
	checkErrors=$(head -c 4000 "$checkErrFile" 2>/dev/null)
	rm -f "$checkErrFile"
}

if [ -n "$nodeBin" ] && [ -f "$validator" ] && [ -d "$mermaidDir/mermaid" ]; then
	checkReply "$result"
	if [ "$checkStatus" = 1 ] || [ "$checkStatus" = 3 ]; then
		firstStatus=$checkStatus
		firstFiltered=$checkFiltered
		fixedUsed=0
		echo "generateDimDiagram: reply for $REL does not build or is missing parts; asking Claude to fix it."
		progress fixing
		fixPrompt=$(cat <<FIX_PROMPT
${prompt}

--- YOUR PREVIOUS REPLY ---
${result}
--- END OF YOUR PREVIOUS REPLY ---

Your previous reply above does not build or is missing parts. These are the errors:
${checkErrors}

Output the whole JSON object again, following every rule above, with these errors fixed. Keep everything that was already correct. You have read the code already: read again only what a fix needs. Output ONLY the JSON object.
FIX_PROMPT
)
		fixed=$(printf '%s' "$fixPrompt" | runClaude -p --model haiku 2>/dev/null)
		if [ $? -eq 0 ]; then
			fixed=$(printf '%s\n' "$fixed" | sed '/^[[:space:]]*```/d' | sed '/./,$!d')
			checkReply "$fixed"
			case "$checkStatus" in
				0 | 2)
					result=$fixed
					fixedUsed=1
					;;
				1)
					# Still broken: keep the diagrams that do build rather than none.
					echo "generateDimDiagram: dropping diagrams for $REL that still do not build:"
					printf '%s\n' "$checkErrors"
					result=$checkFiltered
					fixedUsed=1
					;;
			esac
		fi
		# The fix failed or was not JSON: keep the first reply, without its broken
		# diagrams. A first reply that was not JSON either is saved as before.
		if [ "$fixedUsed" = 0 ] && [ "$firstStatus" = 1 ]; then
			echo "generateDimDiagram: dropping diagrams for $REL that do not build."
			result=$firstFiltered
		fi
	fi
fi

progress saving

# Wrap the model's object into the record by injecting our fields right after its
# opening brace, keeping the model's "readme", "tests" and "diagrams" fields intact. Only the
# first "{" (the object opener) on line 1 is touched, so a brace anywhere inside the
# readme text is left alone. `$REL`/`$srcHash` contain no JSON-special characters; the
# `|` delimiter avoids the "/" in relative paths.
# A test file's record must always carry a "tests" field, or the freshness check above
# would regenerate it on every open; add an empty one when the model left it out.
testsField=""
if [ "$isTestFile" = 1 ] && ! printf '%s' "$result" | grep -q '"tests"[[:space:]]*:'; then
	testsField=' "tests": [],'
fi
# A file with changes is stamped with the commit they are measured against, which tells
# the editor when they have been committed (see the header). `$baseSha` is plain hex.
# Changes waiting for review are stamped with the staged blob instead, and no commit:
# committing does not settle them, accepting or rejecting them does.
diffField=""
diffBase="\"base\": \"$baseSha\""
[ -n "$pendingHash" ] && diffBase="\"pending\": \"$pendingHash\""
case "$diffState" in
	changed)
		# A test file's stamp also says its tests are marked (see the freshness check above).
		diffTests=""
		[ "$isTestFile" = 1 ] && diffTests=", \"tests\": true"
		diffField=" \"diff\": {$diffBase, \"new\": false$diffTests},"
		;;
	new) diffField=" \"diff\": {$diffBase, \"new\": true}," ;;
esac
skillField=""
[ -n "$skillHash" ] && skillField=" \"skillHash\": \"$skillHash\","
# A focused view is stamped with its focus, so the agent hook can regenerate it when the
# file changes (see updateDimHook.sh). The kind and symbol are plain dotted identifiers.
focusField=""
[ -n "$focusBlock" ] && focusField=" \"focus\": {\"kind\": \"$FOCUS_KIND\", \"symbol\": \"$FOCUS_SYMBOL\"},"
# Which README text the reply's readme revises (see where it is read above).
readmeField=""
[ -n "$readmeBase" ] && readmeField=" \"readmeBase\": \"$readmeBase\","
linksField=" \"linksHash\": \"$(printf '%s\n' "$result" | hashLinkedFiles)\","
tmp="$OUT.tmp.$$"
printf '%s\n' "$result" \
	| sed "1 s|{|{\"version\": 1, \"source\": \"$REL\", \"sourceHash\": \"$srcHash\",$skillField$linksField$diffField$focusField$readmeField$testsField|" \
	> "$tmp" && mv "$tmp" "$OUT"
echo "generateDimDiagram: generated diagram and overview for $REL"
