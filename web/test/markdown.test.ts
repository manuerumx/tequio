// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import DOMPurify from "dompurify";
import { renderMarkdown, resetMarkdownForTests } from "../src/markdown";

describe("renderMarkdown", () => {
  it("renders GitHub-flavored Markdown", () => {
    const html = renderMarkdown("# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- item");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<table>");
    expect(html).toContain("<li>item</li>");
  });

  it("strips scripts, event handlers, styles and forms from agent output", () => {
    const html = renderMarkdown(
      'Hi <script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">x</a><div style="position:fixed">o</div><form><input></form><iframe src="https://e.com"></iframe>',
    );
    expect(html).not.toMatch(/script|onerror|javascript:|style=|<form|<input|<iframe/);
  });

  it("drops remote images but keeps inline ones", () => {
    expect(renderMarkdown("![t](https://tracker.example/p.gif)")).not.toContain("<img");
    expect(renderMarkdown("![t](data:image/png;base64,AAAA)")).toContain('<img src="data:image/png;base64,AAAA"');
  });

  it("shows a card's own screenshots, and only when rendering that card's output", () => {
    expect(renderMarkdown("![Order page](browser/page-1.png)", { cardId: "0007" })).toContain('<img src="/api/cards/0007/browser/page-1.png" alt="Order page">');
    expect(renderMarkdown("![x](./browser/shot.JPG)", { cardId: "0007" })).toContain('src="/api/cards/0007/browser/shot.JPG"');
    expect(renderMarkdown("![x](browser/page-1.png)")).not.toContain("<img");
    for (const src of ["browser/../state.json", "browser/x.svg", "/api/cards/0008/browser/a.png", "../browser/a.png", "browser/.x.png"]) {
      expect(renderMarkdown(`![x](${src})`, { cardId: "0007" })).not.toContain("<img");
    }
  });

  it("opens links in a new tab without a referrer", () => {
    expect(renderMarkdown("[Qdrant](https://qdrant.tech)")).toBe(
      '<p><a href="https://qdrant.tech" target="_blank" rel="noopener noreferrer">Qdrant</a></p>\n',
    );
  });

  it("falls back to escaped text when the DOM doesn't sanitize properly", () => {
    resetMarkdownForTests();
    const real = DOMPurify.sanitize;
    const spy = vi.spyOn(DOMPurify, "sanitize").mockImplementation(((dirty: string) => dirty) as typeof real);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(renderMarkdown("**x** <script>bad()</script>")).toBe('<pre class="markdown--plain">**x** &lt;script&gt;bad()&lt;/script&gt;</pre>');
    spy.mockRestore();
    warn.mockRestore();
    resetMarkdownForTests();
    expect(renderMarkdown("**x**")).toBe("<p><strong>x</strong></p>\n");
  });
});
