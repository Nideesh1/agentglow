/**
 * A small, safe markdown subset for chat messages (the Sessions page): parsed into plain data, rendered by React as
 * elements (MessageMarkdown.tsx), never as HTML, so a message can not inject markup or scripts. Links keep only http(s) and
 * mailto URLs. Pure and dependency-free (unit-tested from cli/test with Node's type stripping).
 *
 * Blocks: fenced code (``` or ~~~, with a language), headings (#..######), bullet / numbered lists (one level),
 * quotes, rules, paragraphs (single line breaks kept). Inline: `code`, **strong** / __strong__, *em* / _em_,
 * ~~strike~~, [text](url), bare http(s) URLs.
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong" | "em" | "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "br" };

export type Block =
  | { t: "code"; lang: string; v: string }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "list"; ordered: boolean; start: number; items: Inline[][] }
  | { t: "quote"; c: Block[] }
  | { t: "hr" }
  | { t: "p"; c: Inline[] };

/** http(s) / mailto URLs only (no javascript:, data:, ...); null otherwise. */
export function safeHref(url: string): string | null {
  const u = url.trim();
  return /^(https?:\/\/|mailto:)[^\s<>"']+$/i.test(u) ? u : null;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^ {0,3}[-*+]\s+(.*)$/;
const ORDERED = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0] === "`" ? "`" : "~"}{${fence[1].length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i])) body.push(lines[i++]);
      i++; // the closing fence (or the end: an unclosed block runs to the end of the message)
      out.push({ t: "code", lang: fence[2], v: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: "h", level: h[1].length, c: parseInline(h[2]) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])![1]);
      out.push({ t: "quote", c: parseMarkdown(body.join("\n")) });
      continue;
    }
    const b = BULLET.exec(line);
    const o = ORDERED.exec(line);
    if (b || o) {
      const re = b ? BULLET : ORDERED;
      const items: string[][] = [];
      while (i < lines.length) {
        const m = re.exec(lines[i]);
        if (m) items.push([b ? m[1] : m[2]]);
        else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length) items[items.length - 1].push(lines[i].trim());
        else break; // a blank line or anything else ends the list
        i++;
      }
      out.push({ t: "list", ordered: !b, start: o ? Number(o[1]) : 1, items: items.map((it) => parseInline(it.join("\n"))) });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !QUOTE.test(lines[i]) && !BULLET.test(lines[i]) && !ORDERED.test(lines[i]) && !RULE.test(lines[i])) para.push(lines[i++]);
    out.push({ t: "p", c: parseInline(para.join("\n")) });
  }
  return out;
}

// earliest match wins; order breaks ties (code first: nothing is parsed inside it)
const INLINE: { re: RegExp; make: (m: RegExpExecArray) => Inline | null }[] = [
  { re: /(`+)([\s\S]+?)\1(?!`)/, make: (m) => ({ t: "code", v: m[2].replace(/^ (.*) $/s, "$1") }) },
  { re: /\[([^\]\n]+)\]\(([^()\s]+)\)/, make: (m) => (safeHref(m[2]) ? { t: "link", href: safeHref(m[2])!, c: parseInline(m[1]) } : null) },
  { re: /https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]]/, make: (m) => ({ t: "link", href: m[0], c: [{ t: "text", v: m[0] }] }) },
  { re: /\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__/, make: (m) => ({ t: "strong", c: parseInline(m[1] ?? m[2]) }) },
  { re: /~~(?=\S)([\s\S]*?\S)~~/, make: (m) => ({ t: "del", c: parseInline(m[1]) }) },
  { re: /\*(?=[^\s*])([^*\n]*?[^\s*])\*|(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/, make: (m) => ({ t: "em", c: parseInline(m[1] ?? m[2]) }) },
  { re: /\n/, make: () => ({ t: "br" }) },
];

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let rest = src;
  const text = (v: string) => {
    if (!v) return;
    const last = out[out.length - 1];
    if (last && last.t === "text") last.v += v;
    else out.push({ t: "text", v });
  };
  while (rest) {
    let best: { at: number; len: number; node: Inline | null } | null = null;
    for (const { re, make } of INLINE) {
      const m = re.exec(rest);
      if (m && (!best || m.index < best.at)) best = { at: m.index, len: m[0].length, node: make(m) };
    }
    if (!best) {
      text(rest);
      break;
    }
    text(rest.slice(0, best.at));
    if (best.node) out.push(best.node);
    else text(rest.slice(best.at, best.at + best.len)); // a link with an unsafe URL stays plain text
    rest = rest.slice(best.at + best.len);
  }
  return out;
}
