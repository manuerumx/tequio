#!/usr/bin/env bash
# Live check for card drafts: a research card at Review whose agents wrote three card drafts to
# work/cards/. One draft is valid, one uses an OpenCode model that isn't allowed, and one has an id
# that's already on the board, so the valid ones are renumbered. Free: the fake executor runs the card.
#
#   scripts/live-check-drafts.sh            # creates ~/tequio-drafts-demo
#   scripts/live-check-drafts.sh <folder>   # somewhere else (not under the temp dir)
set -euo pipefail

TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${1:-$HOME/tequio-drafts-demo}"
if [ -e "$DEMO" ]; then
  echo "$DEMO already exists; remove it or pass another folder." >&2
  exit 1
fi
REPO="$DEMO/repo"
BOARD="$DEMO/.board"
tequio() { npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" --board "$BOARD" "$@"; }

mkdir -p "$REPO"
printf '# Demo repo for the Tequio card-drafts live check\n' > "$REPO/README.md"
git -C "$REPO" init -q -b main

cd "$DEMO"
tequio init --vault "" > /dev/null
sed -i.bak "s|^  allow: \[\] |  allow: [{ path: \"$REPO\" }] |" "$BOARD/config.yaml"
rm "$BOARD/config.yaml.bak"
grep -q "path: \"$REPO\"" "$BOARD/config.yaml" || { echo "Couldn't add $REPO to repos.allow in $BOARD/config.yaml." >&2; exit 1; }

cat > "$BOARD/cards/0001-triage-the-demo-issues.card.md" <<'EOF'
---
id: "0001"
title: "Triage the demo repo's issues"
type: research          # research | code | browse | mixed
status: ready           # backlog | ready | in_progress | waiting | review | done | failed
stage: null             # research | plan | implement | verify
gate_plan: false        # off for this check
repo: null
budget: null
cost_usd: 0
turns: 0
question: null
waiting_for: null
error: null
---
## Goal
Turn the demo repo's open issues into Tequio cards.

## Acceptance criteria
- [ ] One card per issue, added to the backlog.
EOF
cat > "$BOARD/cards/0002-existing-card.card.md" <<'EOF'
---
id: "0002"
title: "A card that was already on the board"
type: research
status: backlog
---
## Goal
Take id 0002 so the drafts get renumbered.
EOF

echo "Running card 0001 on the fake executor (free)…"
tequio run 1 --executor fake | tail -2

# What a real Implement stage would have written to work/cards/.
DRAFTS="$BOARD/runs/0001/work/cards"
mkdir -p "$DRAFTS"
cat > "$DRAFTS/0002-fix-the-greeting.card.md" <<EOF
---
id: "0002"
title: "#1 Fix the greeting"
type: code
status: backlog
repo: $REPO
stages: { research: { executor: opencode, model: opencode/glm-5.3-flash-free }, implement: { executor: opencode, model: opencode/deepseek-v4.1-flash-free } }
---
## Goal
Fix the greeting (issue #1). Runs before 0003.

## Acceptance criteria
- [ ] The greeting is fixed.
EOF
cat > "$DRAFTS/0003-document-the-greeting.card.md" <<'EOF'
---
id: "0003"
title: "#2 Document the greeting"
type: research
status: backlog
---
## Goal
Document the greeting (issue #2). Depends on 0002. Tracks #1234.

## Acceptance criteria
- [ ] A short doc.
EOF
cat > "$DRAFTS/0004-bad-model.card.md" <<'EOF'
---
id: "0004"
title: "#3 Uses a model that isn't allowed"
type: research
status: backlog
stages: { research: { executor: opencode, model: opencode/not-a-model } }
---
## Goal
This draft is left out.
EOF

cat <<EOF

Board ready at $BOARD: card 0001 is at Review with 3 drafts in runs/0001/work/cards/.

1. CLI: $ npm run tequio -- show 1 --board "$BOARD"
   Expect: "drafts:  2 to add (tequio add-drafts 0001); 1 invalid".
2. Board: $ npm run tequio -- serve --executor fake --board "$BOARD"
   Open the link, then card 0001. Click "Add 2 draft cards to Backlog…". The preview should show:
   - 0003 (was 0002) #1 Fix the greeting · code · Research GLM, Implement DeepSeek
   - 0004 (was 0003) #2 Document the greeting · research
   - "ids were taken", and 0004-bad-model.card.md left out (opencode/not-a-model is not on opencode.models)
   Click "Add 2 cards". Backlog now has 0003 and 0004, and card 0001 says "Added to Backlog: 0003, 0004."
3. Open 0004: its Goal says "Depends on 0003. Tracks #1234." (the reference moved, the issue number didn't).
   Open 0003: Settings show Research and Implement on the OpenCode models.
4. CLI: $ npm run tequio -- add-drafts 1 --board "$BOARD"
   Expect a refusal: no card drafts to add, with the bad-model draft's reason.
EOF
