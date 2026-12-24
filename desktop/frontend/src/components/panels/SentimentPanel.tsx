import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Menu, Play, RefreshCw, Search, Send, X } from "lucide-react";
import type { LlmSettings, ScreenCriteria, WatchlistItem } from "../../types";
import { buildSentimentParameterProposal, formatSentimentFieldValue, sentimentFieldLabel, type SentimentParameterProposal } from "../../lib/evolutionPolicy";
import { getSentimentStrategies, getSentimentStrategyVersions, rollbackSentimentStrategy, saveSentimentStrategy, setSentimentStrategyStatus, validateSentimentStrategy, type SentimentStrategy, type SentimentStrategyVersion } from "../../lib/evolution";
import type { SentimentEvidence, SentimentSnapshot, SentimentTimelinePoint } from "../../types/sentiment";
import { normalizeStockCode, normalizeStockCodeForMarket } from "../../lib/format";
import { buildLlmConfig } from "../../lib/contracts";
import { useSentiment } from "../../hooks/useSentiment";
import { useNewsMobile, useReadingScroll } from "./useNewsDesk";
import { useMobileComposer } from "../../hooks/useMobileComposer";
import {
  chartBounds,
  chartMarkBottom,
  evidenceNotes,
  formatMetric,
  metricEntries,
  metricIncludesZero,
  safeHttpUrl,
  sentimentCivilDate,
  sourceHostLabel,
  type MetricReferenceId,
} from "../../lib/sentimentView";
import { StockCodeInput } from "../StockCodeInput";
import { LlmSettingsPanel } from "./LlmSettingsPanel";
import { Sheet } from "../ui/Sheet";
import type { MarketCapability } from "../../lib/marketDomain";
import { MarketCapabilityStatus } from "../ui/MarketCapabilityStatus";
import { marketCapabilityLabel } from "../../lib/marketDomain";
import { ResearchMore } from "./ResearchMore";
import { useWorkspaceCredentialsReady, useWorkspaceState } from "../../hooks/useWorkspace";

const NewsRagPanel = lazy(async () => ({ default: (await import("./NewsRagPanel")).NewsRagPanel }));
type WorkspaceView = "sources" | "sentiment";
interface Props {
  llmSettings?: LlmSettings | null;
  onLlmSettingsChange?: import("../../lib/llmCredentialStore").LlmSettingsSetter;
  watchlist?: WatchlistItem[];
  initialCode?: string;
  initialCodeRequestId?: number;
  initialView?: WorkspaceView;
  onAskAgent?: (prompt: string) => void;
  onGoToScreen?: () => void;
  marketCapabilities?: MarketCapability[] | null;
  marketCapabilityError?: string | null;
  market?: "cn" | "hk";
  criteria?: ScreenCriteria;
  onApplyScreenCriteria?: (criteria: ScreenCriteria) => void;
}
interface ResearchHeaderTools {
  stockCode: string;
  refreshing: boolean;
  vectorReady: boolean;
  onRefresh: () => void;
  onOpenKnowledge: () => void;
  onOpenInbox: () => void;
}
const dimensionLabels = { messages: "消息情绪", price: "价格与成交量", industry: "行业情绪" };
const timelineMetrics = {
  sentiment_balance: "情绪净值", discussion_count: "讨论热度", close: "收盘价",
  volume: "成交量", industry_return: "行业涨跌幅", industry_breadth: "行业上涨占比",
};
type TimelineMetric = keyof typeof timelineMetrics;
const metricLabels: Record<string, string> = {
  fact_count: "事实事件数", verified_fact_count: "已核验事实数", discussion_count: "讨论数", positive_count: "正面数", negative_count: "负面数",
  positive_ratio: "正面占比", negative_ratio: "负面占比", sentiment_balance: "情绪净值", discussion_balance: "讨论情绪净值", sentiment_change_7d: "近 7 天情绪变化",
  heat_percentile: "历史热度分位", discussion_change_7d_pct: "近 7 天讨论变化（%）", baseline_sentiment_balance: "历史基准情绪",
  price_return_30d_pct: "30 天收益（%）", price_return_7d_pct: "7 天收益（%）", volume_change_7d_pct: "7 天成交量变化（%）", latest_close: "最新收盘价",
  industry_return_pct: "行业当日收益（%）", industry_return_30d_pct: "行业 30 天收益（%）", industry_return_7d_pct: "行业 7 天收益（%）", industry_breadth_pct: "行业上涨占比（%）", industry_coverage_pct: "行业覆盖率（%）",
};
const gateLabels = { messages: "消息样本不足", price: "行情样本不足", industry: "行业样本不足", historical_heat: "历史热度样本不足" };
const referenceLabels: Record<string, string> = { M1: "消息指标", M2: "量价指标", M3: "行业指标" };

function strategyIdFromName(name: string, stage: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "default";
  return `sentiment-${stage}-${slug}`;
}

export function sentimentTime(value: number) {
  return new Date(value < 1e12 ? value * 1000 : value).toLocaleString("zh-CN", { hour12: false });
}
function number(value: number | null | undefined, digits = 2) {
  return value == null || !Number.isFinite(value) ? "缺失" : value.toLocaleString("zh-CN", { maximumFractionDigits: digits });
}
function referenceLabel(id: string) {
  return referenceLabels[id] || id;
}
function Refs({ ids, onOpen }: { ids: string[]; onOpen: (id: string) => void }) {
  return <span className="sentiment-refs">{[...new Set(ids)].map((id) => <button type="button" key={id} onClick={() => onOpen(id)} aria-label={`查看证据 ${id}`}>{referenceLabel(id)}</button>)}</span>;
}
function Notes({ title, items }: { title: string; items: string[] }) {
  return <div className="sentiment-notes"><h4>{title}</h4>{items.length ? <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul> : <p>暂无可验证证据</p>}</div>;
}

export function SentimentPanel(props: Props) {
  const market = props.market || "cn";
  const credentialsReady = useWorkspaceCredentialsReady();
  const [modelOpenRequest, setModelOpenRequest] = useState(0);
  const [dataStatusOpen, setDataStatusOpen] = useState(false);
  const [sentimentStockOpen, setSentimentStockOpen] = useState(false);
  const modelReturnFocusRef = useRef<HTMLElement | null>(null);
  const configureModel = useCallback(() => { modelReturnFocusRef.current = document.activeElement as HTMLElement | null; setModelOpenRequest((value) => value + 1); }, []);
  const [storedCode, setCode] = useWorkspaceState(market === "hk" ? "hk.news.stock" : "news.stock",
    normalizeStockCodeForMarket(props.initialCode || props.watchlist?.[0]?.code || "", market));
  const code = normalizeStockCodeForMarket(storedCode, market);
  const activeMarketRef = useRef(market);
  const watchlistCodes = useMemo(
    () => [...new Set((props.watchlist ?? []).map((item) => normalizeStockCodeForMarket(item.code, market)).filter(Boolean))],
    [market, props.watchlist],
  );
  const watchlistCodesRef = useRef(watchlistCodes);
  watchlistCodesRef.current = watchlistCodes;
  const state = useSentiment(code, watchlistCodes, market);
  const [input, setInput] = useState(code);
  const inputCodeRef = useRef(code);
  useEffect(() => {
    const previous = inputCodeRef.current;
    setInput(current => current === previous ? code : current);
    inputCodeRef.current = code;
  }, [code]);
  const [pendingRefreshCode, setPendingRefreshCode] = useState<string | null>(null);
  const [view, setView] = useState<WorkspaceView>(props.initialView || "sources");
  const [researchTools, setResearchTools] = useState<ResearchHeaderTools | null>(null);
  const onHeaderToolsChange = useCallback((next: ResearchHeaderTools) => {
    setResearchTools((current) => (
      current
      && current.stockCode === next.stockCode
      && current.refreshing === next.refreshing
      && current.vectorReady === next.vectorReady
      && current.onRefresh === next.onRefresh
      && current.onOpenKnowledge === next.onOpenKnowledge
      && current.onOpenInbox === next.onOpenInbox
        ? current
        : next
    ));
  }, []);
  const [mountedViews, setMountedViews] = useState(() => ({ sources: true, sentiment: props.initialView === "sentiment" }));
  const [inputError, setInputError] = useState("");
  const selectCode = (next: string) => {
    setSentimentStockOpen(false);
    const normalized = normalizeStockCodeForMarket(next, market);
    if (next.trim() && !normalized) {
      setInputError(market === "hk" ? "请输入港股代码或从港股搜索结果中选择。" : "请输入六位 A 股代码或从搜索结果中选择。");
      return;
    }
    // The controlled child echoes its newly applied code. Keep that code's queued update.
    setPendingRefreshCode(current => current === normalized ? current : null);
    setCode(normalized);
    setInput(normalized);
    setInputError("");
  };
  useEffect(() => {
    if (pendingRefreshCode === null) return;
    if (activeMarketRef.current !== market) { setPendingRefreshCode(null); return; }
    if (pendingRefreshCode !== code) { setPendingRefreshCode(null); return; }
    if (researchTools?.stockCode !== code) return;
    setPendingRefreshCode(null);
    researchTools.onRefresh();
  }, [code, market, pendingRefreshCode, researchTools]);
  const openView = (next: WorkspaceView) => {
    setSentimentStockOpen(false);
    setView(next);
    setMountedViews((current) => current[next] ? current : { ...current, [next]: true });
    if (next === "sentiment" && state.run?.status !== "running") state.retry();
  };
  const commitInput = (value: string) => {
    const trimmed = value.trim();
    const normalized = normalizeStockCodeForMarket(trimmed, market);
    if (normalized) {
      selectCode(normalized);
      return normalized;
    }
    const matches = (props.watchlist || []).filter((item) => {
      const name = item.name?.trim();
      return Boolean(name) && Boolean(normalizeStockCodeForMarket(item.code, market)) && (name === trimmed || name!.includes(trimmed) || trimmed.includes(name!));
    });
    if (matches.length === 1) {
      selectCode(matches[0].code);
      return normalizeStockCodeForMarket(matches[0].code, market);
    }
    setInputError(trimmed ? market === "hk" ? "请从港股搜索结果中选择一只股票，或输入五位港股代码。" : "请从搜索结果中选择一只股票，或输入六位代码。" : "请输入股票代码或名称。");
    return null;
  };
  const refreshCurrentMessages = () => {
    const requestedCode = input.trim() ? commitInput(input) : code;
    if (requestedCode === null) return;
    if (requestedCode !== code || researchTools?.stockCode !== requestedCode) {
      setPendingRefreshCode(requestedCode);
      return;
    }
    researchTools?.onRefresh();
  };
  useEffect(() => {
    const marketChanged = activeMarketRef.current !== market;
    activeMarketRef.current = market;
    const next = normalizeStockCodeForMarket(props.initialCode, market)
      || (marketChanged ? watchlistCodesRef.current[0] || "" : "");
    if (next || marketChanged) {
      setSentimentStockOpen(false);
      setCode(next);
      setInput(next);
      setInputError("");
    }
    if (props.initialView) openView(props.initialView);
  }, [market, props.initialCode, props.initialCodeRequestId, props.initialView]);
  return <section className={`sentiment-panel ${view === "sources" ? "is-sources" : "is-sentiment"}`} id="sectionNewsRag" aria-label="研究工作区">
    <header className="sentiment-header">
      <div className="sentiment-tabs" role="tablist" aria-label="消息或情绪" onKeyDown={(event) => {
        const order: WorkspaceView[] = ["sources", "sentiment"];
        const index = order.indexOf(view);
        const go = (next: WorkspaceView) => {
          event.preventDefault();
          openView(next);
          if (typeof document !== "undefined") document.getElementById(next === "sources" ? "sentiment-tab-sources" : "sentiment-tab-sentiment")?.focus();
        };
        if (event.key === "ArrowRight" || event.key === "ArrowDown") go(order[(index + 1) % order.length]);
        else if (event.key === "ArrowLeft" || event.key === "ArrowUp") go(order[(index - 1 + order.length) % order.length]);
        else if (event.key === "Home") go("sources");
        else if (event.key === "End") go("sentiment");
      }}>
        <button type="button" id="sentiment-tab-sources" role="tab" aria-selected={view === "sources"} aria-controls="sentiment-panel-sources" tabIndex={view === "sources" ? 0 : -1} onClick={() => openView("sources")}>消息</button>
        <button type="button" id="sentiment-tab-sentiment" role="tab" aria-selected={view === "sentiment"} aria-controls="sentiment-panel-analysis" tabIndex={view === "sentiment" ? 0 : -1} onClick={() => openView("sentiment")}>情绪</button>
      </div>
      <form className="sentiment-toolbar" role="search" aria-label={view === "sources" ? "切换消息股票" : "切换情绪股票"} onSubmit={(event) => { event.preventDefault(); commitInput(input); }}>
        <label className="visually-hidden" htmlFor="sentiment-stock">股票</label>
        <span className="research-search-scope">切换股票</span>
        <StockCodeInput id="sentiment-stock" market={market} value={input} onChange={(value) => { setInput(value); setInputError(""); }} onCommit={commitInput} placeholder={market === "hk" ? "港股代码或名称" : "代码或名称"} inputAriaLabel="股票代码或名称" />
        <button className="sentiment-icon-action" type="submit" aria-label="查看股票消息" title="查看股票消息">
          <Search size={16} aria-hidden="true" />
          <span className="visually-hidden">查看</span>
        </button>
      </form>
      <div className="sentiment-header-actions">
        <button type="button" className="sentiment-icon-action research-mobile-stock-button" aria-label="打开股票列表"
          onClick={() => view === "sources" ? researchTools?.onOpenInbox() : setSentimentStockOpen(true)}><Menu size={16} aria-hidden="true" /><span>股票</span></button>
        <button type="button" className="sentiment-icon-action" onClick={refreshCurrentMessages} disabled={!researchTools || researchTools.refreshing}
          aria-label={researchTools?.refreshing ? "消息更新中" : "立即更新消息"}>
          <RefreshCw size={16} aria-hidden="true" className={researchTools?.refreshing ? "sentiment-icon-spin" : undefined} /><span>{researchTools?.refreshing ? "更新中" : "更新"}</span>
        </button>
        <ResearchMore onKnowledge={() => researchTools?.onOpenKnowledge()} onModel={configureModel} onStatus={() => setDataStatusOpen(true)} modelDisabled={!credentialsReady} />
        <div className="research-model-dialog-host">
          <LlmSettingsPanel settings={props.llmSettings || null} onChange={credentialsReady ? props.onLlmSettingsChange || (() => undefined) : () => undefined} presentation="dialog" statusMode="inline" openRequest={modelOpenRequest} returnFocusRef={modelReturnFocusRef} />
        </div>
      </div>
    </header>
    <Sheet open={dataStatusOpen} onClose={() => setDataStatusOpen(false)} label="研究数据状态" className="research-surface-sheet" backdropClassName="research-surface-backdrop">
      <div className="research-detail-heading"><h2>数据状态</h2><button type="button" className="research-icon-button" aria-label="关闭数据状态" onClick={() => setDataStatusOpen(false)}><X size={18} /></button></div>
      <p>{researchTools?.vectorReady ? "关键词 + 语义检索" : "关键词检索"}</p>
      {(["news_research", "sentiment"] as const).map((id) => <MarketCapabilityStatus key={id} label={marketCapabilityLabel(id)}
        capability={props.marketCapabilities?.find((item) => item.market === market && item.id === id)}
        loading={props.marketCapabilities === null && !props.marketCapabilityError} error={props.marketCapabilityError} showCoverage plain />)}
      {props.marketCapabilities === undefined && <p>当前未提供市场能力状态。</p>}
    </Sheet>
    {inputError && <p role="alert" className="sentiment-error">{inputError}</p>}
    <div id="sentiment-panel-sources" role="tabpanel" aria-labelledby="sentiment-tab-sources" className="sentiment-view sentiment-view-sources" hidden={view !== "sources"}>
      {mountedViews.sources && <Suspense fallback={<p className="sentiment-empty">正在加载消息与资料…</p>}><NewsRagPanel market={market} llmSettings={props.llmSettings} onLlmSettingsChange={props.onLlmSettingsChange} watchlist={props.watchlist} code={code} onCodeChange={selectCode} onGoToScreen={props.onGoToScreen} embedded active={view === "sources"} onHeaderToolsChange={onHeaderToolsChange} /></Suspense>}
    </div>
    <div id="sentiment-panel-analysis" role="tabpanel" aria-labelledby="sentiment-tab-sentiment" className="sentiment-view sentiment-view-analysis" hidden={view !== "sentiment"}>
      {mountedViews.sentiment && <StockWorkspace key={code} code={code} view={view} props={props} state={state} onSelect={selectCode} stockOpen={sentimentStockOpen} onStockOpenChange={setSentimentStockOpen} onConfigureModel={configureModel} />}
    </div>
  </section>;
}

function StockWorkspace({ code, view, props, state, onSelect, stockOpen, onStockOpenChange, onConfigureModel }: { code: string; view: WorkspaceView; props: Props; state: ReturnType<typeof useSentiment>; onSelect: (code: string) => void; stockOpen: boolean; onStockOpenChange: (open: boolean) => void; onConfigureModel: () => void }) {
  const watchlist = props.watchlist || [];
  const stock = watchlist.find((item) => normalizeStockCode(item.code) === code);
  const llm = useMemo(() => buildLlmConfig(props.llmSettings), [props.llmSettings]);
  const mobile = useNewsMobile();
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [evidenceSource, setEvidenceSource] = useState<"analysis" | "timeline">("timeline");
  const [question, setQuestion] = useState("");
  const [followupOpen, setFollowupOpen] = useState(false);
  const [followupMounted, setFollowupMounted] = useState(false);
  const mainRef = useReadingScroll(code, followupOpen || Boolean(evidenceId));
  const followupScrollRef = useRef<HTMLDivElement>(null);
  const followupPositionRef = useRef({ scroll: 0, start: 0, end: 0 });
  const [chartMetric, setChartMetric] = useState<TimelineMetric>("sentiment_balance");
  const [showNewEvidence, setShowNewEvidence] = useState(false);
  const [expandedPools, setExpandedPools] = useState<Record<string, boolean>>({});
  const [parameterProposal, setParameterProposal] = useState<SentimentParameterProposal>();
  const [parameterBacktestLoading, setParameterBacktestLoading] = useState(false);
  const [parameterBacktestError, setParameterBacktestError] = useState<string>();
  const [strategyName, setStrategyName] = useState("");
  const [strategySaving, setStrategySaving] = useState(false);
  const [strategyError, setStrategyError] = useState<string>();
  const [strategySavedNotice, setStrategySavedNotice] = useState<string>();
  const [strategies, setStrategies] = useState<SentimentStrategy[]>([]);
  const [strategyHistory, setStrategyHistory] = useState<Record<string, SentimentStrategyVersion[]>>({});
  useEffect(() => { void getSentimentStrategies().then((result) => setStrategies(result.items)).catch(() => undefined); }, []);
  const composer = useMobileComposer(question);
  const analysis = state.analysis;
  const fresh = state.snapshot;
  const frozen = analysis?.snapshot ?? null;
  const keyEvidence = [...new Set(analysis?.evidence_ids ?? [])]
    .map((id) => frozen?.evidence.find((item) => item.id === id))
    .filter((item): item is SentimentEvidence => Boolean(item)).slice(0, 3);
  const viewingHistory = Boolean(analysis && state.latest && analysis.analysis_id !== state.latest.analysis_id);
  const newerData = Boolean(!viewingHistory && analysis && fresh && frozen && (analysis.stale || fresh.snapshot_id !== frozen.snapshot_id));
  const showingNewEvidence = Boolean(newerData && showNewEvidence && fresh);
  const timelineSnapshot = viewingHistory ? frozen : showingNewEvidence ? fresh : frozen || fresh;
  const busy = state.starting || state.run?.status === "running";
  const history = state.history.filter((item) => item.stock_code === code);
  const onDate = (published: unknown) => !selectedDate || sentimentCivilDate(published) === selectedDate;
  const facts = timelineSnapshot?.evidence.filter((item) => item.pool === "fact" && onDate(item.published_at)) || [];
  const discussions = timelineSnapshot?.evidence.filter((item) => item.pool === "discussion" && onDate(item.published_at)) || [];
  useEffect(() => { setShowNewEvidence(false); setEvidenceId(null); setFollowupOpen(false); setFollowupMounted(false); }, [analysis?.analysis_id]);
  useEffect(() => { if (!mobile) onStockOpenChange(false); }, [mobile, onStockOpenChange]);
  useEffect(() => { if (view === "sentiment") void getSentimentStrategies().then((result) => setStrategies(result.items)).catch(() => undefined); }, [view]);
  const openEvidence = (id: string, source: "analysis" | "timeline") => {
    onStockOpenChange(false);
    if (followupOpen) {
      const input = composer.textareaRef.current;
      followupPositionRef.current = { scroll: followupScrollRef.current?.scrollTop ?? 0, start: input?.selectionStart ?? 0, end: input?.selectionEnd ?? 0 };
      input?.blur();
    }
    setEvidenceSource(source);
    setEvidenceId(id);
  };
  const evidenceSnapshot = evidenceSource === "analysis" ? frozen : timelineSnapshot;
  const returnToFollowup = () => {
    setEvidenceId(null);
    requestAnimationFrame(() => {
      if (followupScrollRef.current) followupScrollRef.current.scrollTop = followupPositionRef.current.scroll;
      const input = composer.textareaRef.current;
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(followupPositionRef.current.start, followupPositionRef.current.end);
    });
  };
  useEffect(() => {
    if (view !== "sentiment" || !followupOpen || evidenceId) return;
    const frame = requestAnimationFrame(() => {
      if (followupScrollRef.current) followupScrollRef.current.scrollTop = followupPositionRef.current.scroll;
      composer.textareaRef.current?.setSelectionRange(followupPositionRef.current.start, followupPositionRef.current.end);
    });
    return () => { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); };
  }, [view, followupOpen, evidenceId, composer.textareaRef]);
  const stageTitle = viewingHistory ? "历史阶段" : showingNewEvidence ? "上次结论" : "当前阶段";
  const watchlistBody = <>
    <div className="sentiment-watchlist-heading"><h3>自选股票</h3><span>{watchlist.length}</span></div>
    <div className="sentiment-watchlist-items">{watchlist.map((item) => {
      const normalized = normalizeStockCode(item.code);
      const last = state.stages.find((entry) => entry.stock_code === normalized) ?? (normalized === code ? state.latest : null);
      return <button type="button" key={item.code} aria-pressed={normalized === code} onClick={() => { onSelect(item.code); onStockOpenChange(false); }}>
        <strong>{item.name || item.code}</strong><span>{item.code}</span><small>{last ? `上次：${last.stage}` : "尚未分析"}</small>
      </button>;
    })}</div>
    {!watchlist.length && <p>添加自选或输入股票代码。</p>}
    {state.stageError && <p className="sentiment-error" role="alert">{state.stageError}</p>}
  </>;
  const coverageSnapshot = frozen || fresh;
  const failedGates = Object.entries(coverageSnapshot?.quality_gates ?? {}).filter((entry): entry is [keyof typeof gateLabels, boolean] => entry[1] === false && entry[0] in gateLabels);
  const gatesAvailable = Object.keys(gateLabels).every((key) => typeof coverageSnapshot?.quality_gates?.[key as keyof typeof gateLabels] === "boolean");
  const countsAvailable = coverageSnapshot && ["facts", "discussions", "price_days", "history_days", "industry_covered", "industry_members"].every((key) => typeof coverageSnapshot.coverage[key as keyof SentimentSnapshot["coverage"]] === "number" && Number.isFinite(coverageSnapshot.coverage[key as keyof SentimentSnapshot["coverage"]]));
  const coverageLabel = analysis?.sufficiency === "不足" ? "证据不足" : analysis?.sufficiency === "有限" || failedGates.length || coverageSnapshot?.coverage.gaps.length ? "证据有限" : gatesAvailable && countsAvailable ? "证据充分" : "覆盖待核验";
  const coverageDisclosure = coverageSnapshot && <details className="sentiment-quality" aria-label="数据覆盖">
    <summary>{coverageLabel} · 数据覆盖</summary>
    <p>事实 {number(coverageSnapshot.coverage.facts)} · 讨论 {number(coverageSnapshot.coverage.discussions)} · 行情 {number(coverageSnapshot.coverage.price_days)} 天 · 历史 {number(coverageSnapshot.coverage.history_days)} 天 · 行业 {number(coverageSnapshot.coverage.industry_covered)}/{number(coverageSnapshot.coverage.industry_members)} 家</p>
    {!gatesAvailable && <p>部分质量门槛未提供，覆盖仍需核验。</p>}
    {(coverageSnapshot.coverage.gaps.length > 0 || failedGates.length > 0) && <ul>{failedGates.map(([key]) => <li key={key}>{gateLabels[key]}</li>)}{coverageSnapshot.coverage.gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>}
    <p className="sentiment-quality-note">缺失数据不记为零；讨论不等同于事实，情绪不代表未来涨跌。</p>
  </details>;
  const createParameterProposal = () => {
    if (!analysis) return;
    setParameterBacktestError(undefined);
    setStrategySavedNotice(undefined);
    setParameterProposal(buildSentimentParameterProposal({
      stage: analysis.stage,
      currentCriteria: props.criteria || {},
      evidenceIds: analysis.evidence_ids,
      evidenceSummary: analysis.summary,
      backtest: { period: "待回测", baseline: { returned: 0, maxDrawdown: null, concentration: null }, candidate: { returned: 0, maxDrawdown: null, concentration: null } },
    }));
  };
  const candidateCriteriaForProposal = () => {
    const candidate = { ...(props.criteria || {}) };
    for (const change of parameterProposal?.changes || []) {
      if (change.field === "score_profile" && typeof change.after === "string") candidate.score_profile = change.after;
      else if (typeof change.after === "number") (candidate as Record<string, unknown>)[change.field] = change.after;
    }
    return candidate;
  };
  const runParameterBacktest = async () => {
    if (parameterBacktestLoading || !parameterProposal || !props.criteria) return;
    setParameterBacktestLoading(true); setParameterBacktestError(undefined);
    const baselineCriteria = { ...props.criteria };
    const candidateCriteria = candidateCriteriaForProposal();
    try {
      const verdict = await validateSentimentStrategy({
        market: props.market || "cn",
        stage: parameterProposal.stage,
        evidence_ids: parameterProposal.evidenceIds,
        baseline_criteria: baselineCriteria,
        criteria: candidateCriteria,
        changes: parameterProposal.changes.map((change) => ({
          field: String(change.field),
          before: change.before,
          after: change.after,
          relative_change: change.relativeChange,
          reason: change.reason,
        })),
        source_analysis_id: analysis?.analysis_id,
      });
      const backtest = {
        period: verdict.period,
        validationId: verdict.validation_id,
        serverPassed: verdict.passed,
        gateReasons: verdict.gate_reasons,
        validationTier: verdict.validation_tier,
        formalScoringEligible: verdict.formal_scoring_eligible,
        pitNotice: verdict.pit_notice,
        baseline: {
          returned: verdict.baseline.returned,
          maxDrawdown: verdict.baseline.max_drawdown ?? null,
          totalReturn: verdict.baseline.total_return ?? null,
          excessReturn: verdict.baseline.excess_return ?? null,
          concentration: null,
          transactionCostBps: verdict.baseline.transaction_cost_bps,
          benchmark: verdict.baseline.benchmark,
        },
        candidate: {
          returned: verdict.candidate.returned,
          maxDrawdown: verdict.candidate.max_drawdown ?? null,
          totalReturn: verdict.candidate.total_return ?? null,
          excessReturn: verdict.candidate.excess_return ?? null,
          concentration: null,
          transactionCostBps: verdict.candidate.transaction_cost_bps,
          benchmark: verdict.candidate.benchmark,
        },
      };
      setParameterProposal((previous) => previous === parameterProposal ? buildSentimentParameterProposal({ stage: previous.stage, currentCriteria: props.criteria || {}, evidenceIds: previous.evidenceIds, evidenceSummary: previous.evidenceSummary, backtest }) : previous);
    } catch (cause) { setParameterBacktestError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setParameterBacktestLoading(false); }
  };

  const applyParameterProposal = () => {
    if (!parameterProposal?.changes.length || !props.onApplyScreenCriteria) return;
    props.onApplyScreenCriteria(candidateCriteriaForProposal());
    props.onGoToScreen?.();
    setParameterProposal(undefined);
  };
  const saveParameterStrategy = async () => {
    if (!parameterProposal?.canSaveStrategy || !parameterProposal.backtest.validationId) return;
    setStrategySaving(true); setStrategyError(undefined); setStrategySavedNotice(undefined);
    try {
      const name = strategyName.trim() || `情绪${parameterProposal.stage}策略`;
      const saved = await saveSentimentStrategy({
        strategy_id: strategyIdFromName(name, parameterProposal.stage),
        name,
        stage: parameterProposal.stage,
        evidence_ids: parameterProposal.evidenceIds,
        changes: parameterProposal.changes.map((change) => ({
          field: String(change.field),
          before: change.before,
          after: change.after,
          relative_change: change.relativeChange,
          reason: change.reason,
        })),
        criteria: candidateCriteriaForProposal(),
        validation_id: parameterProposal.backtest.validationId,
        backtest: parameterProposal.backtest,
        source_analysis_id: analysis?.analysis_id,
      });
      setStrategyName("");
      setStrategies((await getSentimentStrategies()).items);
      setStrategySavedNotice(`已保存研究候选「${name}」（v${saved.version}），可在下方列表中随时加载或回滚。`);
    } catch (cause) { setStrategyError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setStrategySaving(false); }
  };

  const loadStrategy = (strategy: SentimentStrategy) => {
    const criteria = strategy.payload.criteria;
    if (strategy.status !== "active" || !criteria || !props.onApplyScreenCriteria) return;
    props.onApplyScreenCriteria(criteria as ScreenCriteria);
    props.onGoToScreen?.();
  };
  const toggleStrategy = async (strategy: SentimentStrategy) => {
    try { const result = await setSentimentStrategyStatus(strategy.strategy_id, strategy.status === "active" ? "disabled" : "active"); setStrategies(result.items); }
    catch (cause) { setStrategyError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const showStrategyHistory = async (strategy: SentimentStrategy) => {
    try { const result = await getSentimentStrategyVersions(strategy.strategy_id); setStrategyHistory((previous) => ({ ...previous, [strategy.strategy_id]: result.items })); }
    catch (cause) { setStrategyError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const rollbackStrategy = async (strategy: SentimentStrategy, version: number) => {
    try { const result = await rollbackSentimentStrategy(strategy.strategy_id, version); setStrategies(result.items); const current = result.items.find((item) => item.strategy_id === strategy.strategy_id); if (current) loadStrategy(current); await showStrategyHistory(current || strategy); }
    catch (cause) { setStrategyError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const askAgent = () => {
    if (!analysis || !props.onAskAgent) return;
    const name = timelineSnapshot?.stock_name || stock?.name || code;
    props.onAskAgent(`请研究 ${name}（${code}）。上次情绪阶段是「${analysis.stage}」。请核验这个阶段是否仍成立，并指出会让它失效的证据。`);
  };
  return <div className="sentiment-layout">
    {!mobile && <aside className="sentiment-watchlist" aria-label="自选股票情绪">{watchlistBody}</aside>}
    <Sheet open={mobile && view === "sentiment" && stockOpen} onClose={() => onStockOpenChange(false)} label="自选股票情绪" className="sentiment-watchlist-sheet">
      <header className="sentiment-section-heading"><h3>自选股票情绪</h3><button type="button" className="btn" onClick={() => onStockOpenChange(false)} aria-label="关闭自选股票"><X size={18} /></button></header>
      {watchlistBody}
    </Sheet>
    <div className="sentiment-main" ref={mainRef}>
      <div className="sentiment-stock-heading">
        <div className="sentiment-stock-identity">
          <h3>{timelineSnapshot?.stock_name || stock?.name || (code ? "个股研究" : "选择一只股票")} {code && <span>{code}</span>}</h3>
          <p>{timelineSnapshot?.industry || stock?.industry || "行业待补充"} · {timelineSnapshot ? `数据截至 ${sentimentTime(timelineSnapshot.cutoff)}` : "输入代码后读取已有数据"}</p>
        </div>
        <div className="sentiment-stock-actions">
          <button type="button" className="btn sentiment-analyze" disabled={!code || state.loading || busy || state.asking} onClick={() => llm ? void state.start(llm) : onConfigureModel()}><Play size={15} />{busy ? "分析进行中" : !llm ? "配置模型" : analysis ? "重新分析" : "开始分析"}</button>
        </div>
      </div>
      {viewingHistory && <div className="sentiment-snapshot-switch"><button type="button" className="btn" onClick={() => state.showLatest()}>返回最新分析</button><p className="sentiment-snapshot-note">历史冻结快照 · 结论与追问固定引用</p></div>}
      {newerData && <div className="sentiment-snapshot-switch" role="group" aria-label="更新的证据">
        <p className="sentiment-snapshot-note">已有更新的数据，当前结论仍用冻结证据。</p>
        <button type="button" className="btn" aria-pressed={showingNewEvidence} onClick={() => setShowNewEvidence((current) => !current)}>{showingNewEvidence ? "返回分析快照" : "查看新证据"}</button>
      </div>}
      {state.error && <div className="sentiment-error" role="alert">{state.error}{!busy && <button type="button" className="btn" onClick={state.retry}><RefreshCw size={14} />重试加载</button>}</div>}
      {busy && <div className="sentiment-progress" role="status"><span>{state.starting ? "正在创建分析任务…" : state.run?.stage}</span><progress max={100} value={state.run?.progress || 0} aria-label="分析进度" />{state.run?.status === "running" && <button type="button" className="btn" onClick={() => void state.cancel()}>取消分析</button>}</div>}
      {state.run?.status === "cancelled" && <p role="status" className="sentiment-notice">本次分析已取消，上次结果仍可查看。</p>}
      {state.loading && <p className="sentiment-empty" role="status">正在读取证据快照与分析历史…</p>}
      {timelineSnapshot && <section className="sentiment-timeline" aria-label="情绪与市场趋势">
        <div className="sentiment-section-heading">
          <h3>30 天情绪与市场表现</h3>
          <div className="sentiment-chart-controls">
            <div className="sentiment-chart-modes" role="group" aria-label="时间轴维度">{([
              { label: "消息", metric: "sentiment_balance", keys: ["sentiment_balance", "discussion_count"] },
              { label: "量价", metric: "close", keys: ["close", "volume"] },
              { label: "行业", metric: "industry_return", keys: ["industry_return", "industry_breadth"] },
            ] as const).map((group) => <button type="button" key={group.label} aria-pressed={(group.keys as readonly string[]).includes(chartMetric)} onClick={() => setChartMetric(group.metric)}>{group.label}</button>)}</div>
            <details aria-label="图表指标"><summary>图表指标</summary><label>指标 <select value={chartMetric} onChange={(event) => setChartMetric(event.target.value as TimelineMetric)}>
              {Object.entries(timelineMetrics).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label></details>
          </div>
        </div>
        <Timeline points={timelineSnapshot.timeline} metric={chartMetric} selectedDate={selectedDate} onSelect={setSelectedDate} mobile={mobile} />
        <div className="sentiment-section-heading"><p>{selectedDate ? `${selectedDate} 的事件与讨论` : "选择日期后，只显示当天的证据；缺失值保留为空。日期按北京时间归类。"}</p>{selectedDate && <button className="btn" type="button" onClick={() => setSelectedDate(null)}>全部日期</button>}</div>
        <details><summary>查看逐日数据表</summary><div className="sentiment-table-scroll" tabIndex={0} role="region" aria-label="逐日数据"><table><thead><tr><th>日期</th><th>正面</th><th>负面</th><th>讨论</th><th>情绪净值</th><th>收盘价</th><th>成交量</th><th>行业涨跌幅</th><th>行业上涨占比</th></tr></thead><tbody>{timelineSnapshot.timeline.map((point) => <tr key={point.date} data-selected={point.date === selectedDate}><td><button type="button" onClick={() => setSelectedDate(point.date === selectedDate ? null : point.date)}>{point.date}</button></td>{(["positive", "negative", "discussion_count", "sentiment_balance", "close", "volume", "industry_return", "industry_breadth"] as const).map((key) => <td key={key}>{number(point[key])}</td>)}</tr>)}</tbody></table></div></details>
      </section>}
      {analysis ? <section className="sentiment-conclusion" aria-label="情绪结论">
        <div className="sentiment-section-heading"><h3>{stageTitle} <strong>{analysis.stage}</strong></h3><div className="sentiment-conclusion-meta"><span>证据{analysis.sufficiency}</span><time>分析于 {sentimentTime(analysis.created_at)}</time></div></div>
        <p className="sentiment-summary">{analysis.summary}</p>
        <div className="sentiment-verdicts"><div><span>顶部风险</span><strong>{analysis.top_risk}</strong></div><div><span>底部候选</span><strong>{analysis.bottom_candidate}</strong></div><div><span>转折信号</span><strong>{analysis.turning_signal}</strong></div></div>
        <p className="sentiment-meta">{viewingHistory ? "历史冻结证据" : showingNewEvidence ? "上方时间轴显示新证据，结论与追问仍用冻结证据" : "本次分析冻结证据"}</p>
        {coverageDisclosure}
        <details><summary>模型与规则</summary><p>{analysis.model} · 规则 {analysis.rule_version}</p><Refs ids={analysis.evidence_ids} onOpen={(id) => openEvidence(id, "analysis")} /></details>
        <div className="sentiment-conclusion-actions"><button type="button" className="btn" onClick={() => { setEvidenceId(null); setFollowupMounted(true); setFollowupOpen(true); }}>追问本次分析</button>
          {props.onAskAgent && <button type="button" className="btn" onClick={askAgent}>交给 Agent</button>}
        </div>
        <details className="sentiment-rationale"><summary>判断依据、反证与失效条件</summary><div className="sentiment-reasoning"><Notes title="支持证据" items={analysis.support} /><Notes title="反对证据" items={analysis.against} /><Notes title="失效条件" items={analysis.invalidation} /></div></details>
      </section> : !state.loading && <p className="sentiment-empty-inline">{code ? "尚无分析，先核对证据再生成结论。" : "选择股票或输入代码开始研究。"}</p>}
      {!analysis && coverageDisclosure}
      {analysis && <details className="sentiment-key-evidence sentiment-detail-group" aria-label="关键证据">
        <summary>关键证据 · {keyEvidence.length} 条</summary>
        {keyEvidence.length ? keyEvidence.map((item) => <EvidenceRow key={item.id} item={item} onOpen={(id) => openEvidence(id, "analysis")} />) : <p>本次分析没有可展示的原始证据摘要。</p>}
      </details>}
      {analysis && <details className="sentiment-detail-group" aria-label="三个分析维度"><summary>三个分析维度</summary><section className="sentiment-dimensions">{(["messages", "price", "industry"] as const).map((key) => {
        const dimension = analysis.dimensions.find((item) => item.key === key);
        return <article key={key}><h3>{dimensionLabels[key]} <span>{dimension?.direction || "证据不足"}</span></h3><p>{dimension?.summary || "此维度暂无可验证结论。"}</p><Refs ids={dimension?.evidence_ids || []} onOpen={(id) => openEvidence(id, "analysis")} />{dimension && <details><summary>支持、反对与缺口</summary><Notes title="支持" items={dimension.support} /><Notes title="反对" items={dimension.against} /><Notes title="数据缺口" items={dimension.gaps} /></details>}</article>;
      })}</section></details>}
      {timelineSnapshot && <details className="sentiment-detail-group" aria-label="详细来源"><summary>详细来源 · 事实与讨论</summary>{[
        { title: "事实事件", items: facts, empty: "此范围暂无可核验的事实事件。", hint: "公告与新闻优先；来源身份和全文覆盖单独标注。" },
        { title: "市场讨论", items: discussions, empty: "此范围暂无已采集讨论，不能据此判断讨论热度为零。", hint: "讨论只反映表达情绪，不作为公司事实。" },
      ].map((pool) => {
        const preview = mobile ? 3 : 5;
        const visible = expandedPools[pool.title] ? pool.items : pool.items.slice(0, preview);
        const rest = pool.items.length - visible.length;
        return <section className="sentiment-evidence-list" key={pool.title}><h3>{pool.title} <span>{pool.items.length}</span></h3><p>{pool.hint}</p>{visible.length ? visible.map((item) => <EvidenceRow key={item.id} item={item} onOpen={(id) => openEvidence(id, "timeline")} />) : <p className="sentiment-empty-inline">{pool.empty}</p>}{rest > 0 && <button type="button" className="btn" onClick={() => setExpandedPools((current) => ({ ...current, [pool.title]: true }))}>查看其余 {rest} 条</button>}</section>;
      })}</details>}
      {history.length > 0 && <details className="sentiment-history sentiment-detail-group" aria-label="分析历史"><summary>分析历史</summary><div>{history.map((item) => <button className="btn" type="button" key={item.analysis_id} disabled={busy} aria-pressed={analysis?.analysis_id === item.analysis_id} onClick={() => state.selectAnalysis(item)}>{sentimentTime(item.created_at)} · {item.stage}</button>)}</div></details>}
      <details className="sentiment-detail-group" aria-label="策略与参数"><summary>策略与参数</summary>
        {analysis && <button type="button" className="btn" disabled={busy || state.asking || parameterBacktestLoading} onClick={createParameterProposal}>按当前情绪优化选股</button>}
      {parameterProposal && <section className="sentiment-parameter-proposal-card" aria-label="情绪选股参数建议">
        <header><h3>情绪选股参数建议</h3><button type="button" className="btn" onClick={() => setParameterProposal(undefined)}>关闭</button></header>
        <p>阶段：{parameterProposal.stage} · 模板：{parameterProposal.templateId}</p>
        <p>{parameterProposal.evidenceSummary || "暂无摘要"}</p>
        {parameterProposal.changes.length ? <ul>{parameterProposal.changes.map((change) => <li key={String(change.field)}><strong>{sentimentFieldLabel(String(change.field))}</strong>：{formatSentimentFieldValue(String(change.field), change.before)} → {formatSentimentFieldValue(String(change.field), change.after)}<small>{change.reason}</small></li>)}</ul> : <p>当前证据不足或自定义筛选条件未设置对应数值，暂不提出参数调整。系统不会自动放宽风险约束。</p>}
        {parameterBacktestLoading ? <p className="sentiment-quality-note" role="status">正在运行服务端对照回测验证（默认近 180 天、10bps 交易成本）…</p>
          : parameterBacktestError ? <p className="evolution-error" role="alert">回测验证失败：{parameterBacktestError}</p>
          : <p className="sentiment-quality-note" role="status">{parameterProposal.backtest.period === "待回测"
            ? "保存策略前需完成服务端基线对照回测验证（默认对比近 180 天、10bps 成本）；也可直接临时应用到自定义选股。"
            : `服务端对照验证（${parameterProposal.backtest.period}）：${parameterProposal.backtest.serverPassed ? "通过研究候选门禁" : "未通过门禁"}${parameterProposal.backtest.gateReasons?.length ? `（${parameterProposal.backtest.gateReasons.join("；")}）` : ""}。`}</p>}
        {parameterProposal.backtest.period !== "待回测" && (
          <table className="research-method-scores" aria-label="情绪候选回测对照">
            <thead><tr><th scope="col">对照指标</th><th scope="col">当前基线</th><th scope="col">情绪候选</th></tr></thead>
            <tbody>
              <tr><th scope="row">入选标的数</th><td>{parameterProposal.backtest.baseline.returned} 只</td><td>{parameterProposal.backtest.candidate.returned} 只</td></tr>
              <tr><th scope="row">区间收益</th><td>{formatBacktestPct(parameterProposal.backtest.baseline.totalReturn)}</td><td>{formatBacktestPct(parameterProposal.backtest.candidate.totalReturn)}</td></tr>
              <tr><th scope="row">相对基准超额</th><td>{formatBacktestPct(parameterProposal.backtest.baseline.excessReturn)}</td><td>{formatBacktestPct(parameterProposal.backtest.candidate.excessReturn)}</td></tr>
              <tr><th scope="row">最大回撤</th><td>{formatBacktestPct(parameterProposal.backtest.baseline.maxDrawdown)}</td><td>{formatBacktestPct(parameterProposal.backtest.candidate.maxDrawdown)}</td></tr>
            </tbody>
          </table>
        )}
        <p className="sentiment-quality-note">{parameterProposal.pitNotice}</p>
         {parameterProposal.canSaveStrategy && <input className="sentiment-strategy-name" value={strategyName} onChange={(event) => setStrategyName(event.target.value)} placeholder="策略名称（可选）" aria-label="策略名称" />}
         <div><button type="button" className="btn" disabled={parameterBacktestLoading || !props.criteria || !parameterProposal.changes.length} onClick={() => void runParameterBacktest()}>{parameterBacktestLoading ? "验证中…" : parameterProposal.backtest.period === "待回测" ? "运行服务端对照验证" : "重新对照验证"}</button><button type="button" className="btn" disabled={!parameterProposal.changes.length || !props.onApplyScreenCriteria} onClick={applyParameterProposal} title="将跳转至「自定义选股」并临时覆盖所列条件，可随时一键恢复">临时应用到筛选条件</button><button type="button" className="btn" disabled={!parameterProposal.canSaveStrategy || strategySaving} onClick={() => void saveParameterStrategy()}>{strategySaving ? "保存中…" : "保存为研究候选策略"}</button></div>
      </section>}
      {strategySavedNotice && <p className="sentiment-quality-note" role="status">{strategySavedNotice}</p>}
      {strategyError && <p className="evolution-error" role="alert">{strategyError}</p>}
      <SentimentStrategyPanel strategies={strategies} history={strategyHistory} onLoad={loadStrategy} onToggle={toggleStrategy} onHistory={showStrategyHistory} onRollback={rollbackStrategy} />
      </details>
      {view === "sentiment" && <p className="workspace-boundary">仅供研究，不构成投资建议。</p>}
    </div>
    <Sheet open={view === "sentiment" && !stockOpen && (followupOpen || !!evidenceId)} onClose={() => evidenceId ? followupOpen ? returnToFollowup() : setEvidenceId(null) : setFollowupOpen(false)} label={evidenceId ? "情绪证据详情" : "围绕本次分析追问"} className="research-surface-sheet sentiment-detail-sheet" backdropClassName="research-surface-backdrop">
      <div ref={followupScrollRef} className="sentiment-followup-scroll" hidden={!!evidenceId} onScroll={(event) => { followupPositionRef.current.scroll = event.currentTarget.scrollTop; }}>
      {analysis && followupMounted && <section className="sentiment-followup" hidden={!!evidenceId || !followupOpen}>
        <header className="sentiment-section-heading"><h3>围绕本次分析追问</h3><button type="button" className="btn" aria-label="关闭追问" onClick={() => setFollowupOpen(false)}><X size={18} /></button></header>
        <p>固定引用 {sentimentTime(analysis.created_at)} 的证据快照，新消息不会混入回答。</p>
        {state.followups.map((answer) => <article key={`${answer.question}-${answer.created_at}`}><h4>{answer.question}</h4><p>{answer.answer}</p><Refs ids={answer.evidence_ids} onOpen={(id) => openEvidence(id, "analysis")} /></article>)}
        {state.error && <p role="alert" className="sentiment-error">{state.error}</p>}
        {!llm && <button type="button" className="btn" onClick={onConfigureModel}>配置模型后追问</button>}
        <form className="sentiment-followup-form" onSubmit={(event) => {
          event.preventDefault();
          if (!llm || busy || state.asking || composer.isComposing()) return;
          void state.ask(question, llm).then((sent) => { if (sent) setQuestion(""); });
        }}>
          <label className="visually-hidden" htmlFor="sentiment-question">追问内容</label>
          <textarea ref={composer.textareaRef} onFocus={composer.onFocus} onBlur={composer.onBlur} onCompositionStart={composer.onCompositionStart} onCompositionEnd={composer.onCompositionEnd} id="sentiment-question" value={question} onChange={(event) => setQuestion(event.target.value)} onSelect={(event) => { followupPositionRef.current.start = event.currentTarget.selectionStart; followupPositionRef.current.end = event.currentTarget.selectionEnd; }} onKeyDown={(event) => { if (!mobile && event.key === "Enter" && !event.shiftKey && !composer.isComposing(event) && !busy && !state.asking && question.trim()) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder="例如：哪些证据会使当前阶段判断失效？" rows={2} maxLength={4000} />
          <button type="submit" className="btn" disabled={!question.trim() || !llm || state.asking || busy}><Send size={15} />{state.asking ? "正在回答…" : "追问"}</button>
        </form>
      </section>}
      </div>
      {evidenceId && <>
        {followupOpen && <button type="button" className="btn" onClick={returnToFollowup}>返回追问</button>}
        <EvidenceDetail id={evidenceId} snapshot={evidenceSnapshot} fromFollowup={followupOpen}
          onClose={() => followupOpen ? returnToFollowup() : setEvidenceId(null)} />
      </>}
    </Sheet>
  </div>;
}

function formatBacktestPct(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(2)}%`;
}

function SentimentStrategyPanel({
  strategies,
  history,
  onLoad,
  onToggle,
  onHistory,
  onRollback,
}: {
  strategies: SentimentStrategy[];
  history: Record<string, SentimentStrategyVersion[]>;
  onLoad: (strategy: SentimentStrategy) => void;
  onToggle: (strategy: SentimentStrategy) => void;
  onHistory: (strategy: SentimentStrategy) => void;
  onRollback: (strategy: SentimentStrategy, version: number) => void;
}) {
  if (!strategies.length) return null;
  return <section className="sentiment-strategy-list" aria-label="情绪策略列表">
    <header><h3>已保存情绪策略</h3><small>策略不会自动切换</small></header>
    {strategies.map((strategy) => <article key={strategy.strategy_id} className="sentiment-strategy-item">
      <div><strong>{strategy.name}</strong><span>{strategy.stage} · v{strategy.version} · {strategy.status === "active" ? "启用" : "停用"}</span></div>
      <div className="sentiment-strategy-actions">
        <button type="button" className="btn" disabled={strategy.status !== "active"} onClick={() => onLoad(strategy)}>{strategy.status === "active" ? "加载" : "已停用"}</button>
        <button type="button" className="btn" onClick={() => onToggle(strategy)}>{strategy.status === "active" ? "停用" : "启用"}</button>
        <button type="button" className="btn" onClick={() => onHistory(strategy)}>版本历史</button>
      </div>
      {history[strategy.strategy_id]?.map((version) => <div className="sentiment-strategy-version" key={version.version}><span>v{version.version} · {new Date(version.created_at).toLocaleString("zh-CN")}</span><button type="button" className="btn" disabled={version.version === strategy.version} onClick={() => onRollback(strategy, version.version)}>回滚</button></div>)}
    </article>)}
  </section>;
}

function EvidenceRow({ item, onOpen }: { item: SentimentEvidence; onOpen: (id: string) => void }) {
  const notes = evidenceNotes(item);
  return <button type="button" className="sentiment-evidence-row" data-evidence-id={item.id} onClick={() => onOpen(item.id)}><span className="sentiment-evidence-id">{referenceLabel(item.id)}</span><span><strong>{item.title}</strong><span className="sentiment-evidence-excerpt">{item.excerpt}</span><span>{item.source_name} · {sourceHostLabel(item.source_verified)} · {item.coverage === "full_text" ? "全文" : "摘要"}{notes.length ? ` · ${notes.join(" · ")}` : ""}</span></span><time>{sentimentCivilDate(item.published_at) || "发布时间未知"}</time></button>;
}

function Timeline({ points, metric, selectedDate, onSelect, mobile }: { points: SentimentTimelinePoint[]; metric: TimelineMetric; selectedDate: string | null; onSelect: (date: string | null) => void; mobile: boolean }) {
  const values = points.map((point) => point[metric]).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const bounds = chartBounds(values, metricIncludesZero(metric));
  const showZero = bounds.min < 0 && bounds.max > 0;
  if (!values.length) return <p className="sentiment-empty-inline">此指标暂无有效数据。可切换量价或图表指标查看其他数据。</p>;
  const coords = points.map((point, index) => {
    const raw = point[metric];
    const value = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    const x = ((index + 0.5) / points.length) * 100;
    const y = value == null ? null : 100 - chartMarkBottom(value, bounds);
    return { point, value, x, y };
  });
  const segments: string[] = [];
  let segment = "";
  for (const item of coords) {
    if (item.y == null) {
      if (segment) segments.push(segment);
      segment = "";
    } else segment += `${segment ? " " : ""}${item.x},${item.y}`;
  }
  if (segment) segments.push(segment);
  const selectedIndex = coords.findIndex(item => item.point.date === selectedDate);
  const current = selectedIndex >= 0 ? coords[selectedIndex]
    : coords.reduce((latest, item) => item.point.date > latest.point.date ? item : latest);
  const readout = <div className="sentiment-trend-readout" aria-live="polite">
    <span>{timelineMetrics[metric]}</span>
    <strong>{number(current.value)}</strong>
    <time>{current.point.date}</time>
  </div>;
  const chart = <div className="sentiment-line-plot">
    <svg className={mobile ? "sentiment-spark" : "sentiment-line-svg"} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {showZero && <line className="sentiment-line-zero" x1="0" x2="100" y1={100 - chartMarkBottom(0, bounds)} y2={100 - chartMarkBottom(0, bounds)} />}
      {segments.map((pointsText) => <polyline key={pointsText} points={pointsText} />)}
    </svg>
    {coords.map((item) => item.y == null ? null : <span key={item.point.date} className="sentiment-line-dot" data-negative={Number(item.value) < 0} data-current={item === current} style={{ left: `${item.x}%`, top: `${item.y}%` }} />)}
    {!mobile && <div className="sentiment-line-hits">{coords.map((item, index) => <button type="button" key={item.point.date}
      className="sentiment-line-hit" style={{ left: `${item.x}%`, width: `${100 / coords.length}%` }}
      data-bottom={item.value == null ? undefined : `${chartMarkBottom(item.value, bounds)}%`}
      tabIndex={item === current ? 0 : -1} aria-pressed={selectedDate === item.point.date}
      aria-label={`${item.point.date} ${number(item.value)}`} title={`${item.point.date}：${number(item.value)}`}
      onClick={() => onSelect(selectedDate === item.point.date ? null : item.point.date)}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? coords.length - 1
          : index + (event.key === "ArrowLeft" ? -1 : 1);
        if (!coords[next]) return;
        onSelect(coords[next].point.date);
        const target = event.currentTarget.parentElement?.children[next] as HTMLButtonElement | undefined;
        target?.focus({ preventScroll: true });
      }} />)}</div>}
  </div>;
  if (mobile) {
    const dates = points.map((point) => point.date);
    const index = selectedIndex;
    return <div className="sentiment-scrubber-chart">
      {readout}
      {chart}
      <div className="sentiment-scrubber">
        <button type="button" className="btn" onClick={() => onSelect(dates[Math.max(0, (index < 0 ? dates.length - 1 : index) - 1)])} disabled={dates.length < 2 || index === 0}>上一日</button>
        <strong>{index >= 0 ? current.point.date : "全部日期"}</strong>
        <button type="button" className="btn" onClick={() => onSelect(dates[Math.min(dates.length - 1, index < 0 ? dates.length - 1 : index + 1)])} disabled={dates.length < 2 || index === dates.length - 1}>下一日</button>
        {selectedDate && <button type="button" className="btn" onClick={() => onSelect(null)}>全部日期</button>}
      </div>
    </div>;
  }
  return <div className="sentiment-line-chart" role="group" aria-label="逐日指标，点击日期筛选证据">
    {readout}
    {chart}
    <div className="sentiment-line-axis"><span>{coords[0]?.point.date.slice(5)}</span><span>{selectedDate ? selectedDate.slice(5) : coords[Math.floor(coords.length / 2)]?.point.date.slice(5)}</span><span>{coords[coords.length - 1]?.point.date.slice(5)}</span></div>
  </div>;
}

function EvidenceDetail({ id, snapshot, fromFollowup, onClose }: { id: string; snapshot: SentimentSnapshot | null; fromFollowup: boolean; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // Sheet handles initial focus. Only a drill-in within an already open sheet needs it here.
  useEffect(() => { if (fromFollowup) closeRef.current?.focus(); }, [id, fromFollowup]);
  const evidence = snapshot?.evidence.find((item) => item.id === id);
  const metricSnapshot = snapshot;
  const metric = id === "M1" || id === "M2" || id === "M3";
  const title = id === "M1" ? "消息聚合指标" : id === "M2" ? "价格与成交量指标" : "行业指标";
  const entries = metric && metricSnapshot ? metricEntries(metricSnapshot, id as MetricReferenceId) : [];
  const url = safeHttpUrl(evidence?.provenance?.original_url) ?? safeHttpUrl(evidence?.url);
  const notes = evidence ? evidenceNotes(evidence) : [];
  const content = <>
    <header className="sentiment-section-heading"><h3>{referenceLabel(id)} · {metric ? title : "原始证据"}</h3><button ref={closeRef} type="button" className="btn" onClick={onClose} aria-label="关闭证据"><X size={18} /></button></header>
    {metric && metricSnapshot ? <>
      <p>固定快照：{metricSnapshot.snapshot_id}</p>
      <p>数据截至 {sentimentTime(metricSnapshot.cutoff)} · 规则 {metricSnapshot.rule_version}</p>
      <dl className="sentiment-metrics">{entries.map(([key, value]) => <div key={key}><dt>{metricLabels[key] || key}</dt><dd>{formatMetric(key, value)}</dd></div>)}</dl>
      {!entries.length && <p>此快照暂无该维度指标。</p>}
      <p>{id === "M1" ? `事实 ${number(metricSnapshot.coverage.facts)} 条，讨论 ${number(metricSnapshot.coverage.discussions)} 条。去重后统计，原文见事实事件与市场讨论。` : id === "M2" ? `已覆盖 ${number(metricSnapshot.coverage.price_days)} 个行情日，逐日原始值见数据表。` : `固定行业：${metricSnapshot.industry || "未知"}；覆盖 ${number(metricSnapshot.coverage.industry_covered)}/${number(metricSnapshot.coverage.industry_members)} 家。`}</p>
    </> : evidence ? <>
      <p>证据快照：{snapshot?.snapshot_id || "不可用"}</p>
      <h3>{evidence.title}</h3>
      <p>{evidence.source_name} · {evidence.source_tier} · {sourceHostLabel(evidence.source_verified)}</p>
      {evidence.provenance?.source_verification && <p>域名归属只说明主办方，不代表文章内容已经核验。</p>}
      <p>发布：{sentimentCivilDate(evidence.published_at) || "未知"}<br />首次采集：{sentimentTime(evidence.first_seen_at)}</p>
      <p>{evidence.pool === "fact" ? "事实事件" : "市场讨论"} · {evidence.coverage === "full_text" ? "全文覆盖" : "仅摘要覆盖"}{notes.length ? ` · ${notes.join(" · ")}` : ""}</p>
      <blockquote>{evidence.excerpt}</blockquote>
      {url && <a className="btn" href={url} target="_blank" rel="noopener noreferrer"><ExternalLink size={15} />查看原始来源</a>}
      <p>文档 {evidence.document_id}<br />事件 {evidence.event_id}</p>
    </> : <p>当前快照找不到此引用，无法核验证据。</p>}
  </>;
  return <div className="sentiment-evidence-detail">{content}</div>;
}
