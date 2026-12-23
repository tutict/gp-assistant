import { useWorkspaceState, useWorkspaceStatus, useWorkspaceStore } from "../../hooks/useWorkspace";
import { formatLocalDataError, localDataPreview, localDataSummary } from "../../lib/localData";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AdaptiveScreenRequest, BacktestResult, DataStatus, EquityPoint, StockItem, VolatilitySnapshot, WatchlistItem } from "../../types";
import type { FilterCriteria } from "../FilterBar";
import { getJson, postJson } from "../../lib/tauri";
import { buildBacktestRequest, requireBacktestResult } from "../../lib/contracts";
import { parseResearchReport } from "../../lib/stockResearch";
import {
  currentSystemDateInputValue,
  formatMoney,
  formatNumber,
  formatPercent,
  formatSignedPercent,
  normalizeBacktestDateRange,
  normalizeStockCode,
} from "../../lib/format";
import { RawJson } from "../RawJson";
import { PanelFeedback } from "../ui/PanelFeedback";
import { LocalFirstRunControl } from "../LocalFirstRunControl";
import type { BacktestRouteRequest, BacktestSource } from "../../lib/viewNavigation";
import { ALL_INDUSTRY_OPTIONS, industryFilterHint, isLegacyBroadIndustry } from "../../lib/screenIndustryOptions";
import { MARKET_SCOPE_OPTIONS, normalizeMarketScope } from "../../lib/screenScopeOptions";
import {
  buildVolatilityInterpretation,
  VOLATILITY_INTERPRETATION_METHOD,
} from "../../lib/volatilityInterpretation";


export function backtestStrategyLabel(mode: unknown): string {
  if (mode === "walk_forward") return "滚动验证";
  if (mode === "adaptive_swing_v1") return "自适应波段";
  if (mode === "adaptive_swing_v2") return "校准自适应波段";
  return "候选快照";
}

interface BacktestPanelProps {
  criteria: FilterCriteria;
  watchlist: WatchlistItem[];
  preferredSource?: BacktestRouteRequest | null;
  onPreferredSourceConsumed?: (requestId: number) => void;
  market?: "cn" | "hk";
  marketStatus?: DataStatus | null;
  onMarketDataChanged?: () => void;
}

interface CompletedBacktestConditions {
  scope: string;
  dates: string;
  mode: string;
  cost: string;
}

function backtestScopeLabel(industry: string | undefined, marketScope: unknown, market: "cn" | "hk"): string {
  const industryLabel = industry?.trim();
  if (market === "hk") return `${industryLabel || "全部行业"} / 全部港币股票`;
  return [industryLabel, normalizeMarketScope(marketScope)].filter(Boolean).join(" / ") || "全部行业 / 全部范围";
}

export function BacktestPanel({ criteria, watchlist, preferredSource, onPreferredSourceConsumed, market = "cn", marketStatus, onMarketDataChanged }: BacktestPanelProps) {
  const workspace = useWorkspaceStore();
  const workspaceStatus = useWorkspaceStatus();
  const statePrefix = market === "hk" ? "hk.backtest" : "backtest";
  const defaultCriteria = market === "hk" ? { ...criteria, includeSt: true, requireInstitutionBuyRatio: false, industry: "", marketScope: "", minRoe: "", maxPe: "", maxPb: "", minMcap: "" } : { ...criteria };
  const [source, setSource] = useWorkspaceState<BacktestSource>(market === "hk" ? `${statePrefix}.source` : "app.backtest.source", "criteria");
  const [start, setStart] = useWorkspaceState(`${statePrefix}.start`, "2020-01-01");
  const [end, setEnd] = useWorkspaceState(`${statePrefix}.end`, currentSystemDateInputValue());
  const [topN, setTopN] = useWorkspaceState(`${statePrefix}.topN`, 10);
  const [rebalance, setRebalance] = useWorkspaceState(`${statePrefix}.rebalance`, "monthly");
  const [benchmark, setBenchmark] = useWorkspaceState(`${statePrefix}.benchmark`, "candidate_equal_weight");
  const [strategyMode, setStrategyMode] = useWorkspaceState(`${statePrefix}.strategyMode`, "candidate_snapshot");
  const [savedAdaptiveSpec, saveAdaptiveSpec] = useWorkspaceState<AdaptiveScreenRequest | null>(`${statePrefix}.adaptiveSpec`, null);
  const adaptiveScreenSpec = market === "hk" ? undefined : savedAdaptiveSpec ?? undefined;
  const setAdaptiveScreenSpec = (spec: AdaptiveScreenRequest | undefined) => saveAdaptiveSpec(spec ?? null);
  const [workingCriteria, setWorkingCriteria] = useWorkspaceState<FilterCriteria>(`${statePrefix}.criteria`, defaultCriteria);
  const [costBps, setCostBps] = useWorkspaceState(`${statePrefix}.costBps`, 10);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resultSignature, setResultSignature] = useState("");
  const [completedConditions, setCompletedConditions] = useState<CompletedBacktestConditions | null>(null);
  const [parametersExpanded, setParametersExpanded] = useState(true);
  const parametersCollapsed = Boolean(result) && !parametersExpanded;
  const parameterGroupsId = useId();
  const resultHeadingId = useId();
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const requestInFlightRef = useRef(false);
  const requestVersionRef = useRef(0);
  const consumedPreferredRequestIdRef = useRef<number | null>(null);
  const dateRangeHydratedRef = useRef(false);
  const watchlistSignature = watchlist.map((item) => item.code.toUpperCase()).join("|");
  const previousWatchlistSignatureRef = useRef(watchlistSignature);
  const today = currentSystemDateInputValue();
  const normalizedDateRange = useMemo(
    () => normalizeBacktestDateRange(start, end, today),
    [end, start, today],
  );

  useEffect(() => {
    if (!completedConditions) return;
    const heading = resultHeadingRef.current;
    heading?.focus?.({ preventScroll: true });
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    heading?.scrollIntoView?.({ block: "start", behavior: reducedMotion ? "auto" : "smooth" });
  }, [completedConditions]);

  useEffect(() => {
    if (!workspaceStatus.ready || dateRangeHydratedRef.current) return;
    dateRangeHydratedRef.current = true;
    if (start !== normalizedDateRange.startDate) setStart(normalizedDateRange.startDate);
    if (end !== normalizedDateRange.endDate) setEnd(normalizedDateRange.endDate);
  }, [end, normalizedDateRange.endDate, normalizedDateRange.startDate, setEnd, setStart, start, workspaceStatus.ready]);

  useEffect(() => {
    if (!preferredSource) {
      consumedPreferredRequestIdRef.current = null;
      return;
    }
    if (consumedPreferredRequestIdRef.current === preferredSource.requestId) return;
    consumedPreferredRequestIdRef.current = preferredSource.requestId;
    if (preferredSource.requestId === -1) {
      setSource(preferredSource.source);
      if (!workspace.get(`${statePrefix}.criteria`, undefined)) setWorkingCriteria(defaultCriteria);
      onPreferredSourceConsumed?.(preferredSource.requestId);
      return;
    }
    const nextAdaptiveScreenSpec = market !== "hk" && preferredSource.source === "criteria"
      ? preferredSource.adaptiveScreenSpec
      : undefined;
    requestVersionRef.current += 1;
    setSource(preferredSource.source);
    setAdaptiveScreenSpec(nextAdaptiveScreenSpec);
    setWorkingCriteria(
      preferredSource.source === "criteria"
        ? { ...(preferredSource.criteriaSnapshot ?? criteria) }
        : defaultCriteria,
    );
    setStrategyMode(nextAdaptiveScreenSpec ? "adaptive_swing_v1" : "candidate_snapshot");
    setResult(null);
    setCompletedConditions(null);
    setParametersExpanded(true);
    setError(null);
    onPreferredSourceConsumed?.(preferredSource.requestId);
  }, [criteria, onPreferredSourceConsumed, preferredSource]);

  useEffect(() => {
    if (previousWatchlistSignatureRef.current === watchlistSignature) return;
    previousWatchlistSignatureRef.current = watchlistSignature;
    if (source !== "watchlist") return;
    requestVersionRef.current += 1;
    setResult(null);
    setCompletedConditions(null);
    setParametersExpanded(true);
    setError(null);
  }, [source, watchlistSignature]);

  const selectSource = (nextSource: BacktestSource) => {
    if (nextSource === source) return;
    requestVersionRef.current += 1;
    setSource(nextSource);
    if (nextSource === "watchlist") {
      if (adaptiveScreenSpec) setWorkingCriteria({ ...criteria });
      setAdaptiveScreenSpec(undefined);
      setStrategyMode("candidate_snapshot");
    }
    setResult(null);
    setCompletedConditions(null);
    setParametersExpanded(true);
    setError(null);
  };

  const effectiveFilterCriteria = source === "criteria" ? workingCriteria : defaultCriteria;
  const updateWorkingCriteria = (patch: Partial<FilterCriteria>) => {
    setWorkingCriteria((current) => ({ ...current, ...patch }));
  };

  const parameterSignature = JSON.stringify({
    market,
    source,
    start: normalizedDateRange.startDate,
    end: normalizedDateRange.endDate,
    topN,
    rebalance,
    benchmark,
    strategyMode: market === "hk" ? "candidate_snapshot" : strategyMode,
    costBps,
    criteria: effectiveFilterCriteria,
    adaptiveScreenSpec: market === "hk" ? undefined : adaptiveScreenSpec,
    symbols: source === "watchlist" ? watchlistSignature : "",
  });

  const run = async () => {
    if (requestInFlightRef.current) return;
    if (source === "watchlist" && watchlist.length === 0) {
      setError("自选股为空，请先从筛选结果中收藏股票。");
      return;
    }

    requestInFlightRef.current = true;
    const requestVersion = ++requestVersionRef.current;
    setLoading(true);
    setError(null);
    try {
      const requestDateRange = normalizeBacktestDateRange(start, end, today);
      if (start !== requestDateRange.startDate) setStart(requestDateRange.startDate);
      if (end !== requestDateRange.endDate) setEnd(requestDateRange.endDate);
      const payload = buildBacktestRequest({
        market,
        source,
        criteria: effectiveFilterCriteria,
        watchlist,
        startDate: requestDateRange.startDate,
        endDate: requestDateRange.endDate,
        topN,
        rebalanceFrequency: rebalance,
        transactionCostBps: costBps,
        benchmark,
        strategyMode: market === "hk" ? "candidate_snapshot" : strategyMode,
        adaptiveScreenSpec: market === "hk" ? undefined : adaptiveScreenSpec,
      });
      const data = await postJson<unknown>("/api/backtest", {
        ...payload,
        market,
        data_policy: "refresh",
      }, { timeoutMs: 90_000 });
      const nextResult = requireBacktestResult(data);
      if (requestVersion === requestVersionRef.current) {
        const requestedWatchlistCount = Array.isArray(payload.stock_codes) ? payload.stock_codes.length : 0;
        const submittedCriteria = payload.criteria as AdaptiveScreenRequest["criteria"];
        setResult(nextResult);
        setResultSignature(parameterSignature);
        setCompletedConditions({
          scope: source === "watchlist"
            ? `自选股 · ${Math.min(Number(payload.top_n), requestedWatchlistCount)} / ${requestedWatchlistCount} 只`
            : `当前条件 · ${backtestScopeLabel(submittedCriteria.industry, submittedCriteria.market_scope, market)}`,
          dates: `${requestDateRange.startDate} — ${requestDateRange.endDate}`,
          mode: backtestStrategyLabel(payload.algorithm_version ?? activeStrategyMode),
          cost: `${payload.transaction_cost_bps} 基点`,
        });
        setParametersExpanded(false);
      }
    } catch (err) {
      if (requestVersion === requestVersionRef.current) {
        setError(formatLocalDataError(err));
      }
    } finally {
      requestInFlightRef.current = false;
      setLoading(false);
      if (market === "hk") onMarketDataChanged?.();
    }
  };

  const effectiveCriteria = source === "criteria" ? adaptiveScreenSpec?.criteria : undefined;
  const criteriaScopeText = effectiveCriteria
    ? backtestScopeLabel(effectiveCriteria.industry, effectiveCriteria.market_scope, market)
    : backtestScopeLabel(effectiveFilterCriteria.industry, effectiveFilterCriteria.marketScope, market);
  const sourceText = source === "watchlist"
    ? `${Math.min(topN, watchlist.length)} / ${watchlist.length} 只`
    : criteriaScopeText;
  const selectedIndustry = effectiveFilterCriteria.industry.trim();
  const availableIndustries = market === "hk" ? ["", ...(marketStatus?.industry_options ?? [])] : ALL_INDUSTRY_OPTIONS;
  const industryOptions = selectedIndustry && !availableIndustries.includes(selectedIndustry)
    ? [selectedIndustry, ...availableIndustries]
    : availableIndustries;
  const canEditCriteria = source === "criteria" && !adaptiveScreenSpec;
  const parametersChanged = Boolean(result) && resultSignature !== parameterSignature;
  const runLabel = parametersChanged ? "重新回测" : "运行回测";
  const activeStrategyMode = market === "hk" ? "candidate_snapshot" : strategyMode;
  const strategyDescription = activeStrategyMode === "walk_forward"
    ? "使用历史快照做滚动验证。"
    : activeStrategyMode === "adaptive_swing_v1"
      ? "按每个区间重新筛选候选股。"
      : "评估当前候选名单的组合表现。";
  const researchBoundary = <>{market === "hk" && "港股历史覆盖有限。"}仅供研究，不构成投资建议。</>;
  const hkHistoryLimits = market === "hk" && (
    <details className="compact-context">
      <summary><span>港股历史限制</span></summary>
      <p>缺少所选区间的日线时按需补齐。证券范围和免费数据可能缺少退市证券、复权公司行动及点时财报，结果不代表严格历史模拟。</p>
    </details>
  );

  return (
    <div className="panel-container backtest-desk">
      <section className="backtest-parameter-panel" aria-label="回测参数">
        <header className="backtest-context">
          {result ? (
            <h3 className="backtest-result-heading" id={resultHeadingId} ref={resultHeadingRef} tabIndex={-1}>回测结果</h3>
          ) : <h3>回测参数</h3>}
          {!parametersCollapsed && (
            <div className="backtest-context-controls">
              <div className="backtest-source-switch" role="group" aria-label="回测股票来源">
                {(["criteria", "watchlist"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    className={`source-toggle ${source === option ? "active" : ""}`}
                    aria-pressed={source === option}
                    disabled={loading}
                    onClick={() => selectSource(option)}
                  >
                    {option === "criteria" ? "当前条件" : "自选股"}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="backtest-actions">
            {result && <button
              type="button"
              className="backtest-parameter-toggle"
              aria-expanded={!parametersCollapsed}
              aria-controls={parameterGroupsId}
              disabled={loading}
              onClick={() => setParametersExpanded((current) => !current)}
            >{parametersCollapsed ? "调整参数" : "收起参数"}</button>}
            <LocalFirstRunControl
              action="回测"
              loading={loading}
              onRun={() => void run()}
              loadingLabel="回测计算中..."
              cacheRunLabel={runLabel}
              buttonClassName="backtest-run-button"
              ariaLabel={loading ? "运行回测" : runLabel}
            />
          </div>
        </header>
        {parametersChanged && <p className="backtest-stale-notice" role="status">参数已修改，结果待更新</p>}
        <div className="backtest-parameter-groups" id={parameterGroupsId} hidden={parametersCollapsed}>
          <section className="criteria-field-group backtest-field-group">
            <header>
              <strong>股票范围</strong>
              <span className="backtest-context-head">{sourceText}</span>
            </header>
            {canEditCriteria ? (
              <div className="backtest-field-grid backtest-scope-fields">
                <div className="form-row">
                  <label htmlFor="btIndustry">行业（本页）</label>
                  <select id="btIndustry" value={selectedIndustry} disabled={loading}
                    onChange={(event) => updateWorkingCriteria({ industry: event.target.value })}>
                    {industryOptions.map((industry) => (
                      <option key={industry || "all-industries"} value={industry}>
                        {isLegacyBroadIndustry(industry) ? `${industry}（大类）` : industry || "全部行业"}
                      </option>
                    ))}
                  </select>
                  <small className="backtest-industry-hint">{market === "hk" ? "按港股行业分类筛选" : industryFilterHint(selectedIndustry)}</small>
                </div>
                <div className="form-row">
                  <label htmlFor="btMarketScope">股票池范围（本页）</label>
                  <select id="btMarketScope" value={market === "hk" ? "" : normalizeMarketScope(effectiveFilterCriteria.marketScope)} disabled={loading || market === "hk"}
                    onChange={(event) => updateWorkingCriteria({ marketScope: event.target.value })}>
                    {(market === "hk" ? [{ value: "", label: "全部港币股票" }] : MARKET_SCOPE_OPTIONS).map((option) => (
                      <option key={option.value || "all-scopes"} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>
              </div>
            ) : source === "criteria" ? (
              <p className="backtest-field-summary">股票范围由自适应波段方案确定</p>
            ) : null}
          </section>

          <section className="criteria-field-group backtest-field-group">
            <header><strong>回测区间</strong></header>
            <div className="backtest-field-grid backtest-date-fields">
              <div className="form-row">
                <label htmlFor="btStart">开始日期</label>
                <input id="btStart" type="date" max={today} value={start} disabled={loading} onChange={(e) => setStart(e.target.value)} />
              </div>
              <div className="form-row">
                <label htmlFor="btEnd">结束日期</label>
                <input id="btEnd" type="date" max={today} value={end} disabled={loading} onChange={(e) => setEnd(e.target.value)} />
              </div>
            </div>
          </section>

          <section className="criteria-field-group backtest-field-group">
            <header>
              <strong>组合设置</strong>
              <span className="backtest-field-note" role="status">{strategyDescription}</span>
            </header>
            <div className="backtest-field-grid backtest-portfolio-fields">
              <div className="form-row">
                <label htmlFor="btTopN">持有只数</label>
                <input id="btTopN" type="number" min="1" max="100" value={topN} disabled={loading} onChange={(e) => setTopN(Number(e.target.value) || 10)} />
              </div>
              <div className="form-row">
                <label htmlFor="btRebalance">调仓频率</label>
                <select id="btRebalance" value={rebalance} disabled={loading} onChange={(e) => setRebalance(e.target.value)}>
                  <option value="none">买入持有</option>
                  <option value="monthly">月度调仓</option>
                  <option value="quarterly">季度调仓</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="btBenchmark">基准</label>
                <select id="btBenchmark" value={benchmark} disabled={loading} onChange={(e) => setBenchmark(e.target.value)}>
                  <option value="candidate_equal_weight">候选池等权</option>
                  <option value="none">无</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="btStrategyMode">回测方式</label>
                <select id="btStrategyMode" value={activeStrategyMode} disabled={loading || market === "hk"} onChange={(e) => {
                  setStrategyMode(e.target.value);
                  if (e.target.value !== "adaptive_swing_v1") setAdaptiveScreenSpec(undefined);
                }}>
                  <option value="candidate_snapshot">候选快照</option>
                  <option value="walk_forward">滚动验证</option>
                  <option value="adaptive_swing_v1">自适应波段</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="btCostBps">单次成本（基点）</label>
                <input id="btCostBps" type="number" min="0" max="500" value={costBps} disabled={loading} onChange={(e) => setCostBps(Number(e.target.value) || 0)} />
              </div>
            </div>
          </section>
          {!completedConditions && <>
            <p className="backtest-parameter-boundary workspace-boundary">{researchBoundary}</p>
            {hkHistoryLimits}
          </>}
        </div>
        {completedConditions && <div className="backtest-completed-summary">
          {(!parametersCollapsed || parametersChanged) && <strong>已完成回测条件</strong>}
          <dl className="backtest-completed-conditions" aria-label="已完成回测条件">
            <div><dt>股票范围</dt><dd>{completedConditions.scope}</dd></div>
            <div><dt>回测区间</dt><dd>{completedConditions.dates}</dd></div>
            <div><dt>回测方式</dt><dd>{completedConditions.mode}</dd></div>
            <div><dt>单次成本</dt><dd>{completedConditions.cost}</dd></div>
          </dl>
          <p className="workspace-boundary">{researchBoundary}</p>
          {hkHistoryLimits}
        </div>}
      </section>
      <div className="panel-result">
        {error && <PanelFeedback
          kind="error"
          title="回测失败"
          compact={Boolean(result)}
          description={strategyMode === "walk_forward"
            ? `${error} 请补齐历史因子快照，或切换到“候选快照”查看非严格历史组合表现。`
            : error}
        />}
        {loading && !error && <PanelFeedback kind="loading" compact={Boolean(result)} description={market === "hk" ? "正在准备港股日线并计算组合表现..." : "正在计算组合表现..."} />}
        {result && <section aria-labelledby={resultHeadingId} aria-busy={loading}>
          <BacktestResultView result={result} watchlist={watchlist} />
        </section>}
        {!result && !loading && !error && <PanelFeedback kind="empty" description="选择股票来源并设置参数后运行回测。" />}
      </div>
    </div>
  );
}

type SymbolNameLookup = Record<string, string>;

function symbolKey(symbol: string): string {
  return normalizeStockCode(symbol) || symbol.trim().toUpperCase();
}

function addSymbolName(target: SymbolNameLookup, symbol: string | undefined, name: string | null | undefined): void {
  const code = symbol?.trim();
  const displayName = name?.trim();
  if (!code || !displayName || displayName === code) return;
  target[symbolKey(code)] = displayName;
}

function symbolDisplayLabel(symbol: string, names: SymbolNameLookup): string {
  const name = names[symbolKey(symbol)]?.trim();
  return name && name !== symbol ? `${name}（${symbol}）` : symbol;
}

function useBacktestSymbolNames(result: BacktestResult, watchlist: WatchlistItem[]): SymbolNameLookup {
  const requestedSymbols = useMemo(() => {
    const symbols = new Set<string>();
    for (const symbol of result.symbols ?? []) if (symbol?.trim()) symbols.add(symbol.trim());
    for (const snapshot of result.volatility_snapshots ?? []) if (snapshot.symbol?.trim()) symbols.add(snapshot.symbol.trim());
    return [...symbols];
  }, [result.symbols, result.volatility_snapshots]);
  const providedNames = useMemo(() => {
    const names: SymbolNameLookup = {};
    for (const item of watchlist) addSymbolName(names, item.code, item.name);
    for (const snapshot of result.volatility_snapshots ?? []) addSymbolName(names, snapshot.symbol, snapshot.name);
    return names;
  }, [result.volatility_snapshots, watchlist]);
  const [fetchedNames, setFetchedNames] = useState<SymbolNameLookup>({});
  const symbolNames = useMemo(() => ({ ...fetchedNames, ...providedNames }), [fetchedNames, providedNames]);
  const requestedSignature = requestedSymbols.map(symbolKey).join("|");
  const knownSignature = Object.entries(symbolNames).map(([key, name]) => `${key}:${name}`).sort().join("|");

  useEffect(() => {
    const missingSymbols = requestedSymbols.filter((symbol) => !symbolNames[symbolKey(symbol)]);
    if (!missingSymbols.length) return;
    let disposed = false;
    void Promise.all(missingSymbols.map(async (symbol) => {
      try {
        const stock = await getJson<Partial<StockItem>>(`/api/stocks/${encodeURIComponent(symbol)}`, { timeoutMs: 5000 });
        const name = typeof stock.name === "string" ? stock.name.trim() : "";
        return name && name !== symbol ? [symbolKey(symbol), name] as const : null;
      } catch {
        return null;
      }
    })).then((entries) => {
      if (disposed) return;
      const nextEntries = entries.filter((entry): entry is readonly [string, string] => Boolean(entry));
      if (!nextEntries.length) return;
      setFetchedNames((current) => {
        const next = { ...current };
        for (const [key, name] of nextEntries) next[key] = name;
        return next;
      });
    });
    return () => {
      disposed = true;
    };
  }, [knownSignature, requestedSignature, requestedSymbols, symbolNames]);

  return symbolNames;
}

export function BacktestResultView({ result, watchlist = [] }: { result: BacktestResult; watchlist?: WatchlistItem[] }) {
  const [resultTab, setResultTab] = useState("overview");
  const tabPrefix = useId();
  const metrics = result.metrics || {};
  const equityPointCount = result.equity_curve?.length ?? 0;
  const symbolNames = useBacktestSymbolNames(result, watchlist);
  const dataPreview = localDataPreview(result);
  const dataSummary = localDataSummary(result);
  const pitReport = result.pit_evaluation_report ? parseResearchReport(result.pit_evaluation_report) : null;
  return (
    <div className="backtest-result">
      {pitReport && <p className="backtest-stale-notice">{pitReport.realData ? "真实 PIT 数据声明" : "合成样例 · 不提供真实收益证据"}</p>}
      {result.adaptive_release_gate && (
        result.adaptive_release_gate.passed
          ? <p className="backtest-gate-summary" role="status">自适应波段发布门槛已全部通过。</p>
          : <p className="backtest-stale-notice" role="status">验证门槛尚未全部通过，请查看验证明细。</p>
      )}
      {(dataPreview || result.parameter_set_id || result.scoring_revision || pitReport) && (
        <details className="compact-context">
          <summary><span>{dataPreview || "数据与口径"}</span>{dataPreview && <small>数据与口径</small>}</summary>
          {dataSummary && <p>{dataSummary}</p>}
          <dl>
            {result.parameter_set_id && <div><dt>参数版本</dt><dd>{result.parameter_set_id}</dd></div>}
            {(result.scoring_revision || result.parameter_set_id) && <div><dt>评分修订</dt><dd>{result.scoring_revision || "未记录"}</dd></div>}
            {pitReport && <>
              <div><dt>数据集</dt><dd>{pitReport.datasetId || "未记录"}</dd></div>
              <div><dt>报告</dt><dd>{pitReport.runId || "未记录"}</dd></div>
            </>}
          </dl>
        </details>
      )}
      <div className="backtest-result-tabs" role="tablist" aria-label="回测结果视图">
        {[["overview", "结果概览"], ["volatility", "波动率分析"], ["validation", "验证明细"]].map(([key, label]) => (
          <button
            type="button"
            role="tab"
            key={key}
            id={`${tabPrefix}-${key}-tab`}
            aria-selected={resultTab === key}
            aria-controls={`${tabPrefix}-${key}`}
            onClick={() => setResultTab(key)}
          >{label}</button>
        ))}
      </div>
      <div className="backtest-overview" role="tabpanel" id={`${tabPrefix}-overview`} aria-labelledby={`${tabPrefix}-overview-tab`} hidden={resultTab !== "overview"}>
        {equityPointCount >= 2 ? (
          <EquityCurveChart
            portfolio={result.equity_curve}
            benchmark={result.benchmark_curve ?? []}
            symbolCount={metrics.num_stocks ?? result.symbols?.length ?? 0}
          />
        ) : null}
        {equityPointCount === 1 ? (
          <p className="backtest-chart-empty">有效交易日不足，暂不绘制净值曲线。</p>
        ) : null}
        <div className="metric-strip">
          <div className="metric metric-hero"><span>总收益</span><strong className={(metrics.total_return ?? 0) > 0 ? "positive" : (metrics.total_return ?? 0) < 0 ? "negative" : undefined}>{formatSignedPercent((metrics.total_return ?? 0) * 100)}</strong></div>
          <div className="metric"><span>年化收益</span><strong className={(metrics.annualized_return ?? 0) > 0 ? "positive" : (metrics.annualized_return ?? 0) < 0 ? "negative" : undefined}>{metrics.annualized_return != null ? formatSignedPercent(metrics.annualized_return * 100) : "--"}</strong></div>
          <div className="metric"><span>最大回撤</span><strong className={(metrics.max_drawdown ?? 0) < 0 ? "negative" : undefined}>{metrics.max_drawdown != null ? formatSignedPercent(metrics.max_drawdown * 100) : "--"}</strong></div>
          <div className="metric"><span>超额收益</span><strong className={(metrics.excess_return ?? 0) > 0 ? "positive" : (metrics.excess_return ?? 0) < 0 ? "negative" : undefined}>{metrics.excess_return != null ? formatSignedPercent(metrics.excess_return * 100) : "--"}</strong></div>
          <div className="metric"><span title="前 N 只入选股票中满足回测有效标准的比例">选股命中率 Precision@N</span><strong>{metrics.precision_at_n != null ? formatPercent(metrics.precision_at_n * 100) : "--"}</strong></div>
        </div>
        <section className="backtest-comparison">
          <div><span>股票数</span><strong>{metrics.num_stocks ?? result.symbols?.length ?? 0}</strong></div>
          <div><span>基准</span><strong>{result.benchmark_symbols?.length || "未启用"}</strong></div>
          <div><span>交易成本</span><strong>{formatMoney(metrics.total_transaction_cost)}</strong></div>
          <div><span>{metrics.annualized_turnover === undefined ? "换手" : "年化换手"}</span><strong>{formatNumber(metrics.annualized_turnover ?? metrics.total_turnover)}</strong></div>
          <div><span>调仓次数</span><strong>{metrics.rebalance_count ?? 0}</strong></div>
          <div><span>样本外折数</span><strong>{metrics.oos_fold_count ?? 0}</strong></div>
          <div><span>方式</span><strong>{backtestStrategyLabel(metrics.strategy_mode)}</strong></div>
        </section>
        {result.symbols?.length ? (
          <section className="backtest-holdings">
            <header><span>{result.strategy_mode === "walk_forward" ? "滚动入选标的" : "标的"}</span><strong>{result.symbols.length}</strong></header>
            <ul className="symbol-strip">
              {result.symbols.map((symbol) => (
                <li className="symbol-chip" key={symbol}>{symbolDisplayLabel(symbol, symbolNames)}</li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
      <div role="tabpanel" id={`${tabPrefix}-volatility`} aria-labelledby={`${tabPrefix}-volatility-tab`} hidden={resultTab !== "volatility"}>
        <VolatilityDiagnostics
          snapshots={result.volatility_snapshots ?? []}
          emptyMessage={result.volatility_message}
          symbolNames={symbolNames}
        />
      </div>
      <div role="tabpanel" id={`${tabPrefix}-validation`} aria-labelledby={`${tabPrefix}-validation-tab`} hidden={resultTab !== "validation"}>
        {!result.adaptive_release_gate && !result.walk_forward_folds?.length && (
          <p className="backtest-chart-empty">本次回测没有发布门槛或逐折验证数据。</p>
        )}
        {result.adaptive_release_gate && (
          <section className="backtest-holdings">
            <header>
              <span>自适应波段发布门槛</span>
              <strong>{result.adaptive_release_gate.passed ? "全部通过" : "暂不切换默认"}</strong>
            </header>
            {result.legacy_balanced_backtest && (
              <p>
                同样本旧 balanced 年化 {
                  result.legacy_balanced_backtest.metrics.annualized_return != null
                    ? formatSignedPercent(result.legacy_balanced_backtest.metrics.annualized_return * 100)
                    : "--"
                } · 新版年化 {
                  metrics.annualized_return != null
                    ? formatSignedPercent(metrics.annualized_return * 100)
                    : "--"
                }
              </p>
            )}
            <div className="backtest-fold-list">
              {result.adaptive_release_gate.checks.map((check) => (
                <div className="backtest-fold-row" key={check.key}>
                  <span><b>{releaseGateLabel(check.key)}</b><small>{check.requirement}</small></span>
                  <strong className={`backtest-gate-status ${check.passed ? "passed" : "failed"}`}>
                    {check.passed ? "通过" : check.actual == null ? "待采集" : "未通过"}
                  </strong>
                </div>
              ))}
            </div>
          </section>
        )}

        {result.walk_forward_folds?.length ? (
          <section className="backtest-holdings">
            <header><span>样本外逐折结果</span><strong>{metrics.oos_fold_count ?? 0}</strong></header>
            <div className="backtest-fold-list">
              {result.walk_forward_folds.map((fold) => (
                <div className="backtest-fold-row" key={`${fold.selection_date}-${fold.evaluation_end_date || "pending"}`}>
                  <span>
                    <b>
                      {fold.signal_date ? `${fold.signal_date} 信号 → ` : ""}
                      {fold.selection_date} 成交 → {fold.evaluation_end_date || "待评估"}
                    </b>
                    <small>入选 {fold.selected_symbols.length} · 精度分母 {fold.evaluated_selection_count}/{fold.eligible_symbol_count}</small>
                  </span>
                  <span>
                    <b>{fold.precision_at_n != null ? `Precision ${formatPercent(fold.precision_at_n * 100)}` : "Precision --"}</b>
                    <small>超额 {fold.average_excess_return != null ? formatSignedPercent(fold.average_excess_return * 100) : "--"}</small>
                  </span>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <RawJson result={result} />
      </div>
      {result.notes?.length ? <div className="notes">{result.notes.map((note) => <p key={note}>{note}</p>)}</div> : null}

    </div>
  );
}

function releaseGateLabel(key: string): string {
  return {
    annualized_return_delta: "年化收益差",
    max_drawdown_delta: "最大回撤差",
    precision_at_10_delta: "Precision@10 差",
    max_primary_industry_count: "主榜单行业数量",
    average_adjacent_jaccard: "相邻主榜 Jaccard",
    five_run_unique_coverage: "连续五次覆盖",
    first_run_millis: "首次运行耗时",
    cached_run_millis: "缓存运行耗时",
  }[key] || key;
}

function formatVolatilityPercent(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${formatNumber(value)}%`
    : "无定义（零波动）";
}

function formatVolatilitySymbolLabel(snapshot: VolatilitySnapshot, names: SymbolNameLookup): string {
  const name = snapshot.name?.trim() || names[symbolKey(snapshot.symbol)]?.trim();
  return name && name !== snapshot.symbol ? `${name}（${snapshot.symbol}）` : snapshot.symbol;
}

const VolatilityDiagnostics = memo(function VolatilityDiagnostics({
  snapshots,
  emptyMessage,
  symbolNames,
}: {
  snapshots: VolatilitySnapshot[];
  emptyMessage?: string | null;
  symbolNames: SymbolNameLookup;
}) {
  const [selectedSymbol, setSelectedSymbol] = useState(() => snapshots[0]?.symbol ?? "");
  const snapshot = snapshots.find((item) => item.symbol === selectedSymbol) ?? snapshots[0];
  if (!snapshot) {
    return (
      <section className="backtest-volatility" aria-label="波动率快照">
        <header>
          <div>
            <span>波动率快照</span>
            <small>无可用区间末标的</small>
          </div>
        </header>
        <p className="volatility-empty">{emptyMessage || "波动率快照不可用。"}</p>
      </section>
    );
  }

  const unavailable = new Map((snapshot.unavailable ?? []).map((item) => [item.indicator, item.reason]));
  const reasonFor = (indicator: string) => unavailable.get(indicator) ?? "指标不可用";
  const atr = snapshot.atr;
  const bollinger = snapshot.bollinger_bands;
  const donchian = snapshot.donchian_channel;
  const keltner = snapshot.keltner_channel;
  const chaikin = snapshot.chaikin_volatility;
  const rvi = snapshot.rvi;
  const items = [
    {
      key: "atr",
      label: `ATR${atr?.period ?? 14}`,
      value: atr ? formatNumber(atr.value) : "--",
      detail: atr ? `占收盘 ${formatVolatilityPercent(atr.percent_of_close)}` : reasonFor("atr"),
      tone: undefined,
    },
    {
      key: "bollinger_bands",
      label: `布林带 ${bollinger?.period ?? 20}/${bollinger?.multiplier ?? 2}`,
      value: bollinger ? `中轨 ${formatNumber(bollinger.middle)}` : "--",
      detail: bollinger
        ? `%B ${formatVolatilityPercent(bollinger.percent_b)} · 带宽 ${formatVolatilityPercent(bollinger.bandwidth_percent)}`
        : reasonFor("bollinger_bands"),
      tone: undefined,
    },
    {
      key: "donchian_channel",
      label: `唐奇安通道 ${donchian?.period ?? 20}`,
      value: donchian ? `${formatNumber(donchian.lower)}–${formatNumber(donchian.upper)}` : "--",
      detail: donchian
        ? `位置 ${formatVolatilityPercent(donchian.position_percent)} · 宽度 ${formatVolatilityPercent(donchian.width_percent)}`
        : reasonFor("donchian_channel"),
      tone: undefined,
    },
    {
      key: "keltner_channel",
      label: `凯尔特纳通道 ${keltner?.ema_period ?? 20}/${keltner?.atr_period ?? 10}/${keltner?.multiplier ?? 2}`,
      value: keltner ? `${formatNumber(keltner.lower)}–${formatNumber(keltner.upper)}` : "--",
      detail: keltner
        ? `位置 ${formatVolatilityPercent(keltner.position_percent)} · 宽度 ${formatVolatilityPercent(keltner.width_percent)}`
        : reasonFor("keltner_channel"),
      tone: undefined,
    },
    {
      key: "chaikin_volatility",
      label: `Chaikin 波动率 ${chaikin?.ema_period ?? 10}/${chaikin?.roc_period ?? 10}`,
      value: chaikin ? formatVolatilityPercent(chaikin.value) : "--",
      detail: chaikin
        ? `${chaikin.ema_period} 日高低价差 EMA 相对 ${chaikin.roc_period} 日前`
        : reasonFor("chaikin_volatility"),
      tone: chaikin?.value == null || chaikin.value === 0
        ? undefined
        : chaikin.value > 0 ? "positive" : "negative",
    },
    {
      key: "rvi",
      label: `相对波动率指数 RVI${rvi?.period ?? 14}`,
      value: rvi ? formatNumber(rvi.value) : "--",
      detail: rvi ? "范围 0–100，50 为方向均衡线" : reasonFor("rvi"),
      tone: undefined,
    },
  ];
  const interpretation = buildVolatilityInterpretation(snapshot);
  const symbolLabel = formatVolatilitySymbolLabel(snapshot, symbolNames);

  return (
    <section className="backtest-volatility" aria-label="波动率快照">
      <header>
        <div>
          <span>波动率快照</span>
          <small>{symbolLabel} · {snapshot.date} · 收盘 {formatNumber(snapshot.close)}</small>
        </div>
        <label className="volatility-symbol-control">
          <span>波动率标的</span>
          <select
            aria-label="波动率标的"
            value={snapshot.symbol}
            onChange={(event) => setSelectedSymbol(event.target.value)}
          >
            {snapshots.map((item) => <option key={item.symbol} value={item.symbol}>{formatVolatilitySymbolLabel(item, symbolNames)}</option>)}
          </select>
        </label>
      </header>
      <div className="volatility-grid">
        {items.map((item) => (
          <div key={item.key}>
            <span>{item.label}</span>
            <strong className={`volatility-value${item.tone ? ` ${item.tone}` : ""}`}>{item.value}</strong>
            <small>{item.detail}</small>
          </div>
        ))}
      </div>
      <section className="volatility-interpretation" aria-label={`${symbolLabel} 波动率结论`}>
        <header>
          <strong>一句话看懂</strong>
          <span>已检查 {interpretation.returnedCount}/6 项数据</span>
        </header>
        <p className="volatility-interpretation-summary">{interpretation.summary}</p>
        <div className="volatility-interpretation-grid">
          <div>
            <h4>为什么这么说</h4>
            <ul>{interpretation.evidence.map((item) => <li key={item}>{item}</li>)}</ul>
          </div>
          <div>
            <h4>可以怎么调整</h4>
            <ul>{interpretation.adjustments.map((item) => <li key={item}>{item}</li>)}</ul>
          </div>
        </div>
        <details className="volatility-interpretation-method">
          <summary>这些判断怎么算的</summary>
          <ul>{VOLATILITY_INTERPRETATION_METHOD.map((item) => <li key={item}>{item}</li>)}</ul>
        </details>
        <small className="volatility-interpretation-note">这里只说明回测结束时的状态，不会改动历史选股和调仓结果，也不是买卖建议。</small>
      </section>
    </section>
  );
});

interface NormalizedEquityPoint {
  date: string;
  value: number;
}

function normalizeEquityCurve(curve: EquityPoint[]): NormalizedEquityPoint[] {
  const valid = curve
    .map((point) => ({ date: point.date, equity: Number(point.equity) }))
    .filter((point) => point.date && Number.isFinite(point.equity));
  const base = valid[0]?.equity;
  if (!Number.isFinite(base) || base === 0) return [];
  return valid.map((point) => ({ date: point.date, value: (point.equity / base) * 100 }));
}

function curveReturn(curve: NormalizedEquityPoint[]): number | null {
  const last = curve[curve.length - 1]?.value;
  return Number.isFinite(last) ? last - 100 : null;
}

function EquityCurveChart({
  portfolio,
  benchmark,
  symbolCount,
}: {
  portfolio: EquityPoint[];
  benchmark: EquityPoint[];
  symbolCount: number;
}) {
  const chart = useMemo(() => {
    const portfolioSeries = normalizeEquityCurve(portfolio);
    const benchmarkSeries = normalizeEquityCurve(benchmark);
    const dates = Array.from(new Set([
      ...portfolioSeries.map((point) => point.date),
      ...benchmarkSeries.map((point) => point.date),
    ])).sort();
    const dateIndexes = new Map(dates.map((date, index) => [date, index]));
    const values = [
      100,
      ...portfolioSeries.map((point) => point.value),
      ...benchmarkSeries.map((point) => point.value),
    ];
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const visibleRange = Math.max(rawMax - rawMin, 4);
    const min = Math.max(0, rawMin - visibleRange * 0.12);
    const max = rawMax + visibleRange * 0.12;
    // The SVG traces and HTML cursor share percentage coordinates. Labels keep their native size.
    const xForDate = (date: string) => ((dateIndexes.get(date) ?? 0) / Math.max(dates.length - 1, 1)) * 100;
    const yForValue = (value: number) => ((max - value) / (max - min)) * 100;
    const pointsFor = (series: NormalizedEquityPoint[]) => series
      .map((point) => `${xForDate(point.date).toFixed(4)},${yForValue(point.value).toFixed(4)}`)
      .join(" ");
    const ticks = Array.from({ length: 5 }, (_, index) => max - ((max - min) * index) / 4);

    return {
      portfolioSeries,
      benchmarkSeries,
      dates,
      portfolioByDate: new Map(portfolioSeries.map((point) => [point.date, point.value])),
      benchmarkByDate: new Map(benchmarkSeries.map((point) => [point.date, point.value])),
      portfolioPoints: pointsFor(portfolioSeries),
      benchmarkPoints: pointsFor(benchmarkSeries),
      ticks,
      xForDate,
      yForValue,
    };
  }, [benchmark, portfolio]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const tooltipId = useId();

  if (chart.portfolioSeries.length < 2 || chart.dates.length < 2) return null;

  const updateActivePoint = (clientX: number, bounds: DOMRect) => {
    const ratio = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(bounds.width, 1)));
    setActiveIndex(Math.round(ratio * (chart.dates.length - 1)));
  };
  const activeDate = activeIndex == null ? null : chart.dates[activeIndex];
  const activePortfolio = activeDate ? chart.portfolioByDate.get(activeDate) : undefined;
  const activeBenchmark = activeDate ? chart.benchmarkByDate.get(activeDate) : undefined;
  const activeX = activeDate ? chart.xForDate(activeDate) : 0;
  const tickDecimals = chart.ticks[0] - chart.ticks[4] < 20 ? 1 : 0;

  return (
    <section className="backtest-primary-chart equity-chart" aria-label="组合净值曲线">
      <header className="equity-chart-header">
        <div>
          <strong>组合净值曲线</strong>
          <small>{symbolCount > 0 ? `${symbolCount} 只股票组合` : "回测组合"} · 起点归一为 100</small>
        </div>
        <div className="equity-chart-legend" aria-label="净值曲线图例">
          <span><i className="is-portfolio" />组合净值 <b>{formatSignedPercent(curveReturn(chart.portfolioSeries))}</b></span>
          {chart.benchmarkSeries.length ? (
            <span><i className="is-benchmark" />候选池基准 <b>{formatSignedPercent(curveReturn(chart.benchmarkSeries))}</b></span>
          ) : null}
        </div>
      </header>
      <div className="equity-chart-body">
        <div className="equity-chart-scale" aria-hidden="true">
          {chart.ticks.map((tick) => <span key={tick}>{tick.toFixed(tickDecimals)}</span>)}
        </div>
        <div
          className="equity-chart-plot"
          tabIndex={0}
          role="group"
          aria-label="使用左右方向键查看净值数据点"
          aria-describedby={activeDate ? tooltipId : undefined}
          onBlur={() => setActiveIndex(null)}
          onFocus={() => setActiveIndex((current) => current ?? chart.dates.length - 1)}
          onKeyDown={(event) => {
            const last = chart.dates.length - 1;
            if (event.key === "Escape") setActiveIndex(null);
            else if (event.key === "Home") setActiveIndex(0);
            else if (event.key === "End") setActiveIndex(last);
            else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              const step = event.key === "ArrowLeft" ? -1 : 1;
              setActiveIndex((current) => Math.max(0, Math.min(last, (current ?? last) + step)));
            } else return;
            event.preventDefault();
          }}
          onPointerDown={(event) => updateActivePoint(event.clientX, event.currentTarget.getBoundingClientRect())}
          onPointerMove={(event) => updateActivePoint(event.clientX, event.currentTarget.getBoundingClientRect())}
          onPointerLeave={(event) => { if (event.pointerType !== "touch") setActiveIndex(null); }}
          onPointerCancel={() => setActiveIndex(null)}
        >
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label={chart.benchmarkSeries.length ? "组合与基准净值曲线" : "组合净值曲线"}
          >
            <title>组合净值曲线，起点归一为 100</title>
            <g className="equity-chart-grid" aria-hidden="true">
              {chart.ticks.map((tick) => (
                <line key={tick} x1="0" x2="100" y1={chart.yForValue(tick)} y2={chart.yForValue(tick)} />
              ))}
            </g>
            <line className="equity-chart-baseline" x1="0" x2="100" y1={chart.yForValue(100)} y2={chart.yForValue(100)} />
            {chart.benchmarkPoints && <polyline className="equity-chart-line is-benchmark" points={chart.benchmarkPoints} />}
            <polyline className="equity-chart-line is-portfolio" points={chart.portfolioPoints} />
          </svg>
          {activeDate && <>
            <div className="equity-chart-cursor" style={{ left: `${activeX}%` }} aria-hidden="true">
              {activePortfolio != null && <i className="is-portfolio" style={{ top: `${chart.yForValue(activePortfolio)}%` }} />}
              {activeBenchmark != null && <i className="is-benchmark" style={{ top: `${chart.yForValue(activeBenchmark)}%` }} />}
            </div>
            <div
              className="equity-chart-tooltip"
              role="tooltip"
              aria-live="polite"
              aria-atomic="true"
              id={tooltipId}
              style={activeX <= 50
                ? { left: `min(${activeX}% + var(--space-3), var(--tooltip-travel))` }
                : { right: `min(${100 - activeX}% + var(--space-3), var(--tooltip-travel))` }}
            >
              <strong>{activeDate}</strong>
              <span><i className="is-portfolio" />组合 <b>{activePortfolio != null ? formatNumber(activePortfolio) : "--"}</b></span>
              {chart.benchmarkSeries.length > 0 && (
                <span><i className="is-benchmark" />基准 <b>{activeBenchmark != null ? formatNumber(activeBenchmark) : "--"}</b></span>
              )}
            </div>
          </>}
        </div>
      </div>
      <div className="chart-labels">
        <span>{chart.dates[0]}</span>
        <span>净值指数</span>
        <span>{chart.dates[chart.dates.length - 1]}</span>
      </div>
    </section>
  );
}
