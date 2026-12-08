/** Renders markdown.ts's parsed blocks as React elements (no HTML strings anywhere: text is always escaped). */
import { memo, useState, type ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "./markdown";

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return n.v;
      case "code":
        return <code key={i}>{n.v}</code>;
      case "strong":
        return <strong key={i}>{inline(n.c)}</strong>;
      case "em":
        return <em key={i}>{inline(n.c)}</em>;
      case "del":
        return <del key={i}>{inline(n.c)}</del>;
      case "link":
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
            {inline(n.c)}
          </a>
        );
      case "br":
        return <br key={i} />;
    }
  });
}

function CodeBlock({ lang, v }: { lang: string; v: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    try {
      void navigator.clipboard?.writeText(v).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      });
    } catch {
      /* clipboard blocked: the text stays selectable */
    }
  };
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{lang || "code"}</span>
        <button type="button" onClick={copy} aria-label={copied ? "Copied" : `Copy ${lang || "code"} block`} data-copied={copied || undefined}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            {copied ? (
              <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            ) : (
              <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <rect x="5.5" y="5.5" width="8" height="8" rx="1.8" />
                <path d="M10.5 3.5v-.2a1.8 1.8 0 0 0-1.8-1.8H4.3a1.8 1.8 0 0 0-1.8 1.8v4.4a1.8 1.8 0 0 0 1.8 1.8h.2" />
              </g>
            )}
          </svg>
          <span aria-hidden>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      {/* a scroll region: focusable so a keyboard can scroll a long line sideways */}
      <pre tabIndex={0}>
        <code>{v}</code>
      </pre>
    </div>
  );
}

/** heading levels start at h3 under the page's h1 / h2: a message's biggest heading is h3, the rest follow without gaps */
function block(b: Block, i: number, top = 1): ReactNode {
  switch (b.t) {
    case "code":
      return <CodeBlock key={i} lang={b.lang} v={b.v} />;
    case "h": {
      const H = `h${Math.min(6, Math.max(3, b.level - top + 3))}` as "h3";
      return <H key={i}>{inline(b.c)}</H>;
    }
    case "list":
      return b.ordered ? (
        <ol key={i} start={b.start}>
          {b.items.map((it, k) => (
            <li key={k}>{inline(it)}</li>
          ))}
        </ol>
      ) : (
        <ul key={i}>
          {b.items.map((it, k) => (
            <li key={k}>{inline(it)}</li>
          ))}
        </ul>
      );
    case "quote":
      return <blockquote key={i}>{b.c.map((q, k) => block(q, k, top))}</blockquote>;
    case "hr":
      return <hr key={i} />;
    case "p":
      return <p key={i}>{inline(b.c)}</p>;
  }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = parseMarkdown(text);
  const top = Math.min(6, ...blocks.map((b) => (b.t === "h" ? b.level : 6)));
  return <div className="md">{blocks.map((b, i) => block(b, i, top))}</div>;
});
