import { formatLocalDataError, shouldSuggestLocalRefresh } from "../../lib/localData";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import type { CapitalEvidenceItem, CapitalEvidenceResult, CapitalEvidenceSection, FinancialIndicatorItem, FinancialIndicatorSection, InstitutionalHoldingsSnapshot, MarketActiveBrokerageBoard, ObserveResult, StockItem, TrendIndicatorPoint, TrendIndicatorSignal, WatchlistItem } from "../../types";
import { computeKdj, toDailyBars } from "../../lib/kline";
import { calculateObserveQuant } from "../../lib/observeQuant";
import type { ObserveQuantConclusion } from "../../lib/observeQuant";
import { parseSecurityId, type MarketCapability, type ObservationMetadata } from "../../lib/marketDomain";
import { buildFundamentalSnapshotData, isFinancialPeriodStale } from "../../lib/fundamentalSnapshot";
import { formatHkAmount, formatHkPrice, formatHkSignedPercent } from "../../lib/hkFormat";
import { buildMainFundFlowView, hasMainFundFlowBreakdown, isLocalFundFlowProxy } from "../../lib/mainFundFlow";
import { getJson } from "../../lib/tauri";
import { logPerfRecord, objectRecordCount, perfDiagnosticsAreEnabled, perfOutcomeForError } from "../../lib/perfDiagnostics";
import { CollapsibleNotes } from "../CollapsibleNotes";
import { RawJson } from "../RawJson";
import { StockCodeInput } from "../StockCodeInput";
import { TrendCharts } from "../observe/ObserveCharts";
import { PanelFeedback } from "../ui/PanelFeedback";
import { ObservationPanelFrame } from "./ObservationPanelFrame";
import { StockStatusBadge } from "../StockStatusBadge";
import { LocalFirstRunControl } from "../LocalFirstRunControl";
import {
  currentSystemDateInputValue,
  formatNumber,
  formatPercent,
  formatPrice,
  formatRatioPercent,
  kdjRangeLabel,
  metricOrMissing,
  normalizeStockCode,
  reasonLabel,
} from "../../lib/format";

interface ObservePanelProps {
  watchlist: WatchlistItem[];
  onWatchlistChange: (items: WatchlistItem[]) => void;
  initialCode?: string;
  initialCodeRequestId?: number;
  mobileRuntime?: boolean;
  onOpenNews?: (code: string) => void;
  onAskAgent?: (prompt: string) => void;
  capability?: MarketCapability;
}

export function observeAgentPrompt(name: string, code: string): string {
  const label = name.trim() || code;
  return `请研究 ${label}（${code}）。结合行情、财务和趋势，说明现在值得继续观察还是需要回避，并指出主要依据。`;
}

function needsFinancialSnapshotRefresh(result: ObserveResult): boolean {
  return isFinancialPeriodStale(result.financial_indicators?.period, currentSystemDateInputValue());
}

export function needsPublicMarketDataRefresh(result: ObserveResult): boolean {
  const checkedOn = currentSystemDateInputValue();
  const active = result.market_active_brokerages;
  const holdings = result.institutional_holdings;
  return !active
    || active.checked_on !== checkedOn
    || active.status !== "available"
    || !holdings
    || holdings.checked_on !== checkedOn
    || holdings.status === "unavailable";
}

export function needsMainFundFlowRefresh(result: ObserveResult): boolean {
  const flow = buildMainFundFlowView(result.capital_evidence);
  return flow.available && !hasMainFundFlowBreakdown(result.capital_evidence);
}

const OBSERVE_FULL_HISTORY_START = "1990-01-01";
const OBSERVE_FULL_HISTORY_LIMIT = "10000";

export function ObservePanel({
  initialCode,
  initialCodeRequestId = 0,
  watchlist,
  onWatchlistChange,
  mobileRuntime = false,
  onOpenNews,
  onAskAgent,
  capability,
}: ObservePanelProps) {
  const [code, setCode] = useState(initialCode || "");
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState("正在加载行情、财务和趋势数据...");
  const [result, setResult] = useState<ObserveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const observeVersionRef = useRef(0);
  const handledRequestRef = useRef(0);
  const pendingStableRenderStartedAtRef = useRef<number | null>(null);
  const editCode = useCallback((value: string) => {
    observeVersionRef.current += 1;
    setCode(value);
    setLoading(false);
    setRefreshing(false);
    setLoadingMessage("正在加载行情、财务和趋势数据...");
    setError(null);
    setInputError(null);
    const nextCode = normalizeStockCode(value);
    setResult((current) => {
      const currentCode = normalizeStockCode(current?.stock?.code);
      return currentCode && nextCode && currentCode === nextCode ? current : null;
    });
  }, []);

  const toggleObservedWatchlist = useCallback(() => {
    const stock = result?.stock;
    const normalizedCode = normalizeStockCode(stock?.code || code);
    if (!normalizedCode) return;
    const exists = watchlist.some((item) => normalizeStockCode(item.code) === normalizedCode);
    if (exists) {
      onWatchlistChange(watchlist.filter((item) => normalizeStockCode(item.code) !== normalizedCode));
      return;
    }
    onWatchlistChange([
      {
        code: normalizedCode,
        name: stock?.name || normalizedCode,
        industry: stock?.industry,
        added_at: new Date().toISOString(),
        source: "observe",
      },
      ...watchlist,
    ]);
  }, [code, onWatchlistChange, result?.stock, watchlist]);

  const observedCode = normalizeStockCode(result?.stock?.code || code);
  const observedInWatchlist = Boolean(observedCode && watchlist.some((item) => normalizeStockCode(item.code) === observedCode));

  const runObserve = useCallback(async (requestedCode?: string) => {
    const explicit = typeof requestedCode === "string";
    const normalizedCode = normalizeStockCode(explicit ? requestedCode : code);
    const version = ++observeVersionRef.current;
    if (!normalizedCode) {
      setInputError("请输入有效股票代码。");
      setError(null);
      setResult(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (explicit) setCode(normalizedCode);
    setResult(current => normalizeStockCode(current?.stock?.code) === normalizedCode ? current : null);
    const runStartedAt = performance.now();
    pendingStableRenderStartedAtRef.current = runStartedAt;
    setRefreshing(false);
    setLoading(true);
    setLoadingMessage("正在加载行情、财务和趋势数据...");
    setError(null);
    setInputError(null);
    let refreshAttempted = false;
    try {
      const request = (dataPolicy: "cache_only" | "refresh") => {
        const query = new URLSearchParams({
          data_policy: dataPolicy,
          start_date: OBSERVE_FULL_HISTORY_START.replace(/-/g, ""),
          end_date: currentSystemDateInputValue().replace(/-/g, ""),
          series_limit: OBSERVE_FULL_HISTORY_LIMIT,
          include_order_book: "false",
          include_chip_distribution: "true",
        });
        return getJson<ObserveResult>(`/api/observe/${encodeURIComponent(normalizedCode)}?${query}`);
      };
      let data: ObserveResult;
      try {
        data = await request("cache_only");
      } catch (localError) {
        if (version !== observeVersionRef.current) return;
        if (!shouldSuggestLocalRefresh(localError)) throw localError;
        refreshAttempted = true;
        setLoadingMessage("正在补齐行情历史...");
        data = await request("refresh");
      }
      if (version !== observeVersionRef.current) return;
      const financialSnapshotStale = needsFinancialSnapshotRefresh(data);
      const publicMarketDataStale = needsPublicMarketDataRefresh(data);
      const mainFundFlowStale = needsMainFundFlowRefresh(data);
      if (!refreshAttempted && (financialSnapshotStale || publicMarketDataStale || mainFundFlowStale)) {
        refreshAttempted = true;
        setResult(data);
        setLoading(false);
        setRefreshing(true);
        setLoadingMessage(financialSnapshotStale
          ? "正在更新最新财报快照..."
          : mainFundFlowStale
            ? "正在更新最新主力资金分项..."
            : "正在更新市场营业部与机构持仓...");
        try {
          data = await request("refresh");
        } catch (detailError) {
          if (version !== observeVersionRef.current) return;
          logPerfRecord({
            flow: "observe",
            stage: "user_trigger",
            elapsedMs: performance.now() - runStartedAt,
            stockCount: 1,
            historyRows: data.trend?.series?.length || 0,
            financialRecords: objectRecordCount(data.financial_indicators),
            outcome: "partial",
          }, mobileRuntime);
          setResult({
            ...data,
            notes: [
              ...(data.notes || []),
              `${financialSnapshotStale
                ? "最新财报快照"
                : mainFundFlowStale
                  ? "最新主力资金分项"
                  : "全市场营业部/机构持仓"}暂未补齐：${formatLocalDataError(detailError)}`,
            ],
          });
          setError(null);
          return;
        }
      }
      if (version !== observeVersionRef.current) return;
      logPerfRecord({
        flow: "observe",
        stage: "user_trigger",
        elapsedMs: performance.now() - runStartedAt,
        stockCount: 1,
        historyRows: data.trend?.series?.length || 0,
        financialRecords: objectRecordCount(data.financial_indicators),
        outcome: "ok",
      }, mobileRuntime);
      setResult(data);
    } catch (err) {
      if (version !== observeVersionRef.current) return;
      logPerfRecord({
        flow: "observe",
        stage: "user_trigger",
        elapsedMs: performance.now() - runStartedAt,
        stockCount: 1,
        outcome: perfOutcomeForError(err),
      }, mobileRuntime);
      const formatted = formatLocalDataError(err);
      setError(refreshAttempted && shouldSuggestLocalRefresh(err)
        ? formatted.replace(/。请先点击顶部「刷新」补齐行情，再重试。?$/, "。自动补齐失败，请稍后重试。")
        : formatted);
    } finally {
      if (version === observeVersionRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [code, mobileRuntime]);
  const runObserveRef = useRef(runObserve);
  runObserveRef.current = runObserve;

  useEffect(() => {
    if (error) {
      pendingStableRenderStartedAtRef.current = null;
      return;
    }
    if (!perfDiagnosticsAreEnabled(mobileRuntime)) {
      pendingStableRenderStartedAtRef.current = null;
      return;
    }
    if (loading || !result || pendingStableRenderStartedAtRef.current === null) return;
    const startedAt = pendingStableRenderStartedAtRef.current;
    if (typeof requestAnimationFrame !== "function") {
      pendingStableRenderStartedAtRef.current = null;
      logPerfRecord({
        flow: "observe",
        stage: "first_stable_render",
        elapsedMs: performance.now() - startedAt,
        stockCount: 1,
        historyRows: result.trend?.series?.length || 0,
        financialRecords: objectRecordCount(result.financial_indicators),
        outcome: "ok",
      }, mobileRuntime);
      return;
    }
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (pendingStableRenderStartedAtRef.current !== startedAt) return;
        pendingStableRenderStartedAtRef.current = null;
        logPerfRecord({
          flow: "observe",
          stage: "first_stable_render",
          elapsedMs: performance.now() - startedAt,
          stockCount: 1,
          historyRows: result.trend?.series?.length || 0,
          financialRecords: objectRecordCount(result.financial_indicators),
          outcome: "ok",
        }, mobileRuntime);
      });
    });
    return () => {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(firstFrame);
        if (secondFrame) cancelAnimationFrame(secondFrame);
      }
    };
  }, [error, loading, mobileRuntime, result]);

  useEffect(() => {
    if (!initialCodeRequestId || handledRequestRef.current === initialCodeRequestId) return;
    handledRequestRef.current = initialCodeRequestId;
    const requested = initialCode || "";
    setCode(requested);
    void runObserveRef.current(requested);
  }, [initialCode, initialCodeRequestId]);

  return (
    <div className="panel-container observe-panel-container">
      <div className="panel-controls observe-panel-controls">
        <div className="form-row inline stock-code-row observe-code-row">
          <label htmlFor="observeCode">股票代码</label>
          <div className="observe-code-field">
            <StockCodeInput
              id="observeCode"
              value={code}
              onChange={editCode}
              placeholder="输入股票代码或名称"
              resolveBareCode
              inputAriaInvalid={Boolean(inputError)}
              inputAriaDescribedBy={inputError ? "observeCodeError" : undefined}
            />
            {inputError ? <p id="observeCodeError" className="observe-input-error" role="alert">{inputError}</p> : null}
          </div>
        </div>
        <LocalFirstRunControl action="观察" loading={loading || refreshing} onRun={() => void runObserve()} loadingLabel={refreshing ? "更新中..." : "观察中..."} cacheRunLabel="开始观察" buttonClassName="run-btn observe-run-btn" />
      </div>

      <div className="panel-result observe-panel-result">
        {error && !loading && <PanelFeedback kind="error" compact={Boolean(result)} title="观察失败" description={result ? `${error} 当前保留上次观察结果。` : error} action={<button type="button" className="action-btn" onClick={() => runObserve()} disabled={loading}>重试</button>} />}
        {loading && <PanelFeedback kind="loading" compact={Boolean(result)} description={result ? `${loadingMessage} 当前展示上次观察结果。` : loadingMessage} />}
        {refreshing && <p className="data-provenance" role="status" aria-live="polite">{loadingMessage}当前先展示已有数据。</p>}
        {result && <ObserveResultView result={result} mobileRuntime={mobileRuntime} inWatchlist={observedInWatchlist} onToggleWatchlist={toggleObservedWatchlist} onOpenNews={onOpenNews} onAskAgent={onAskAgent} capability={capability} />}
        {!result && !loading && !error && !inputError && <PanelFeedback kind="empty" description="输入股票代码后开始观察。" />}
      </div>
    </div>
  );
}

export function ObserveResultView({ result, mobileRuntime = false, expandProfessionalDetails = false, inWatchlist = false, onToggleWatchlist, onOpenNews, onAskAgent, capability, extraActions, financialAction, financialStatus, financialIssues, stockInformation, financialDisclosure }: {
  result: ObserveResult;
  mobileRuntime?: boolean;
  expandProfessionalDetails?: boolean;
  inWatchlist?: boolean;
  onToggleWatchlist?: () => void;
  onOpenNews?: (code: string) => void;
  onAskAgent?: (prompt: string) => void;
  capability?: MarketCapability;
  extraActions?: ReactNode;
  financialAction?: ReactNode;
  financialStatus?: string;
  financialIssues?: string[];
  stockInformation?: ReactNode;
  financialDisclosure?: ReactNode;
}) {
  const stock = result.stock || { code: "", name: "" };
  const linkedCode = normalizeStockCode(stock.code) || stock.code;
  const trend = result.trend;
  const signal = trend?.signal;
  const series = trend?.series || [];
  const financial = result.financial_indicators;
  const capital = result.capital_evidence;
  const market = result.market || "cn";
  const quoteTime = stock.quote_time || result.data_metadata?.quote_as_of;
  const historyTime = quoteTime || (market === "hk" && stock.price != null)
    ? undefined
    : signal?.date || series.at(-1)?.date;
  const hkHistoryError = market === "hk"
    ? (result.notes || []).find((note) => note.startsWith("日 K："))?.replace(/^日 K：\s*/, "")
    : undefined;
  const identity = parseSecurityId(market, stock.code.replace(/\.(?:SH|SZ|HK)$/i, ""), result.security_kind || "ordinary_share");
  if (!identity) {
    return <PanelFeedback kind="error" title="证券身份无效" description="观察结果缺少规范的市场代码，无法创建证券身份。" />;
  }
  const provenance = observationProvenance(result);
  const frameCapability = capability || {
    market,
    id: "observe" as const,
    status: "limited" as const,
    reason: "此响应未包含市场能力注册表快照。",
    coverage: observationCoverage(result),
  };

  return (
    <div className="observe-result">
      <ObservationPanelFrame
        market={market}
        title={<>
          {stock.name || stock.code}
          {market === "cn" && stock.is_st === true && <StockStatusBadge />}
          {stock.name && <span className="observe-symbol">{stock.code}</span>}
        </>}
        security={identity}
        provenance={provenance}
        capability={frameCapability}
        issues={result.notes || []}
        showDiagnostics={false}
        headingMeta={<p className="observe-overview-data-summary" role="status">
          <span>{[market === "hk" ? "港股" : "A 股", stock.industry !== "港股" && stock.industry].filter(Boolean).join(" · ")}</span>
          {market === "hk" && stock.quote_currency ? <span>报价币种 {stock.quote_currency}</span> : null}
          <span>{historyTime ? "日 K 截至" : "行情时间"} <time>{formatObserveTime(historyTime || quoteTime)}</time></span>
          {market === "cn" && result.data_metadata?.data_policy === "cache_only" && <span>本地缓存</span>}
        </p>}
        actions={<div className="observe-overview-actions">
          {onToggleWatchlist && <button type="button" className={`stock-row-action watchlist-action ${inWatchlist ? "saved" : ""}`} onClick={onToggleWatchlist}>{inWatchlist ? "已收藏" : "收藏"}</button>}
          {linkedCode && onOpenNews && <button type="button" className="stock-row-action" onClick={() => onOpenNews(linkedCode)}>消息</button>}
          {linkedCode && onAskAgent && <button type="button" className="stock-row-action" onClick={() => onAskAgent(observeAgentPrompt(stock.name || "", linkedCode))}>交给 Agent</button>}
          {extraActions}
        </div>}
      >
        <ObserveTextMetrics
          stock={stock}
          mobileRuntime={mobileRuntime}
          signal={signal}
          series={series}
          capital={capital}
          market={market}
          marketActiveBrokerages={result.market_active_brokerages}
          institutionalHoldings={result.institutional_holdings}
          financialItems={financial?.items || []}
          expandProfessionalDetails={expandProfessionalDetails}
          stockInformation={stockInformation}
          chart={<section className="signal-card observe-chart-card">
            <header><h3>行情图表</h3></header>
            {market === "hk" && series.length < 25 ? (
              <p className="data-provenance hk-history-status" role="status" aria-live="polite">
                港股日 K 当前有 {series.length} 条有效记录{series.length < 2 ? "，暂时无法绘制图表" : "，部分技术指标样本不足"}。
                {hkHistoryError ? ` 获取失败：${hkHistoryError}。` : ""}
                {" 点击“刷新行情”重试；若持续失败，请到“设置 → 本机工具 → 网络代理”检查“腾讯日 K”测试结果。"}
              </p>
            ) : null}
            {market !== "hk" || series.length > 1 ? <TrendCharts series={series} market={market} /> : null}
          </section>}
        >
          <FundamentalSnapshot
            stock={stock}
            financial={financial}
            financialStatus={financialStatus}
            financialIssues={financialIssues}
            action={financialAction}
            disclosure={financialDisclosure}
          />
        </ObserveTextMetrics>

        <CollapsibleNotes notes={[...(result.notes || []), ...(signal?.notes || [])]} />
        <RawJson result={result} />
      </ObservationPanelFrame>
    </div>
  );
}

function observationProvenance(result: ObserveResult): ObservationMetadata[] {
  if (result.observation_metadata?.length) return result.observation_metadata;
  const metadata = result.data_metadata;
  if (!metadata) return [];
  const sourceId = result.source || "A-share provider";
  const base = {
    source_id: sourceId,
    fetched_at: null,
    disclosed_at: null,
    report_period: null,
    verification_status: "unverified",
    quality_flags: [`data_policy:${metadata.data_policy}`, "fetch_time_not_reported"],
    missing_reason: null,
  };
  return [
    ...(metadata.quote_as_of ? [{ ...base, observed_at: metadata.quote_as_of }] : []),
    ...(metadata.history_as_of ? [{ ...base, observed_at: metadata.history_as_of }] : []),
  ];
}

function observationCoverage(result: ObserveResult): MarketCapability["coverage"] {
  const evidence = result.data_metadata?.coverage;
  if (!evidence?.length) return null;
  const available = evidence.filter((item) => item.sufficient === true).length;
  return {
    requested_count: evidence.length,
    available_count: available,
    missing_count: evidence.length - available,
    start_date: evidence.map((item) => item.start_date).find((date): date is string => Boolean(date)) || null,
    end_date: evidence.map((item) => item.end_date).find((date): date is string => Boolean(date)) || null,
    missing_fields: evidence.filter((item) => item.sufficient !== true).map((item) => item.kind || item.code || "unknown"),
  };
}

export function FundamentalSnapshot({ stock, financial, financialStatus, financialIssues, action, disclosure }: {
  stock: StockItem;
  financial?: FinancialIndicatorSection | null;
  financialStatus?: string;
  financialIssues?: string[];
  action?: ReactNode;
  disclosure?: ReactNode;
}) {
  const snapshot = buildFundamentalSnapshotData(stock, financial);
  const isHk = /\.HK$/i.test(stock.code);
  const verificationStatus = financial?.verification_status;
  const verificationLabel = verificationStatus === "conflict" ? "核验有冲突"
    : verificationStatus === "verified" ? "已核验"
    : verificationStatus || (isHk && financial) ? "来源候选值未核验" : "";
  const financialSource = financial && [financial.source || (isHk ? "港股财务源" : "来源未提供"), verificationLabel].filter(Boolean).join(" · ");
  const missingFields = snapshot.details.filter(item => isMissingMetricText(item.value)).map(item => item.label);
  return (
    <section className="observe-fundamental-snapshot" aria-label="最新基本面" data-market={isHk ? "hk" : "cn"}>
      <header>
        <div>
          <h3>基本面快照</h3>
          {financialSource && <p className="data-provenance">{financialSource}</p>}
          {financialStatus && <p className="data-provenance" role="status">{financialStatus}</p>}
        </div>
        <div className="observe-fundamental-periods">
          {financial?.latest_disclosure_period ? <time><span>最新披露</span>{financial.latest_disclosure_period}</time> : null}
          <time><span>报告期</span>{snapshot.financialPeriod}</time>
          {action}
        </div>
      </header>
      {(financial || Boolean(financialIssues?.length)) && (
        <details className="compact-context">
          <summary><span>来源与核验</span></summary>
          {financial && <dl>
            {financial.report_date && <div><dt>报告日期</dt><dd>{formatObserveTime(financial.report_date)}</dd></div>}
            <div><dt>披露日期</dt><dd>{formatObserveTime(financial.disclosed_at, "未提供")}</dd></div>
            <div><dt>主源抓取</dt><dd>{formatObserveTime(financial.updated_at, "未提供")}</dd></div>
            {financial.supplemental_source && <div><dt>补充源</dt><dd>{financial.supplemental_source} · 抓取 {formatObserveTime(financial.supplemental_updated_at, "未提供")}</dd></div>}
            {financial.fx_reference && <div><dt>汇率参考</dt><dd>1 HKD = {financial.fx_reference.rate} CNY · {financial.fx_reference.source} · 观测 {formatObserveTime(financial.fx_reference.observed_at)}</dd></div>}
          </dl>}
          {isHk && financial && <p>金额按来源原币展示。</p>}
          {financial?.latest_disclosure_period && financial.period && <p>每股与资产指标保留原报告期，估值和股本取行情快照。</p>}
          {financialIssues?.map((issue) => <p key={issue}>{issue}</p>)}
        </details>
      )}
      {disclosure}
      <dl className="observe-fundamental-primary" aria-label="每股收益与股本结构">
        {snapshot.primary.map((item) => (
          <div key={item.label} className={isMissingMetricText(item.value) ? "is-missing" : undefined}>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
      {missingFields.length ? <p className="observe-fundamental-missing">暂无：{missingFields.join("、")}。</p> : null}
      <details className="observe-fundamental-details">
        <summary>完整财务指标</summary>
        <dl className="observe-fundamental-grid">
          {snapshot.details.map((item) => (
            <div key={item.label} className={(item.tone || "neutral") + (isMissingMetricText(item.value) ? " is-missing" : "")}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

function ObserveTextMetrics({
  stock,
  mobileRuntime,
  signal,
  series,
  capital,
  market,
  marketActiveBrokerages,
  institutionalHoldings,
  financialItems,
  expandProfessionalDetails,
  chart,
  stockInformation,
  children,
}: {
  stock: StockItem;
  mobileRuntime: boolean;
  signal?: TrendIndicatorSignal | null;
  series: TrendIndicatorPoint[];
  capital?: CapitalEvidenceResult | null;
  market: ObserveResult["market"];
  marketActiveBrokerages?: MarketActiveBrokerageBoard | null;
  institutionalHoldings?: InstitutionalHoldingsSnapshot | null;
  financialItems: FinancialIndicatorItem[];
  expandProfessionalDetails: boolean;
  chart: ReactNode;
  stockInformation?: ReactNode;
  children?: ReactNode;
}) {
  const [professionalDetailsOpen, setProfessionalDetailsOpen] = useState(expandProfessionalDetails);
  const latest = series.length ? series[series.length - 1] : null;
  const previous = series.length > 1 ? series[series.length - 2] : null;
  const kdj = useMemo(() => {
    const startedAt = performance.now();
    const value = kdjFromSignal(signal) || latestKdjFromSeries(series);
    logPerfRecord({ flow: "observe", stage: "frontend_kdj", elapsedMs: performance.now() - startedAt,
      cacheStrategy: "local", stockCount: 1, historyRows: series.length, outcome: "ok" }, mobileRuntime);
    return value;
  }, [signal, series, mobileRuntime]);
  const close = signal?.close ?? latest?.close ?? stock.price;
  const previousClose = market === "hk" ? signal?.previous_close : signal?.previous_close ?? previous?.close;
  const change = signal?.close_change ?? numeric(close) - numeric(previousClose);
  const changePct = signal?.close_change_pct ?? ratioChange(close, previousClose);
  const financialLookup = buildFinancialLookup(financialItems);
  const capitalSummary = summarizeCapitalEvidence(capital);
  const analysisItems = buildMetricAnalysis({ stock, signal, latest, kdj, changePct, capital, capitalSummary, financialLookup, market });
  const specialQuant = useMemo(() => {
    const startedAt = performance.now();
    const value = calculateObserveQuant(series);
    logPerfRecord({ flow: "observe", stage: "frontend_quant", elapsedMs: performance.now() - startedAt,
      cacheStrategy: "local", stockCount: 1, historyRows: series.length, outcome: "ok" }, mobileRuntime);
    return value;
  }, [series, mobileRuntime]);

  const supportingSections = [
    {
      title: "行情与估值",
      items: compactMetricItems([
        ["涨跌额", market === "hk" ? "--" : formatSignedNumber(change)],
        [market === "hk" ? "最新日 K 成交量" : "成交量", formatNumber(latest?.volume)],
        ["总市值", market === "hk" ? "--" : formatMarketCap(stock)],
        ["市盈率", formatNumber(stock.pe)],
        ["市净率", formatNumber(stock.pb)],
        ["ROE", formatRatioPercent(stock.roe)],
        ["股息率", formatRatioPercent(stock.dividend_yield)],
      ]),
    },
    {
      title: "趋势与位置",
      items: compactMetricItems([
        ["信号类型", signal?.signal_type ? signalTypeLabel(signal.signal_type) : "--"],
        ["短期均线", formatNumber(signal?.swl ?? latest?.swl)],
        ["长期均线", formatNumber(signal?.sws ?? latest?.sws)],
        ["多空线", signal?.swl_above_sws ? "短期均线高于长期均线" : signal?.swl_above_sws === false ? "短期均线低于长期均线" : "--"],
      ]),
    },
  ].map(section => ({ ...section, items: section.items.filter(([, value]) => !isMissingMetricText(value)) }))
    .filter(section => section.items.length);
  const detailSections = [
    {
      title: "特殊量化明细",
      items: specialQuant.details,
    },
    {
      title: "KDJ 与交易信号",
      items: compactMetricItems([
        ["K / D / J", kdj ? `${formatNumber(kdj.k)} / ${formatNumber(kdj.d)} / ${formatNumber(kdj.j)}` : "--"],
        ["交叉信号", signal?.kdj_golden_cross ? "金叉" : signal?.kdj_dead_cross ? "死叉" : signal ? "无明显交叉" : "--"],
        ["极端区间", signal ? kdjRangeLabel(signal) : "--"],
        ["操作提示", [
          (signal?.red_hold ?? latest?.red_hold) ? "红持" : "",
          (signal?.cyan_watch ?? latest?.cyan_watch) ? "青观" : "",
          (signal?.short_buy ?? latest?.short_buy) ? "短买" : "",
          (signal?.white_exit ?? latest?.white_exit) ? "白离" : "",
        ].filter(Boolean).join("、") || "--"],
      ]),
    },
    {
      title: "热度与吸筹",
      items: compactMetricItems([
        ["吸筹指标", formatNumber(latest?.accumulation_index)],
        ["吸筹强度", formatNumber(latest?.accumulation_strength)],
        ["波段机会", formatNumber(latest?.swing_opportunity)],
        ["反弹信号", formatNumber(latest?.rebound_signal)],
        ["趋势热度", formatNumber(latest?.trend_heat)],
        ["量价热度", formatNumber(latest?.volume_price_heat)],
        ["异动热度", formatNumber(latest?.anomaly_heat)],
        ["人气热度", formatNumber(latest?.popularity_heat)],
      ]),
    },
    {
      title: "模型评分",
      items: compactMetricItems([
        ["量化分", formatScore(signal?.quant_score, signal?.quant_score_max)],
        ["形态分", formatScore(signal?.pattern_score, signal?.pattern_score_max)],
        ["技术层分", formatNumber(signal?.technical_score)],
        ["形态层分", formatNumber(signal?.pattern_layer_score)],
        ["质量分", formatNumber(signal?.quality_score)],
        ["形态信号", formatList(signal?.pattern_signals, patternSignalLabel)],
        ["触发原因", formatList(signal?.reasons, reasonLabel)],
      ]),
    },
    {
      title: "资金证据",
      items: compactMetricItems([
        ["资金综合分", metricOrMissing(formatNumber(capital?.composite_score))],
        ["证据置信度", capital?.confidence || "暂无"],
        ["资金流", capitalSummary.fundFlow === "--" ? "暂无" : capitalSummary.fundFlow],
        ["消息情绪", capitalSummary.news === "--" ? "暂无" : capitalSummary.news],
        ["技术资金", capitalSummary.technical === "--" ? "暂无" : capitalSummary.technical],
      ]),
    },
  ].map((section) => ({ ...section, items: section.items.filter(([, value]) => value && value !== "--" && value !== "—" && value !== "暂无") }));

  const decisionItems = selectObservationDecisions(analysisItems);
  const verdict = buildObservationVerdict(signal);
  const risks = Array.isArray(signal?.risk_flags) ? [...new Set(signal.risk_flags.map(riskFlagLabel))] : null;
  const nextSignal = buildObservationNextSignal(signal);
  const changeTone: MetricAnalysisTone = numeric(changePct) > 0 ? "positive" : numeric(changePct) < 0 ? "negative" : "neutral";
  const keyMetrics: Array<{ label: string; value: string; tone?: MetricAnalysisTone }> = market === "hk" ? [
    { label: stock.price != null ? "最新价" : "最新日 K 收盘", value: formatHkPrice(close) },
    { label: "涨跌额", value: Number.isFinite(change) ? `${change > 0 ? "+" : ""}${formatHkPrice(change)}` : "暂无", tone: changeTone },
    { label: "涨跌幅", value: formatHkSignedPercent(changePct), tone: changeTone },
    { label: "总市值", value: formatHkAmount(stock.market_cap, stock.quote_currency || "HKD") },
  ] : [
    { label: "最新价", value: metricOrMissing(formatPrice(close)) },
    { label: "涨跌幅", value: metricOrMissing(formatSignedPercent(changePct)), tone: changeTone },
    { label: "支撑位", value: metricOrMissing(formatPrice(signal?.support)) },
    { label: "压力位", value: metricOrMissing(formatPrice(signal?.resistance)) },
  ];
  return (
    <section className="observe-text-metrics observe-decision-summary" aria-label="观察判断">
      <div className="observe-summary-lead">
        <section className={`observe-verdict ${verdict.tone}`} aria-label="当前观察结论">
          <div className="observe-decision-heading">
            <h3>观察摘要</h3>
            {signal?.status && <span className={`state-pill ${signalStatusTone(signal.status)}`}>{signalStatusLabel(signal.status)}</span>}
          </div>
          <h4>{verdict.title}</h4>
          <p className="observe-risk-summary">
            <strong>风险标记</strong>
            {risks?.length ? <span>{risks.join("、")}</span> : risks ? "暂未识别到明确风险标记" : "数据源未提供"}
          </p>
        </section>

        <dl className="observe-key-metrics" aria-label="关键数值">
          {keyMetrics.map((item) => (
            <div key={item.label} className={"observe-fact " + (item.tone || "neutral") + (isMissingMetricText(item.value) ? " is-missing" : "")}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="observe-chart-desk">
        {chart}
        {(stockInformation || supportingSections.length > 0) && (
          <aside className="observe-chart-facts" aria-label="行情参考">
            {stockInformation}
            {supportingSections.map(section => (
              <article key={section.title} className="observe-text-metric-section">
                <h4>{section.title}</h4>
                <dl>
                  {section.items.map(([label, value]) => (
                    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                  ))}
                </dl>
              </article>
            ))}
          </aside>
        )}
      </div>
      {children}
      <CapitalQuantPanel capital={capital} market={market} />
      <PublicMarketIntelligencePanel activeBrokerages={marketActiveBrokerages} holdings={institutionalHoldings} market={market} />

      <details
        className="observe-detail-disclosure"
        open={professionalDetailsOpen}
        onToggle={(event: SyntheticEvent<HTMLDetailsElement>) => setProfessionalDetailsOpen(event.currentTarget.open)}
      >
        <summary><span>专业指标明细</span><small>{expandProfessionalDetails ? "默认展开" : "需要时展开"}</small></summary>
        <p className="observe-verdict-explanation">{verdict.summary}</p>
        <div className="observe-decision-grid" aria-label="核心判断">
          {decisionItems.map((item) => (
            <article key={item.title} className={`observe-fact observe-decision-item ${item.tone}`}>
              <span>{observationDecisionLabel(item.title)}</span>
              <p>{firstSentence(item.text)}</p>
            </article>
          ))}
        </div>
        <section className="observe-next-signal observe-fact" aria-label="下一步观察信号">
          <span>下一步看什么</span>
          <p>{nextSignal}</p>
        </section>
        <ObserveSpecialQuant conclusions={specialQuant.conclusions} />
        <div className="observe-text-metric-sections">
          {detailSections.filter((section) => section.items.length).map((section) => (
            <article key={section.title} className="observe-text-metric-section">
              <h4>{section.title}</h4>
              <div className="observe-text-metric-grid">
                {section.items.map(([label, value]) => (
                  <div key={`${section.title}-${label}`} className={"observe-text-metric-item" + (value.length > 40 ? " metric-long" : "")}>
                    <span>{label}</span>
                    <strong>{value}</strong>
                  </div>
                ))}
              </div>
            </article>
          ))}
        </div>
      </details>

      <p className="observe-metric-analysis-disclaimer">仅供选股研究，不构成投资建议；请结合公告、财报和自身风险承受能力独立判断。</p>
    </section>
  );
}

function ObserveSpecialQuant({ conclusions }: { conclusions: ObserveQuantConclusion[] }) {
  return (
    <section className="observe-special-quant" aria-label="特殊量化结论">
      {conclusions.map((item) => (
        <article key={item.key} className={`observe-fact observe-special-quant-item ${item.tone}`}>
          <span>{item.label}</span>
          <strong>{item.state}</strong>
          <p>{item.summary}</p>
        </article>
      ))}
    </section>
  );
}

function CapitalQuantPanel({ capital, market }: { capital?: CapitalEvidenceResult | null; market: ObserveResult["market"] }) {
  const isHk = market === "hk";
  const items = capital?.items || [];
  const proxy = items.find((item) => item.category === "fund_flow" && isLocalFundFlowProxy(item));
  const mainFlow = buildMainFundFlowView(capital);

  const proxyScore = numeric(proxy?.score);
  const proxyTone: MetricAnalysisTone = Number.isFinite(proxyScore)
    ? proxyScore >= 60 ? "positive" : proxyScore <= 40 ? "negative" : "neutral"
    : "neutral";
  const proxyDirection = capitalMetricValue(proxy, "推断方向") !== "暂无"
    ? capitalMetricValue(proxy, "推断方向")
    : proxyDirectionFromScore(proxyScore);
  const proxyMetrics: CapitalQuantMetric[] = proxy ? [
    { label: "代理分", value: Number.isFinite(proxyScore) ? `${formatNumber(proxyScore)}/100` : capitalMetricValue(proxy, "隐性资金代理分"), tone: proxyTone },
    { label: "推断方向", value: proxyDirection, tone: proxyTone },
    { label: "量价热度", value: capitalMetricValue(proxy, "量价热度") },
    { label: "吸筹强度", value: capitalMetricValue(proxy, "吸筹强度") },
  ] : [];
  const proxyMeta = proxy ? [
    capitalMetricPart("趋势热度", capitalMetricValue(proxy, "趋势热度")),
    capitalMetricPart("异动热度", capitalMetricValue(proxy, "异动热度")),
  ].filter(Boolean).join(" · ") : "";

  return (
    <section className="observe-capital-quant" aria-label="主力资金与量价代理">
      <header>
        <h4>资金量化证据</h4>
        <small>{isHk && !mainFlow.available ? "港股资金流数据源暂未接入" : "主力资金 · 量价代理"}</small>
      </header>
      <article className={"capital-main-flow " + mainFlow.tone + (mainFlow.available ? "" : " unavailable")}>
        <header>
          <div>
            <h5>{isHk ? "港股主力资金流" : "最新交易日主力资金"}</h5>
            <small>{isHk && !mainFlow.available ? "港股资金流数据源暂未接入" : `${mainFlow.tradeDate} · ${mainFlow.source}`}</small>
          </div>
          <span>{mainFlow.status}</span>
        </header>
        {mainFlow.available ? (
          <CapitalQuantMetrics metrics={[
            { label: "主力净流入额", value: mainFlow.netAmount, tone: mainFlow.tone },
            { label: "主力净占比", value: mainFlow.netRatio, tone: mainFlow.tone },
            { label: "主力介入度", value: mainFlow.involvement },
            { label: "超大单净流入", value: mainFlow.superLargeAmount },
            { label: "大单净流入", value: mainFlow.largeAmount },
            { label: "中小单净流入", value: mainFlow.smallMediumAmount },
          ]} />
        ) : (
          <p className="capital-main-flow-missing">
            {isHk && !mainFlow.available
              ? "当前免费港股数据源未返回主力资金流；行情代理无法补出此字段。"
              : proxy
              ? "主力资金接口暂不可用，以下为本地量价代理估算。"
              : "主力资金接口暂不可用，当前没有可用的量价代理估算。"}
          </p>
        )}
        <details className="capital-quant-note-details">
          <summary>口径说明</summary>
          <p><strong>怎么看：</strong>{mainFlow.conclusion}</p>
          <p>介入度按净占比绝对值分档：低 &lt;3%，中 3%-8%，高 ≥8%；高介入只代表主力交易影响较大，不代表一定上涨。</p>
        </details>
      </article>
      <div className="capital-quant-lanes">
        {proxy && (
          <article className="observe-fact capital-quant-lane proxy">
            <header>
              <h5>量价资金代理</h5>
              <small className="capital-quant-estimate">估算 · {proxy.confidence || "中"}置信</small>
            </header>
            <CapitalQuantMetrics metrics={proxyMetrics} />
            {proxyMeta && (
              <details className="capital-quant-more">
                <summary>更多代理数据</summary>
                <p>{proxyMeta}</p>
              </details>
            )}
            <p className="capital-quant-note">量价模型估算，非交易所披露数据，也不代表主力净流入。</p>
          </article>
        )}
      </div>
    </section>
  );
}

function PublicMarketIntelligencePanel({
  activeBrokerages,
  holdings,
  market,
}: {
  activeBrokerages?: MarketActiveBrokerageBoard | null;
  holdings?: InstitutionalHoldingsSnapshot | null;
  market: ObserveResult["market"];
}) {
  const isHk = market === "hk";
  return (
    <section className="public-market-intelligence" aria-label="龙虎榜和机构持仓公开信息">
      <article className="public-market-intelligence-block">
        <header>
          <div>
            <h4>{isHk ? "港股营业部与龙虎榜" : "全市场每日活跃营业部"}</h4>
            <small>{activeBrokerages?.status === "available"
              ? `${activeBrokerages.trade_date || "日期暂缺"} · ${activeBrokerages.source || "公开榜单"}`
              : isHk ? "港股营业部与龙虎榜数据源暂未接入" : `${activeBrokerages?.trade_date || "日期暂缺"} · 东方财富公开龙虎榜统计`}</small>
          </div>
          <span>{activeBrokerages?.status === "available" ? `前 ${activeBrokerages.items.length} 席` : isHk ? "数据源未覆盖" : "数据暂缺"}</span>
        </header>
        {activeBrokerages?.status === "available" && activeBrokerages.items.length ? (
          <>
            <div className="public-market-table-wrap">
              <table className="public-market-table" aria-label="全市场每日活跃营业部榜单">
                <thead><tr><th>排名 / 营业部</th><th>买 / 卖次数</th><th>买入金额</th><th>卖出金额</th><th>净买入</th></tr></thead>
                <tbody>
                  {activeBrokerages.items.map((item) => (
                    <tr key={`${item.rank}-${item.code || item.name}`}>
                      <td><strong>{item.rank}. {item.name}</strong><small>{item.stock_count} 只股票</small></td>
                      <td>{item.buy_appearances} / {item.sell_appearances}</td>
                      <td>{formatMarketAmount(item.buy_amount)}</td>
                      <td>{formatMarketAmount(item.sell_amount)}</td>
                      <td className={item.net_amount >= 0 ? "positive" : "negative"}>{formatMarketAmount(item.net_amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="capital-quant-note">按营业部当日买卖出现次数排序；统计范围仅限公开龙虎榜席位。</p>
          </>
        ) : (
          <p className="capital-quant-empty">
            {activeBrokerages?.note || (isHk ? "免费港股行情源不提供 A 股式龙虎榜营业部统计。" : "尚无全市场营业部榜单数据。")}
          </p>
        )}
      </article>

      <article className="public-market-intelligence-block">
        <header>
          <div>
            <h4>{isHk ? "港股机构持仓" : "机构持仓"}</h4>
            <small>
              {holdings?.report_period || (isHk ? "港股机构持仓数据源暂未接入" : "报告期暂缺")}
              {holdings?.report_date ? ` · 截至 ${holdings.report_date}` : ""}
              {holdings?.disclosed_at ? ` · 披露 ${holdings.disclosed_at}` : ""}
            </small>
          </div>
          <span>{holdings?.status === "available" ? `${holdings.items.length} 家` : isHk ? "数据源未覆盖" : "数据暂缺"}</span>
        </header>
        {holdings?.status === "available" && holdings.items.length ? (
          <>
            <div className="public-market-table-wrap">
              <table className="public-market-table" aria-label="报告期机构持仓">
                <thead><tr><th>股东排名 / 名称</th><th>类别</th><th>持股比例</th><th>持仓变化</th></tr></thead>
                <tbody>
                  {holdings.items.map((item) => (
                    <tr key={`${item.rank}-${item.name}`}>
                      <td><strong>{item.rank}. {item.name}</strong></td>
                      <td>{item.type || "机构"}</td>
                      <td>{formatNumber(item.ratio)}%</td>
                      <td>{item.change}{item.change_ratio != null ? `（${formatSignedPercent(item.change_ratio)}）` : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="capital-quant-note">持仓为报告期末的前十大流通股东披露，不代表当前实时持仓。</p>
          </>
        ) : (
          <p className="capital-quant-empty">
            {holdings?.status === "no_institutional_holders"
              ? "本报告期前十大流通股东中暂无识别到机构类别。"
              : holdings?.note || (isHk ? "当前免费港股财务源没有提供机构持仓明细；行情刷新不会补出此字段。" : "尚无机构持仓披露数据。")}
          </p>
        )}
      </article>
    </section>
  );
}

function formatMarketAmount(amount: number): string {
  const absolute = Math.abs(amount);
  const formatted = absolute >= 100_000_000
    ? `${formatNumber(absolute / 100_000_000)} 亿`
    : `${formatNumber(absolute / 10_000)} 万`;
  return amount < 0 ? `-${formatted}` : formatted;
}

type CapitalQuantMetric = {
  label: string;
  value: string;
  tone?: MetricAnalysisTone;
};

function CapitalQuantMetrics({ metrics }: { metrics: CapitalQuantMetric[] }) {
  return (
    <dl className="capital-quant-metrics">
      {metrics.map((metric) => (
        <div key={metric.label} className={`observe-fact ${metric.tone || "neutral"}${isMissingMetricText(metric.value) ? " is-missing" : ""}`}>
          <dt>{metric.label}</dt>
          <dd>{metric.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function capitalMetricValue(item: CapitalEvidenceItem | null | undefined, key: string): string {
  const value = item?.metrics?.[key];
  if (value == null) return "暂无";
  const text = String(value).trim();
  return !text || text === "-" || text === "--" || text === "—" ? "暂无" : text;
}

function capitalMetricPart(label: string, value: string): string {
  return value === "暂无" ? "" : `${label} ${value}`;
}

function isMissingMetricText(value: string): boolean {
  const text = String(value || "").trim();
  return !text || text === "暂无" || text === "--" || text === "—" || text === "-";
}

function proxyDirectionFromScore(score: number): string {
  if (!Number.isFinite(score)) return "暂无";
  if (score >= 60) return "偏流入";
  if (score <= 40) return "偏流出";
  return "中性";
}

type MetricAnalysisTone = "positive" | "warning" | "negative" | "neutral";

type MetricAnalysisItem = {
  title: string;
  text: string;
  tone: MetricAnalysisTone;
};

function selectObservationDecisions(items: MetricAnalysisItem[]): MetricAnalysisItem[] {
  const preferred = ["趋势位置", "行情估值", "财务资金"]
    .map((title) => items.find((item) => item.title === title))
    .filter((item): item is MetricAnalysisItem => Boolean(item));
  return preferred.length ? preferred : items.slice(0, 3);
}

function firstSentence(text: string): string {
  const sentence = String(text || "").split("。").find((item) => item.trim());
  return sentence ? `${sentence.trim()}。` : "当前证据不足。";
}

function observationDecisionLabel(title: string): string {
  const labels: Record<string, string> = {
    趋势位置: "趋势位置",
    行情估值: "价格表现",
    财务资金: "财务概览",
  };
  return labels[title] || title;
}

function buildObservationVerdict(signal?: TrendIndicatorSignal | null): { title: string; summary: string; tone: MetricAnalysisTone } {
  const tone = signalStatusTone(signal?.status);
  if (Array.isArray(signal?.risk_flags) && signal.risk_flags.length) {
    return {
      title: tone === "negative" ? "趋势承压，先等待风险收敛" : "已有方向，但风险尚未解除",
      summary: "先确认风险信号是否消退，再判断趋势是否成立。",
      tone: tone === "negative" ? "negative" : "warning",
    };
  }
  if (tone === "positive") return { title: "趋势偏强，进入确认阶段", summary: "积极结构已经出现，下一步验证压力位突破和量能延续。", tone };
  if (tone === "negative") return { title: "趋势偏弱，暂不急于下结论", summary: "价格与趋势结构仍承压，重点观察支撑是否有效。", tone };
  if (tone === "warning") return { title: "信号未确认，适合继续观察", summary: "当前有变化，但证据还不足以形成稳定方向。", tone };
  return { title: "方向尚未形成，等待关键信号", summary: "当前证据偏中性，优先观察趋势、量能和关键价位能否形成一致。", tone: "neutral" };
}

function buildObservationNextSignal(signal?: TrendIndicatorSignal | null): string {
  const support = formatPrice(signal?.support);
  const resistance = formatPrice(signal?.resistance);
  const supportText = support !== "--" ? `${support} 支撑` : "关键支撑";
  const resistanceText = resistance !== "--" ? `${resistance} 压力位` : "上方压力位";
  const tone = signalStatusTone(signal?.status);
  if (signal?.kdj_overbought) return `先看超买状态能否降温，同时确认回落时 ${supportText} 是否有效。`;
  if (signal?.kdj_dead_cross) return `先看 KDJ 死叉是否修复，并确认价格能否守住 ${supportText}。`;
  if (tone === "positive") return `关注能否放量突破 ${resistanceText}；若回落，再看 ${supportText} 是否有效。`;
  if (tone === "negative") return `关注价格能否重新站稳 ${supportText}，并等待短期均线与长期均线关系改善。`;
  return `等待趋势方向与成交量形成一致；向上关注 ${resistanceText}，向下关注 ${supportText}。`;
}
function buildMetricAnalysis({
  stock,
  signal,
  latest,
  kdj,
  changePct,
  capital,
  capitalSummary,
  financialLookup,
  market,
}: {
  stock: StockItem;
  signal?: TrendIndicatorSignal | null;
  latest: TrendIndicatorPoint | null;
  kdj: { k?: number | null; d?: number | null; j?: number | null } | null;
  changePct: unknown;
  capital?: CapitalEvidenceResult | null;
  capitalSummary: Record<string, string>;
  financialLookup: Map<string, string>;
  market: ObserveResult["market"];
}): MetricAnalysisItem[] {
  const items: MetricAnalysisItem[] = [];
  const pct = numeric(changePct);
  const pe = numeric(stock.pe);
  const pb = numeric(stock.pb);
  const roe = numeric(stock.roe);
  const quant = numeric(signal?.quant_score);
  const quantMax = numeric(signal?.quant_score_max);
  const pattern = numeric(signal?.pattern_score);
  const patternMax = numeric(signal?.pattern_score_max);
  const capitalScore = numeric(capital?.composite_score);
  const accumulation = numeric(latest?.accumulation_strength ?? latest?.accumulation_index);
  const trendHeat = numeric(latest?.trend_heat);
  const volumeHeat = numeric(latest?.volume_price_heat);
  const k = numeric(kdj?.k);
  const d = numeric(kdj?.d);
  const j = numeric(kdj?.j);

  const priceText = Number.isFinite(pct)
    ? `近端涨跌幅为 ${market === "hk" ? formatHkSignedPercent(pct) : formatSignedPercent(pct)}，${pct > 0.03 ? "短线情绪偏强" : pct < -0.03 ? "短线承压较明显" : pct > 0 ? "价格小幅走强" : pct < 0 ? "价格小幅回落" : "价格变化不大"}。`
    : "当前缺少可用涨跌幅，价格动量需要结合图表确认。";
  const valuationBits = [
    Number.isFinite(pe) ? `PE ${formatNumber(pe)}` : "PE 暂缺",
    Number.isFinite(pb) ? `PB ${formatNumber(pb)}` : "PB 暂缺",
    Number.isFinite(roe) ? `ROE ${formatRatioPercent(roe)}` : "ROE 暂缺",
  ];
  items.push({
    title: "行情估值",
    tone: pct > 0.03 ? "positive" : pct < -0.03 ? "negative" : "neutral",
    text: `${priceText} 估值侧 ${valuationBits.join("、")}，更适合与同行业分位做横向比较。`,
  });

  const signalState = signalStatusLabel(signal?.status);
  const signalType = signalTypeLabel(signal?.signal_type);
  const trendPosition = signal?.swl_above_sws === true ? "短期均线位于长期均线上方，趋势结构偏积极" : signal?.swl_above_sws === false ? "短期均线位于长期均线下方，趋势结构仍需观察" : "短期均线/长期均线关系暂不完整";
  const riskText = Array.isArray(signal?.risk_flags) && signal.risk_flags.length ? `风险标记包括 ${formatList(signal.risk_flags, riskFlagLabel)}。` : "暂未识别到明确风险标记。";
  items.push({
    title: "趋势位置",
    tone: signalStatusTone(signal?.status),
    text: `当前信号为${signalState}，类型为${signalType}；${trendPosition}。${riskText}`,
  });

  if (Number.isFinite(k) || Number.isFinite(d) || Number.isFinite(j) || signal?.kdj_golden_cross || signal?.kdj_dead_cross) {
    const cross = signal?.kdj_golden_cross ? "出现金叉信号" : signal?.kdj_dead_cross ? "出现死叉信号" : "暂未出现明显交叉信号";
    const range = kdjRangeLabel(signal || {});
    const zone = range === "高低位信号分歧" ? "高低位信号分歧，需要结合各线数值和方向核验"
      : range === "超买" ? "处于超买区，追高风险上升" : range === "超卖" ? "处于超卖区，反弹信号需要成交确认" : range;
    items.push({
      title: "KDJ 信号",
      tone: signal?.kdj_dead_cross || range === "超买" || range === "高低位信号分歧" ? "warning" : signal?.kdj_golden_cross ? "positive" : "neutral",
      text: `K/D/J 为 ${formatNumber(k)} / ${formatNumber(d)} / ${formatNumber(j)}，${cross}，${zone}。`,
    });
  }

  if (Number.isFinite(accumulation) || Number.isFinite(trendHeat) || Number.isFinite(volumeHeat)) {
    const heatText = [
      Number.isFinite(accumulation) ? `吸筹强度 ${formatNumber(accumulation)}` : "吸筹暂缺",
      Number.isFinite(trendHeat) ? `趋势热度 ${formatNumber(trendHeat)}` : "趋势热度暂缺",
      Number.isFinite(volumeHeat) ? `量价热度 ${formatNumber(volumeHeat)}` : "量价热度暂缺",
    ].join("、");
    const tone: MetricAnalysisTone = accumulation >= 60 || trendHeat >= 60 || volumeHeat >= 60 ? "positive" : accumulation <= 20 && trendHeat <= 20 ? "warning" : "neutral";
    items.push({
      title: "热度吸筹",
      tone,
      text: `${heatText}。若热度走强但价格接近压力位，应重点观察量能延续性。`,
    });
  }

  if (Number.isFinite(quant) || Number.isFinite(pattern)) {
    const quantRatio = Number.isFinite(quant) && Number.isFinite(quantMax) && quantMax > 0 ? quant / quantMax : NaN;
    const patternRatio = Number.isFinite(pattern) && Number.isFinite(patternMax) && patternMax > 0 ? pattern / patternMax : NaN;
    const scoreTone: MetricAnalysisTone = quantRatio >= 0.65 || patternRatio >= 0.65 ? "positive" : quantRatio <= 0.35 && patternRatio <= 0.35 ? "warning" : "neutral";
    items.push({
      title: "模型评分",
      tone: scoreTone,
      text: `量化分 ${formatScore(signal?.quant_score, signal?.quant_score_max)}，形态分 ${formatScore(signal?.pattern_score, signal?.pattern_score_max)}；评分用于排序和观察，不等同于确定性结论。`,
    });
  }

  const eps = financialMetricValue(financialLookup, [
    "latest_eps",
    "eps",
    "EPS",
    "最新每股收益",
    "每股收益",
    "estimated_eps",
    "每股收益(估算)",
    "每股收益(计算)",
  ]) || formatStockEps(stock);
  const profitGrowth = market === "hk" ? financialMetricValue(financialLookup, [
    "net_profit_yoy", "net_profit_parent_yoy", "归母净利润同比", "归母净利同比",
  ]) : financialMetricValue(financialLookup, [
    "deducted_net_profit_growth_rate",
    "扣非净利润增长率",
    "扣非净利同比",
    "扣非增长",
  ]) || formatStockProfitGrowth(stock);
  const capitalText = capital ? `资金综合分 ${formatNumber(capitalScore)}，证据置信度 ${capital.confidence || "--"}；资金流 ${capitalSummary.fundFlow}。` : "资金证据暂缺，不能把缺失数据解读为流入或流出。";
  items.push({
    title: "财务资金",
    tone: capitalScore >= 60 ? "positive" : capitalScore <= 30 ? "warning" : "neutral",
    text: `财务侧 EPS ${eps || "暂缺"}、${market === "hk" ? "归母净利同比" : "扣非增长"} ${profitGrowth || "暂缺"}。${capitalText}`,
  });

  return items;
}
function buildFinancialLookup(items: FinancialIndicatorItem[]): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const item of items || []) {
    const value = item.value == null || item.value === "" ? "" : String(item.value);
    if (!value) continue;
    if (item.metric_key) lookup.set(item.metric_key, value);
    if (item.label) lookup.set(item.label, value);
  }
  return lookup;
}

function financialMetricValue(lookup: Map<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = lookup.get(key)?.trim();
    if (value && !["--", "—", "暂无", "暂缺"].includes(value)) return value;
  }
  return "";
}

function formatStockEps(stock: StockItem): string {
  const value = formatNumber(stock.latest_eps ?? stock.eps);
  return value === "—" ? "" : `${value}元`;
}

function formatStockProfitGrowth(stock: StockItem): string {
  const value = formatPercent(stock.deducted_net_profit_growth_rate);
  return value === "—" ? "" : value;
}
function summarizeCapitalEvidence(capital?: CapitalEvidenceResult | null): Record<string, string> {
  const sections = capital?.sections || [];
  return {
    fundFlow: evidenceSectionSummary(sections, ["fund_flow", "资金流"]),
    news: evidenceSectionSummary(sections, ["news_sentiment", "message_sentiment", "消息"]),
    technical: evidenceSectionSummary(sections, ["technical_behavior", "technical", "技术"]),
  };
}

function evidenceSectionSummary(sections: CapitalEvidenceSection[], keys: string[]): string {
  const section = sections.find((item) => keys.some((key) => item.key?.includes(key) || item.title?.includes(key)));
  if (!section) return "--";
  const score = section.score == null ? "" : `${formatNumber(section.score)}分`;
  const state = section.available === false ? "暂无证据" : section.summary || section.items?.[0]?.title || "有证据";
  return [score, state].filter(Boolean).join(" · ");
}

function compactMetricItems(items: Array<[string, string]>): Array<[string, string]> {
  return items.map(([label, value]) => [label, value || "--"]);
}

function numeric(value: unknown): number {
  if (value == null || value === "") return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function ratioChange(value: unknown, base: unknown): number | null {
  const current = numeric(value);
  const previous = numeric(base);
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  return (current - previous) / previous;
}

function formatSignedNumber(value: unknown): string {
  const n = numeric(value);
  if (!Number.isFinite(n)) return "--";
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}`;
}

function formatSignedPercent(value: unknown): string {
  const n = numeric(value);
  if (!Number.isFinite(n)) return "--";
  const percent = Math.abs(n) <= 1 ? n * 100 : n;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(2)}%`;
}

export function formatObserveTime(value: unknown, fallback = "数据时间未知"): string {
  if (value == null || value === "") return fallback;
  const text = String(value).trim();
  if (!text) return fallback;

  const compact = text.match(/^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})?)?$/);
  if (compact) {
    const [, year, month, day, hour, minute] = compact;
    return hour && minute ? `${year}-${month}-${day} ${hour}:${minute}` : `${year}-${month}-${day}`;
  }

  const separated = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?/);
  if (separated) {
    const [, year, month, day, hour, minute] = separated;
    const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    return hour && minute ? `${date} ${hour.padStart(2, "0")}:${minute}` : date;
  }

  return text;
}

function formatMarketCap(stock: StockItem): string {
  if (stock.market_cap_billion != null) return `${formatNumber(stock.market_cap_billion)}亿`;
  return formatNumber(stock.market_cap);
}


function formatScore(value: unknown, max: unknown): string {
  const n = numeric(value);
  if (!Number.isFinite(n)) return "--";
  const m = numeric(max);
  return Number.isFinite(m) && m > 0 ? `${n}/${m}` : String(n);
}

function formatList(values: unknown, mapper?: (value: unknown) => string): string {
  if (!Array.isArray(values) || !values.length) return "--";
  return values.map((item) => mapper ? mapper(item) : String(item)).filter(Boolean).join("、") || "--";
}

const warnedObserveLabelValues = new Set<string>();

function unmappedObserveLabel(kind: string, value: unknown, fallback = "未识别类型"): string {
  const text = String(value || "").trim();
  if (!text) return "--";
  const key = `${kind}:${text}`;
  if (!warnedObserveLabelValues.has(key)) {
    warnedObserveLabelValues.add(key);
    console.warn(`[observe-summary] unmapped ${kind}: ${text}`);
  }
  return fallback;
}

export function signalTypeLabel(value: unknown): string {
  const labels: Record<string, string> = {
    bullish: "看多",
    bearish: "看空",
    neutral: "中性",
    watch: "观察",
    buy_setup: "买点预备",
    exit: "离场",
    uptrend: "上升趋势",
    trend_continuation: "趋势延续",
    trend_reversal: "趋势反转",
    range_bound: "区间震荡",
    breakout_attempt: "突破尝试",
    risk_warning: "风险预警",
    breakout_chase: "突破追踪",
    pullback_buy: "回踩买点",
  };
  const key = String(value || "").trim();
  return labels[key] || unmappedObserveLabel("signal_type", value);
}

export function riskFlagLabel(value: unknown): string {
  const labels: Record<string, string> = {
    high_upper_shadow: "上影线偏长",
    bearish_long_ma_stack: "均线空头排列",
    kdj_overbought: "KDJ 超买",
    kdj_dead_cross: "KDJ 死叉",
    below_support: "跌破支撑",
    insufficient_history: "历史样本不足",
    low_volume: "成交量不足",
    breakdown_ma20: "跌破 20 日均线",
    white_exit: "白线离场",
    volume_stall: "放量滞涨",
    macd_bearish_divergence: "MACD 顶背离",
    swl_below_sws: "短期均线低于长期均线",
    weak_final_score: "综合评分偏弱",
  };
  const key = String(value || "").trim();
  return labels[key] || unmappedObserveLabel("risk_flag", value);
}

export function patternSignalLabel(value: unknown): string {
  const labels: Record<string, string> = {
    red_hold: "红持",
    cyan_watch: "青观",
    short_buy: "短买",
    white_exit: "白离",
    swl_above_sws: "短期均线高于长期均线",
    swl_below_sws: "短期均线低于长期均线",
    kdj_golden_cross: "KDJ 金叉",
    kdj_dead_cross: "KDJ 死叉",
    accumulation_strength: "吸筹增强",
    bottom_accumulation: "底部吸筹",
    swing_opportunity: "波段机会",
    rebound_signal: "反弹信号",
    dragon_trend_volume: "趋势量能共振",
  };
  const key = String(value || "").trim();
  return labels[key] || unmappedObserveLabel("pattern_signal", value);
}

function kdjFromSignal(signal: { k?: number | null; d?: number | null; j?: number | null } | null | undefined) {
  const k = finiteNumber(signal?.k);
  const d = finiteNumber(signal?.d);
  const j = finiteNumber(signal?.j);
  return k == null || d == null || j == null ? null : { k, d, j };
}

function latestKdjFromSeries(series: TrendIndicatorPoint[]) {
  for (let index = series.length - 1; index >= 0; index -= 1) {
    const kdj = kdjFromSignal(series[index]);
    if (kdj) return kdj;
  }
  const bars = toDailyBars(series);
  const computed = computeKdj(bars);
  return computed.length ? computed[computed.length - 1] : null;
}

function signalStatusLabel(status?: string): string {
  const labels: Record<string, string> = {
    neutral: "中性",
    positive: "偏强",
    negative: "偏弱",
    bullish: "看多",
    bearish: "看空",
    buy_setup: "买点预备",
    exit: "离场",
    uptrend: "上升趋势",
    hold: "持有",
    watch: "观察",
    oversold: "超卖",
  };
  return labels[String(status || "neutral")] || String(status || "中性");
}

function signalStatusTone(status?: string): "positive" | "negative" | "warning" | "neutral" {
  switch (status) {
    case "positive":
    case "bullish":
    case "buy_setup":
    case "uptrend":
    case "hold":
      return "positive";
    case "negative":
    case "bearish":
    case "exit":
      return "negative";
    case "watch":
    case "oversold":
      return "warning";
    default:
      return "neutral";
  }
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}
