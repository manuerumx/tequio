import DOMPurify from "dompurify";
import { marked } from "marked";

let mode: "sanitize" | "escape" | null = null;
/** Set while rendering a card's output: where its browser screenshots are served. */
let screenshotBase: string | null = null;
const SCREENSHOT = /^(?:\.\/)?browser\/([\w.-]+\.(?:png|jpe?g))$/i;

const PROBE = '<b>ok</b><script>bad()</script><img src="x" onerror="bad()"><a href="javascript:bad()">x</a>';

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/**
 * Check once that DOMPurify really sanitizes in this DOM. Some DOM
 * implementations claim support but let scripts through; then everything is
 * shown as escaped text instead (fail closed).
 */
function setup(): "sanitize" | "escape" {
  if (mode) return mode;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
    if (node.tagName === "IMG") {
      const src = node.getAttribute("src") ?? "";
      const shot = SCREENSHOT.exec(src);
      // Only data: images and the card's own screenshots; anything remote could beacon out.
      if (shot && screenshotBase && !shot[1]!.startsWith(".")) node.setAttribute("src", `${screenshotBase}/${encodeURIComponent(shot[1]!)}`);
      else if (!src.startsWith("data:")) node.remove();
    }
  });
  const probe = DOMPurify.isSupported ? DOMPurify.sanitize(PROBE) : "";
  mode = probe.includes("<b>ok</b>") && !/script|onerror|javascript:|<img/i.test(probe) ? "sanitize" : "escape";
  if (mode === "escape") console.warn("Tequio: HTML sanitizing is not working in this browser; showing Markdown as plain text.");
  return mode;
}

/**
 * Agent output is built from web pages, so it is untrusted: render Markdown,
 * then sanitize. Links open in a new tab without a referrer, and remote
 * images are dropped so a page can't beacon out when you read a report.
 */
export function renderMarkdown(text: string, opts: { cardId?: string } = {}): string {
  if (setup() === "escape") return `<pre class="markdown--plain">${escapeHtml(text)}</pre>`;
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  screenshotBase = opts.cardId ? `/api/cards/${encodeURIComponent(opts.cardId)}/browser` : null;
  try {
    return DOMPurify.sanitize(html, {
      FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed"],
      FORBID_ATTR: ["style"],
    });
  } finally {
    screenshotBase = null;
  }
}

/** For tests: forget the probe result. */
export function resetMarkdownForTests(): void {
  mode = null;
}
