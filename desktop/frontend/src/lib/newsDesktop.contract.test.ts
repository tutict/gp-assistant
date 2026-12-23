import { describe, expect, it } from "vitest";
const nodeFs = "node:fs";
const { readFileSync } = await import(nodeFs);
const css = [
  readFileSync(new URL("../styles/research.css", import.meta.url), "utf8"),
  readFileSync(new URL("../styles/news-desk.css", import.meta.url), "utf8"),
].join("\n");
const panel = readFileSync(new URL("../components/panels/NewsRagPanel.tsx", import.meta.url), "utf8");
function lastRule(selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rules = [...css.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "g"))];
  expect(rules.length, selector).toBeGreaterThan(0);
  return rules.map((rule) => rule[1]).join("\n");
}
describe("desktop research reading contract", () => {
  it("keeps a 184px stock rail and the reading column when evidence opens", () => {
    expect(lastRule(".research-workspace .research-columns")).toContain("grid-template-columns: 184px minmax(0, 1fr)");
    expect(lastRule(".research-workspace .research-columns:has(.research-evidence.has-selection)")).toContain("grid-template-columns: 184px minmax(0, 1fr)");
  });
  it("limits and centers the reading region at 960px", () => {
    expect(lastRule(".research-workspace .research-stream-body")).toContain("max-width: 960px");
    expect(lastRule(".research-workspace .research-stream-body")).toContain("margin-inline: auto");
  });
  it("uses a 420px right detail sheet with full phone height", () => {
    expect(css).toContain("width: min(420px, 100%)");
    expect(lastRule(".research-surface-sheet")).toContain("height: 100dvh");
    expect(lastRule(".research-surface-sheet")).toContain("var(--safe-top)");
    expect(lastRule(".research-surface-sheet")).toContain("var(--safe-bottom)");
  });
  it("docks desktop evidence beside the message reader without replacing mobile sheets", () => {
    expect(lastRule(".research-workspace .research-columns-with-evidence")).toContain("grid-template-columns: 184px minmax(0, 1fr) 300px");
    expect(lastRule(".research-workspace .research-columns-with-evidence .research-evidence-dock")).toContain("overflow: auto");
    expect(css).toContain(".research-surface-sheet .research-evidence.has-selection");
    expect(panel).toContain('label={citation ? "引用证据检查器" : "研究问答"}');
    expect(panel).toContain('aria-label="关闭证据检查器"');
  });
  it("keeps the desktop message timeline rail visible", () => {
    expect(lastRule(".research-workspace .research-event-list::before")).not.toContain("content: none");
    expect(lastRule(".research-workspace .research-event-list::before")).toContain("content: \"\"");
  });
  it("shows dated four-part brief metrics above the message stream", () => {
    expect(panel).toContain('<h2 id="research-daily-brief-title">今日摘要</h2>');
    expect(panel).toContain("research-brief-inline-counts");
    expect(panel).toContain('className="research-brief-article-count"');
    expect(panel).toContain('className="research-brief-datetime"');
  });
  it("removes only the redundant desktop composer title row", () => {
    expect(lastRule(".research-question-surface .research-composer-label")).toContain("display: none");
    expect(panel).toContain('aria-label="研究问题"');
  });
  it("keeps reference history buttons at the dense touch target", () => {
    expect(lastRule(".research-citation-history button")).toContain("width: var(--touch-dense)");
    expect(lastRule(".research-citation-history button")).toContain("height: var(--touch-dense)");
  });
  it("keeps composer and answers in the question surface", () => {
    const surface = panel.indexOf('className="research-question-surface"');
    const composer = panel.indexOf('<form className="research-composer"');
    expect(composer).toBeGreaterThan(surface);
    expect(lastRule(".research-question-surface .research-composer")).toContain("position: sticky");
    expect(lastRule(".research-question-surface[hidden]")).toContain("display: none");
  });
  it("shows at most two summary lines in the message preview", () => {
    expect(lastRule(".research-event-summary")).toContain("-webkit-line-clamp: 2");
    expect(lastRule(".research-event-summary")).toContain("overflow: hidden");
  });
  it("groups messages by date with a restrained timeline rail", () => {
    expect(lastRule(".research-workspace .research-event-list::before")).toContain('content: ""');
    expect(panel).toContain('label: date || "日期未提供"');
    expect(panel).not.toContain('label: "利好线索"');
  });
  it("keeps the brief lightweight and hides a completely empty brief", () => {
    expect(lastRule(".research-stat")).toContain("border: 0");
    expect(lastRule(".research-stat")).toContain("background: transparent");
    expect(panel).toContain('visibleMessages.length > 0 && <section className="research-daily-brief"');
    expect(panel).not.toContain("props.documents");
  });
  it("keeps full evidence excerpts readable without a tiny nested scroll region", () => {
    expect(lastRule(".research-surface-sheet .research-evidence-card blockquote")).toContain("max-height: none");
    expect(lastRule(".research-surface-sheet .research-evidence-card blockquote")).toContain("font-size: var(--research-body)");
    expect(lastRule(".research-scope-tag")).toContain("font-size: var(--fs-caption)");
  });
});
