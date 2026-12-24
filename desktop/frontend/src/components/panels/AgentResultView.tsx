import { Component, useId, useMemo, useState, type ReactNode } from "react";
import type { AgentEvidenceItem, AgentResult, BacktestResult, HkObserveResult, NewsRagResult, ObserveResult, StockRowView, WatchlistItem } from "../../types";
import { actionResultKind, normalizeScreenRows } from "../../lib/contracts";
import { agentHarnessExecutionLabel, agentHarnessLabel, MAX_AGENT_EVIDENCE_ITEMS } from "../../lib/agent";
import { StockList } from "../StockList";
import { RawJson } from "../RawJson";
import { BacktestResultView } from "./BacktestPanel";
import { NewsRagView } from "./NewsRagPanel";
import { ObserveResultView } from "./ObservePanel";
import { toHkSharedObserveResult } from "./hkObserveAdapter";
import { openExternalUrl } from "../../lib/tauri";
import { AgentMarkdown, type AgentCitations } from "./AgentMarkdown";

export const AGENT_RESULT_UNAVAILABLE_TEXT = "结果不可用";

interface ResultRenderBoundaryState {
  failed: boolean;
  result: AgentResult;
}

class ResultRenderBoundary extends Component<{
  children: ReactNode;
  result: AgentResult;
}, ResultRenderBoundaryState> {
  state: ResultRenderBoundaryState = { failed: false, result: this.props.result };

  static getDerivedStateFromError(): Partial<ResultRenderBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: { result: AgentResult },
    state: ResultRenderBoundaryState,
  ): Partial<ResultRenderBoundaryState> | null {
    return props.result === state.result ? null : { failed: false, result: props.result };
  }

  render() {
    return this.state.failed
      ? <p role="status">{AGENT_RESULT_UNAVAILABLE_TEXT}</p>
      : this.props.children;
  }
}

export function AgentResultView({
  result,
  watchlist,
  onToggleWatchlist,
  onOpenPersonalLearning,
  onSelectNextAction,
  reply = result.reply,
  replyClassName = "agent-final-reply",
}: {
  result: AgentResult;
  watchlist: WatchlistItem[];
  onToggleWatchlist: (item: StockRowView) => void;
  onOpenPersonalLearning?: (trigger: HTMLElement) => void;
  onSelectNextAction?: (action: string) => void;
  reply?: string;
  replyClassName?: string;
}) {
  const showDomain = hasDomainView(result);
  const citationPrefix = `agent-evidence-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const citations = useMemo(() => {
    const evidence = Array.isArray(result.evidence_summary) ? result.evidence_summary.slice(0, MAX_AGENT_EVIDENCE_ITEMS) : [];
    const ids = new Set<string>();
    const aliasToId = new Map<string, string>();
    evidence.forEach((item, index) => {
      if (!item) return;
      const eid = evidenceId(item, index);
      ids.add(eid);
      if (item.citation_id && /^C[1-9]\d*$/.test(item.citation_id)) {
        aliasToId.set(item.citation_id, eid);
      }
    });
    return { prefix: citationPrefix, ids, aliasToId };
  }, [citationPrefix, result.evidence_summary]);
  return (
    <div className="agent-result-stack">
      {result.task_plan && (
        <div className="agent-task-plan" role="status">
          <strong>任务计划 · {INTENT_LABELS[result.task_plan.task_type] || result.task_plan.task_type}</strong>
          <span>范围：{result.task_plan.securities.length ? result.task_plan.securities.join("、") : (result.task_plan.market === "hk" ? "港股" : "A 股")}</span>
          {result.task_plan.time_range?.label && <span>时间：{result.task_plan.time_range.label}</span>}
          {result.task_plan.required_tools.length > 0 && <span>工具：{result.task_plan.required_tools.map((tool) => TOOL_LABELS[tool] || tool).join(" → ")}</span>}
          {result.task_plan.evidence_requirements.length > 0 && <span>依据：{result.task_plan.evidence_requirements.join("；")}</span>}
          {result.task_plan.uncertainties.length > 0 && <span>待确认：{result.task_plan.uncertainties.join("；")}</span>}
        </div>
      )}
      {result.evidence_status && result.evidence_status.status !== "ready" && (
        <div className="agent-evidence-status" role="status">
          <strong>证据状态：{EVIDENCE_OVERALL_STATUS_LABELS[result.evidence_status.status] || result.evidence_status.status}</strong>
          {result.evidence_status.reason && <span>{result.evidence_status.reason}</span>}
        </div>
      )}
      {result.harness?.personal_learning?.applied && result.harness.personal_learning.version_id ? (
        <div className="agent-evidence-status" role="status">
          <strong>个人学习版本：{result.harness.personal_learning.version_id}</strong>
          <span>{result.harness.personal_learning.remote_sent ? "已脱敏随本次模型请求应用" : "仅本地应用"}</span>
          {onOpenPersonalLearning && <button type="button" className="agent-message-review" onClick={(event) => onOpenPersonalLearning(event.currentTarget)}>管理版本</button>}
        </div>
      ) : result.harness?.personal_learning?.enabled ? (
        <div className="agent-evidence-status" role="status">
          <strong>个人学习未用于本次回答</strong>
          <span>{result.harness.personal_learning.reason || (result.harness.personal_learning.paused ? "个人学习已暂停。" : "尚未满足自动生效门槛。")}</span>
          {onOpenPersonalLearning && <button type="button" className="agent-message-review" onClick={(event) => onOpenPersonalLearning(event.currentTarget)}>查看设置</button>}
        </div>
      ) : null}
      {reply && <div className={replyClassName}><AgentMarkdown text={reply} citations={citations} /></div>}
      {result.research_context && (
        <div className="agent-research-context" role="status">
          <strong>{result.research_context.stock_code} · {result.research_context.reused ? "沿用研究快照" : "本次研究快照"}</strong>
          <span>取证时间：{new Date(result.research_context.snapshot_at_epoch_ms).toLocaleString("zh-CN", { hour12: false })}</span>
          {result.research_context.reused && <span>本轮沿用已有证据；询问最新资料可重新读取缓存。</span>}
        </div>
      )}
      <ResultRenderBoundary result={result}>
        <AgentAnswerSections result={result} citations={citations} />
      </ResultRenderBoundary>
      {showDomain && (
        <ResultRenderBoundary result={result}>
          <AgentDomainResult
            result={result}
            watchlist={watchlist}
            onToggleWatchlist={onToggleWatchlist}
          />
        </ResultRenderBoundary>
      )}
      <ResultRenderBoundary result={result}>
        <AgentEvidenceAndNotes
          result={result}
          showRaw={!showDomain}
          citationPrefix={citationPrefix}
          onSelectNextAction={onSelectNextAction}
        />
      </ResultRenderBoundary>
    </div>
  );
}

function hasDomainView(result: AgentResult) {
  const kind = actionResultKind(result);
  if (kind === "backtest" || kind === "news" || kind === "observe") return true;
  if (["screen", "sector", "graph", "trend"].includes(kind)) {
    return (normalizeScreenRows(agentNestedResult(result, kind)) as StockRowView[]).length > 0;
  }
  return false;
}

function AgentDomainResult({ result, watchlist, onToggleWatchlist }: {
  result: AgentResult;
  watchlist: WatchlistItem[];
  onToggleWatchlist: (item: StockRowView) => void;
}) {
  const kind = actionResultKind(result);
  const nested = agentNestedResult(result, kind);
  if (kind === "backtest") return <BacktestResultView result={nested as unknown as BacktestResult} />;
  if (["screen", "sector", "graph", "trend"].includes(kind)) {
    const rows = normalizeScreenRows(nested) as StockRowView[];
    return rows.length
      ? <StockList items={rows} watchlist={watchlist} onToggleWatchlist={onToggleWatchlist} />
      : null;
  }
  if (kind === "news") return <NewsRagView result={nested as unknown as NewsRagResult} />;
  if (kind === "observe") {
    const observe = nested.market === "hk" && nested.security && Array.isArray(nested.history)
      ? toHkSharedObserveResult(nested as unknown as HkObserveResult)
      : nested as unknown as ObserveResult;
    return <ObserveResultView result={observe} />;
  }
  return null;
}

const INTENT_LABELS: Record<string, string> = {
  trend_analysis: "趋势分析",
  trend_screen: "趋势筛选",
  sector_analysis: "板块分析",
  portfolio_simulation: "组合回测",
  portfolio_backtest: "组合回测",
  stock_screen: "条件选股",
  stock_snapshot: "个股观察",
  stock_observe: "个股观察",
  stock_news: "消息研究",
  news_evidence: "研究证据检索",
  observe_then_news: "个股核验 + 证据检索",
  watchlist_action: "自选操作",
  watchlist_review: "自选观察",
  clarify: "需要补充问题",
  stock_research: "股票研究",
};
const TOOL_LABELS: Record<string, string> = {
  stock_observe: "个股观察",
  news_evidence: "研究证据检索",
  stock_screen: "条件选股",
  trend_screen: "趋势筛选",
  portfolio_backtest: "组合回测",
  watchlist_review: "自选观察",
};
const INTENT_META_LABELS: Record<string, string> = {
  quick: "快速",
  expert: "专家",
  research: "研报",
  recent: "近期",
  today: "今日",
};

function intentText(kind: string | undefined, action: string | undefined) {
  return INTENT_LABELS[kind || ""] || INTENT_LABELS[action || ""] || "股票研究";
}
function intentMeta(values: Array<string | null | undefined>) {
  return values.filter(Boolean).map((value) => INTENT_META_LABELS[value || ""] || "").filter(Boolean).join(" · ");
}

function evidenceId(item: AgentEvidenceItem, index: number) {
  return item.id && /^E[1-9]\d*$/.test(item.id) ? item.id : `E${index + 1}`;
}

const EVIDENCE_OVERALL_STATUS_LABELS: Record<string, string> = {
  ready: "证据可用",
  missing: "缺少可用证据",
  stale: "证据偏旧",
  community_only: "仅社区线索",
  unavailable: "原证据失效",
  partial_unavailable: "部分引用失效",
};
const EVIDENCE_DATA_STATUS_LABELS: Record<string, string> = {
  unavailable: "原证据失效",
  stale: "数据偏旧",
  missing: "证据缺失",
};
const EVIDENCE_STATUS_LABELS: Record<string, string> = {
  candidate: "候选数据，尚未核验", candidate_only: "候选数据，尚未核验", unverified: "尚未核验", verified: "已核验",
  official: "官方披露", official_disclosure: "官方披露", official_disclosure_unaudited: "官方披露，未经审计",
  metadata_only: "仅有披露线索，尚未核验",
};
const EVIDENCE_SOURCE_LABELS: Record<string, string> = {
  primary: "一手来源", policy_official: "政策/监管", official: "官方披露", official_filing: "官方公告", filing: "官方公告",
  financial_snapshot: "财务快照", candidate: "候选数据", news_media: "主流媒体", media: "媒体报道", news: "新闻报道",
  research_report: "研究报告", community: "社区线索", user_import: "用户资料",
};
const EVIDENCE_UNIT_LABELS: Record<string, string> = { million: "百万元", billion: "十亿元", percent: "%", per_share: "每股" };

function AgentAnswerSections({ result, citations }: { result: AgentResult; citations: AgentCitations }) {
  const sections = Array.isArray(result.answer_sections) ? result.answer_sections : [];
  const modelSections = Array.isArray(result.model_answer_sections) ? result.model_answer_sections : [];
  if (!sections.length && !modelSections.length) return null;
  return <>
    {sections.length > 0 && (
      <div className="agent-answer-sections">
        {sections.map((section, index) => (
          <article key={String(section.title || "section") + "-" + index}>
            <strong>{section.title || "结论"}</strong>
            {(section.bullets || []).map((bullet, bulletIndex) => <AgentMarkdown key={bulletIndex} text={bullet} citations={citations} />)}
          </article>
        ))}
      </div>
    )}
    {modelSections.length > 0 && (
      <div className="agent-model-answer-block">
        <div className="agent-model-answer-head">
          <strong>模型推断</strong>
          <span>按 [E#] 邻近引用本地证据，仍需核验原始数据</span>
        </div>
        <div className="agent-answer-sections agent-model-answer-sections">
          {modelSections.map((section, index) => (
            <article key={String(section.title || "model-section") + "-" + index}>
              <strong>{section.title || "研究推断"}</strong>
              {(section.bullets || []).map((bullet, bulletIndex) => <AgentMarkdown key={bulletIndex} text={bullet} citations={citations} />)}
            </article>
          ))}
        </div>
      </div>
    )}
  </>;
}

function EvidenceSourceCard({ item, id, citationPrefix }: { item: AgentEvidenceItem; id: string; citationPrefix: string }) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  let url = "";
  try {
    const parsed = new URL(item.url || "");
    if (["http:", "https:"].includes(parsed.protocol)) url = parsed.href;
  } catch { /* An absent or malformed source remains visible without an open action. */ }
  const openSource = async () => {
    if (!url || opening) return;
    setOpening(true);
    setError("");
    try { await openExternalUrl(url); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "原文暂时无法打开"); }
    finally { setOpening(false); }
  };
  const status = item.verification_status ? EVIDENCE_STATUS_LABELS[item.verification_status] || item.verification_status : "";
  const level = item.source_tier || item.level;
  const title = item.title || item.source || "证据";
  const audit = item.audit_status === "unaudited"
    ? item.verification_status === "official_disclosure_unaudited" ? "" : "未经审计"
    : item.audit_status;
  const dataStatusBadge = item.unavailable
    ? "原证据失效"
    : item.data_status ? EVIDENCE_DATA_STATUS_LABELS[item.data_status] || "" : "";
  const privacyBadge = item.remote_export_allowed === false ? "仅本地可见" : "";
  const displayId = item.citation_id && item.citation_id !== id ? `${id} / ${item.citation_id}` : id;
  return <article id={`${citationPrefix}-${id}`} tabIndex={-1}>
    <span>{`${displayId}${level && level !== "evidence" ? ` · ${EVIDENCE_SOURCE_LABELS[level] || level}` : ""}`}</span>
    <strong>{title}</strong>
    {item.summary && item.summary !== title && <p>{item.summary}</p>}
    {item.source && item.source !== title && item.source !== item.summary && <em>{item.source}</em>}
    {(item.published_at || item.document_id) && <em>披露日期：{item.published_at || "未提供"}</em>}
    {(status || audit || dataStatusBadge || privacyBadge || item.summary_kind === "article_summary") && <em>{[
      status,
      audit,
      dataStatusBadge,
      privacyBadge,
      item.summary_kind === "article_summary" ? "正文摘要" : "",
    ].filter(Boolean).join(" · ")}</em>}
    {url && <button className="agent-source-open" type="button" disabled={opening} onClick={openSource}>{opening ? "正在打开…" : "查看原文"}</button>}
    {error && <p role="status">{error}</p>}
    {(item.report_period || item.currency || item.unit) && (
      <details className="compact-context">
        <summary><span>证据详情</span></summary>
        <dl>
          {item.report_period && <div><dt>报告期</dt><dd>{item.report_period}</dd></div>}
          {item.currency && <div><dt>币种</dt><dd>{item.currency}</dd></div>}
          {item.unit && <div><dt>单位</dt><dd>{EVIDENCE_UNIT_LABELS[item.unit] || item.unit}</dd></div>}
        </dl>
      </details>
    )}
  </article>;
}

function AgentEvidenceAndNotes({
  result,
  showRaw,
  citationPrefix,
  onSelectNextAction,
}: {
  result: AgentResult;
  showRaw: boolean;
  citationPrefix: string;
  onSelectNextAction?: (action: string) => void;
}) {
  const toolCalls = Array.isArray(result.tool_calls) ? result.tool_calls : [];
  const allEvidence = Array.isArray(result.evidence_summary) ? result.evidence_summary : [];
  const evidence = allEvidence.slice(0, MAX_AGENT_EVIDENCE_ITEMS);
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const nextActions = Array.isArray(result.next_actions) ? result.next_actions : [];
  const harness = result.harness;
  const meta = result.intent ? intentMeta([result.intent.mode, result.intent.depth, result.intent.window]) : "";
  const hasProcess = Boolean(harness || result.intent || toolCalls.length || showRaw);
  if (!evidence.length && !warnings.length && !nextActions.length && !hasProcess) return null;
  return (
    <section className="agent-structured-result">
      {evidence.length > 0 && (
        <div className="agent-evidence-grid">
          {evidence.map((item, index) => (
            <EvidenceSourceCard key={String(item.document_id || item.title || "evidence") + "-" + index} item={item} id={evidenceId(item, index)} citationPrefix={citationPrefix} />
          ))}
        </div>
      )}
      {allEvidence.length > evidence.length && <p className="agent-evidence-limit-note">仅显示前 {MAX_AGENT_EVIDENCE_ITEMS} 条证据，更早的引用可能没有对应卡片。</p>}
      {warnings.length > 0 && (
        <div className="agent-warning-list">
          {warnings.map((warning, index) => <p key={index}>{warning}</p>)}
        </div>
      )}
      {nextActions.length > 0 && (
        onSelectNextAction ? (
          <div className="agent-next-actions" role="group" aria-label="继续提问建议">
            <span>可以继续：</span>
            {nextActions.map((action, index) => (
              <button key={`${action}-${index}`} type="button" onClick={() => onSelectNextAction(action)}>
                {action}
              </button>
            ))}
          </div>
        ) : <p className="agent-next-actions">可以继续：{nextActions.join("、")}</p>
      )}
      {hasProcess && (
        <details className="agent-process">
          <summary>本次过程</summary>
          {harness && (
            <div className="agent-harness-meta" aria-label="本次回答方法与模型状态">
              <span>方法</span>
              <strong>{agentHarnessLabel(harness.profile_id)}</strong>
              <em>{agentHarnessExecutionLabel(harness.profile_id, harness.model_used, harness.model)}</em>
            </div>
          )}
          {result.intent && (
            <div className="agent-intent-card">
              <span>任务理解</span>
              <strong>{intentText(result.intent.kind, result.action)}</strong>
              {meta && <em>{meta}</em>}
            </div>
          )}
          {toolCalls.length > 0 && (
            <div className="agent-tool-trace" aria-label="工具调用轨迹">
              {toolCalls.map((call, index) => (
                <article key={call.id || String(call.tool || "tool") + "-" + index} className={["agent-tool-call", call.status || "ok"].join(" ")}>
                  <span>{index + 1}</span>
                  <div>
                    <strong>{call.label || call.tool || "工具调用"}</strong>
                    <em>{call.output_summary || call.status || "已完成"}</em>
                  </div>
                  <b>{call.status || "ok"}</b>
                </article>
              ))}
            </div>
          )}
          {showRaw && <GenericAgentResult result={result} />}
        </details>
      )}
    </section>
  );
}

function agentNestedResult(result: AgentResult, kind: string): Record<string, unknown> {
  const data = asRecord(result.data);
  if (Object.keys(data).length) return data;
  if (kind === "backtest") return asRecord(result.backtest);
  if (kind === "news") return asRecord(result.news_rag);
  if (kind === "observe") return asRecord(result.observe);
  if (kind === "sector") return asRecord(result.sector_screen);
  if (kind === "graph") return asRecord(result.graph_screen);
  if (kind === "trend") return asRecord(result.trend_screen);
  return asRecord(result);
}

function GenericAgentResult({ result }: { result: unknown }) {
  return <RawJson result={result} enabled />;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
