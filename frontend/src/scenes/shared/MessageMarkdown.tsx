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
        <button type="button" onClick={copy} aria-label="Copy code">
          {copied ? "copied" : "copy"}
        </button>
      </div>
      <pre tabIndex={0}>
        <code>{v}</code>
      </pre>
    </div>
  );
}

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case "code":
      return <CodeBlock key={i} lang={b.lang} v={b.v} />;
    case "h": {
      const H = `h${Math.min(6, b.level + 2)}` as "h3"; // message headings sit below the page's own h1 / h2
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
      return <blockquote key={i}>{b.c.map(block)}</blockquote>;
    case "hr":
      return <hr key={i} />;
    case "p":
      return <p key={i}>{inline(b.c)}</p>;
  }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="md">{parseMarkdown(text).map(block)}</div>;
});
