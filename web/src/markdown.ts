import DOMPurify from "dompurify";
import { marked } from "marked";

let mode: "sanitize" | "escape" | null = null;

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
    if (node.tagName === "IMG" && !(node.getAttribute("src") ?? "").startsWith("data:")) {
      node.remove();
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
export function renderMarkdown(text: string): string {
  if (setup() === "escape") return `<pre class="markdown--plain">${escapeHtml(text)}</pre>`;
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed"],
    FORBID_ATTR: ["style"],
  });
}

/** For tests: forget the probe result. */
export function resetMarkdownForTests(): void {
  mode = null;
}
