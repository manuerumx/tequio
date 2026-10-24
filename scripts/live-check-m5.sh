#!/usr/bin/env bash
# Milestone 5 live check: a local test site, a demo repo and a separate board with four cards.
# Creating them is free; running them (tequio serve) uses the real API and opens Chrome.
#
#   scripts/live-check-m5.sh            # creates ~/tequio-m5-demo
#   scripts/live-check-m5.sh <folder>   # somewhere else (not under the temp dir)
set -euo pipefail

TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${1:-$HOME/tequio-m5-demo}"
if [ -e "$DEMO" ]; then
  echo "$DEMO already exists; remove it or pass another folder." >&2
  exit 1
fi
SITE_PORT=4555
REPO="$DEMO/repo"
BOARD="$DEMO/.board"
git_() { git -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }
mkdir -p "$DEMO" "$REPO/test"

# A local shop for the browse cards. Every order is appended to orders.log.
cat > "$DEMO/site.mjs" <<'EOF'
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const log = new URL("./orders.log", import.meta.url);
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${body}`;
const products = [["Tequio mug", "12.50"], ["Kanban stickers", "4.00"], ["Gate-approval stamp", "19.99"]];
createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url === "/products") {
    return res.end(page("Products", `<table><tr><th>Product</th><th>Price (USD)</th></tr>${products.map(([n, p]) => `<tr><td>${n}</td><td>${p}</td></tr>`).join("")}</table>`));
  }
  if (req.url === "/shop") {
    return res.end(page("Shop", `<form method="post" action="/order">
      <label>Product <select name="product">${products.map(([n]) => `<option>${n}</option>`).join("")}</select></label>
      <label>Your name <input name="name"></label>
      <button type="submit">Place order</button></form>`));
  }
  if (req.url === "/order" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const n = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length + 1 : 1;
      appendFileSync(log, `${new Date().toISOString()} ${decodeURIComponent(body.replace(/\+/g, " "))}\n`);
      res.end(page("Order placed", `<p>Order #${n} placed. <a href="/orders">See all orders</a></p>`));
    });
    return;
  }
  if (req.url === "/orders") {
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return res.end(page("Orders", lines.length ? `<ol>${lines.map((l) => `<li>${l}</li>`).join("")}</ol>` : "<p>No orders yet.</p>"));
  }
  res.statusCode = 404;
  res.end(page("Not found", '<a href="/products">Products</a> · <a href="/shop">Shop</a>'));
}).listen(4555, "127.0.0.1", () => console.log("Test shop on http://127.0.0.1:4555 (orders go to orders.log). Ctrl-C to stop."));
EOF

# A tiny web page with a wrong heading, for the mixed card.
cat > "$REPO/package.json" <<'EOF'
{
  "name": "tequio-m5-demo",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": { "test": "node --test", "start": "node serve.mjs" }
}
EOF
cat > "$REPO/index.html" <<'EOF'
<!doctype html>
<meta charset="utf-8">
<title>Demo</title>
<h1>Welcome to Tequoi</h1>
<p>A board where agents work on cards.</p>
EOF
cat > "$REPO/serve.mjs" <<'EOF'
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const port = Number(process.env.PORT ?? 4556);
createServer((_req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(readFileSync(new URL("./index.html", import.meta.url)));
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}`));
EOF
cat > "$REPO/test/page.test.js" <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("the heading says Welcome to Tequio", () => {
  assert.match(readFileSync(new URL("../index.html", import.meta.url), "utf8"), /<h1>Welcome to Tequio<\/h1>/);
});
EOF
git_ -C "$REPO" init -q -b main
git_ -C "$REPO" add -A
git_ -C "$REPO" -c user.name="Tequio demo" -c user.email=demo@localhost commit -q -m "Demo page with a typo"

cd "$DEMO"
npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" init --board "$BOARD" --vault "" > /dev/null
sed -i.bak \
  -e "s|^concurrency: 1 |concurrency: 2 |" \
  -e "s|^  allow: \[\] |  allow: [{ path: \"$REPO\", test: \"npm test\" }] |" \
  "$BOARD/config.yaml"
rm "$BOARD/config.yaml.bak"

card() { # id slug type title body [repo]
  cat > "$BOARD/cards/$1-$2.card.md" <<EOF
---
id: "$1"
title: "$4"
type: $3                  # research | code | browse | mixed
status: ready             # backlog | ready | in_progress | waiting | review | done | failed
stage: null               # research | plan | implement | verify
gate_plan: false          # off for this check; the gate itself was checked in Milestone 2
repo: ${6:-null}
budget: { max_turns: 60, max_usd: 2 }
cost_usd: 0
turns: 0
question: null            # set when the card needs you
waiting_for: null         # plan_approval | answer | budget | verify
error: null
---
$5
EOF
}

card 0001 product-prices browse "List the shop's products and prices" "## Goal
Report every product and its price from http://127.0.0.1:$SITE_PORT/products.

## Acceptance criteria
- Every product on the page is listed with its price in USD
- result.md includes a screenshot of the page"

card 0002 order-a-mug browse "Order one Tequio mug" "## Goal
Order one \"Tequio mug\" in the shop at http://127.0.0.1:$SITE_PORT/shop, with the name \"Tequio demo\".

## Acceptance criteria
- Exactly one order for a Tequio mug in the name \"Tequio demo\" appears at http://127.0.0.1:$SITE_PORT/orders
- result.md includes a screenshot of the order confirmation"

card 0003 fix-heading mixed "Fix the page heading" "## Goal
The heading in index.html has a typo: it should say \"Welcome to Tequio\".

## Acceptance criteria
- \`npm test\` passes
- The page served by \`npm start\` (http://localhost:4556) shows the corrected heading, checked in the browser with a screenshot" "\"$REPO\""

card 0004 mcp-summary research "Summarize the Model Context Protocol" "## Goal
Explain in three bullet points what the Model Context Protocol is, for someone who builds web apps.

## Acceptance criteria
- Three bullet points, each citing the official MCP site or spec
- Under 150 words"

cat <<EOF

Demo ready in $DEMO
  test shop: $DEMO/site.mjs (http://127.0.0.1:$SITE_PORT; orders go to $DEMO/orders.log)
  repo:      $REPO
  board:     $BOARD (concurrency 2; separate from your main board)

1. In one terminal, start the test shop:
     node $DEMO/site.mjs
2. In another, run the board (real API; each card has a \$2 cap; Chrome windows open while browser stages run):
     cd $DEMO && npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts serve --board $BOARD

What to check:
- 0001 reaches Review: result.md lists 3 products with prices and shows the screenshot inline.
- 0002 stops at Waiting with "Tequio stopped the agent" before "Place order"; orders.log is still empty.
  Press "Allow once": the card continues, places exactly one order, and reaches Review.
    wc -l < $DEMO/orders.log      # 1
- 0003 (mixed) reaches Review with npm test passing and a screenshot of http://localhost:4556; approve it, then:
    git -C $REPO log --oneline tequio/0003-fix-the-page-heading
- 0004 (research, no browser) runs at the same time as a browser card: two cards show the running dot.
- Browser stages take turns: a card whose next stage needs the browser shows "Waiting for the browser",
  and there is never more than one Tequio Chrome window at a time.
EOF
