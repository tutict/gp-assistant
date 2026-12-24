import { memo, type ReactNode } from "react";

export interface AgentCitations {
  prefix: string;
  ids: ReadonlySet<string>;
  aliasToId?: ReadonlyMap<string, string>;
}

// Single asterisks in formulas and *ST names are literal. Only local evidence becomes a link.
const inlineTokens = /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![\d*])\*(?!\s|ST)[^*\n]+(?<!\s)\*(?![\d*])|\[(?:E|C)\d+\])/g;

function inline(text: string, citations?: AgentCitations): ReactNode {
  return text.split(inlineTokens).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith("**")) return <strong key={index}>{inline(part.slice(2, -2), citations)}</strong>;
    if (part.startsWith("*")) return <em key={index}>{inline(part.slice(1, -1), citations)}</em>;
    const rawId = part.slice(1, -1);
    const canonicalId = citations?.ids.has(rawId)
      ? rawId
      : citations?.aliasToId?.get(rawId);
    if (!canonicalId || !citations?.ids.has(canonicalId)) return part;
    const targetId = `${citations.prefix}-${canonicalId}`;
    return (
      <a key={index} className="agent-inline-citation" href={`#${targetId}`} aria-label={`查看证据 ${rawId}`} onClick={event => {
        // The app owns hash navigation. Keep focus within this answer.
        event.preventDefault();
        const target = event.currentTarget.ownerDocument.getElementById(targetId);
        target?.scrollIntoView({ block: "nearest", inline: "nearest" });
        target?.focus({ preventScroll: true });
      }}>{part}</a>
    );
  });
}

function cells(line: string) {
  return line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, "|"));
}

const listItem = /^(?:[-+*]|(\d+)[.)])\s+(.+)$/;

// A small, line-oriented subset for research reports, including lightweight history and replay.
export const AgentMarkdown = memo(function AgentMarkdown({ text, citations }: { text: string; citations?: AgentCitations }) {
  const lines = String(text).split(/\r?\n/);
  const blocks: ReactNode[] = [];
  const paragraph: string[] = [];
  function flushParagraph() {
    if (!paragraph.length) return;
    blocks.push(<p key={blocks.length}>{inline(paragraph.join("\n"), citations)}</p>);
    paragraph.length = 0;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      flushParagraph();
      continue;
    }
    if (line.startsWith("```")) {
      flushParagraph();
      const start = ++i;
      while (i < lines.length && lines[i].trim() !== "```") i++;
      blocks.push(<pre key={blocks.length} tabIndex={0}><code>{lines.slice(start, i).join("\n")}</code></pre>);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      const Heading = heading[1].length <= 2 ? "h3" : "h4";
      blocks.push(<Heading key={blocks.length}>{inline(heading[2], citations)}</Heading>);
      continue;
    }
    const item = listItem.exec(line);
    if (item) {
      flushParagraph();
      const ordered = Boolean(item[1]);
      const items = [<li key={i}>{inline(item[2], citations)}</li>];
      while (i + 1 < lines.length) {
        const next = listItem.exec(lines[i + 1].trim());
        if (!next || Boolean(next[1]) !== ordered) break;
        items.push(<li key={++i}>{inline(next[2], citations)}</li>);
      }
      blocks.push(ordered
        ? <ol key={blocks.length} start={Number(item[1])}>{items}</ol>
        : <ul key={blocks.length}>{items}</ul>);
      continue;
    }
    if (line.includes("|") && lines[i + 1]?.includes("|")) {
      const headers = cells(line);
      const separator = cells(lines[i + 1]);
      if (headers.length > 1 && headers.length === separator.length && separator.every(cell => /^:?-+:?$/.test(cell))) {
        flushParagraph();
        const align = separator.map(cell => cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : undefined);
        const rows: string[][] = [];
        i++;
        while (lines[i + 1]?.includes("|")) {
          const row = cells(lines[i + 1]);
          if (row.length !== headers.length) break;
          rows.push(row);
          i++;
        }
        blocks.push(
          <div className="agent-markdown-table" key={blocks.length} role="region" aria-label="数据表格" tabIndex={0}>
            <table>
              <thead><tr>{headers.map((cell, col) => <th key={col} scope="col" data-align={align[col]}>{inline(cell, citations)}</th>)}</tr></thead>
              <tbody>{rows.map((row, index) => (
                <tr key={index}>{row.map((cell, col) => <td key={col} data-align={align[col]}>{inline(cell, citations)}</td>)}</tr>
              ))}</tbody>
            </table>
          </div>,
        );
        continue;
      }
    }
    paragraph.push(lines[i]);
  }
  flushParagraph();
  return <div className="agent-markdown">{blocks}</div>;
});
