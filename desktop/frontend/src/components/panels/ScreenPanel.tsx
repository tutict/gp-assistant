import { formatLocalDataError, localDataPreview, localDataSummary, localDataUnavailable } from "../../lib/localData";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronUp, RotateCcw, SlidersHorizontal } from "lucide-react";
import { DEFAULT_FILTER_CRITERIA } from "../../lib/screenCriteria";
import type {
  AdaptiveScreenRequest,
  DataStatus,
  ScreenResult,
  SectorScreenResult,
  StockRowView,
  WatchlistItem,
} from "../../types";
import type { FilterCriteria } from "../FilterBar";
import { CriteriaFields } from "../CriteriaFields";
import { LocalFirstRunControl } from "../LocalFirstRunControl";
import { getTauriListen, postJson } from "../../lib/tauri";
import {
  buildAdaptiveScreenRequest,
  freezeAdaptiveScreenRequest,
  buildCustomScreenRequest,
  buildSectorScreenRequest,
  buildTrendScreenRequest,
  isAdaptiveProgressForRun,
  normalizeScreenGroups,
  normalizeScreenRows,
  normalizeSectorGroups,
} from "../../lib/contracts";
import { currentSystemDateInputValue, defaultTrendStartDateInputValue, expectedMarketQuoteDateCompact } from "../../lib/format";
import { StockList, displayStockScore } from "../StockList";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Sheet } from "../ui/Sheet";
import { RawJson } from "../RawJson";
import { CollapsibleNotes } from "../CollapsibleNotes";
import { PanelFeedback } from "../ui/PanelFeedback";
import { jsonByteLength, logPerfRecord, perfDiagnosticsAreEnabled, perfOutcomeForError } from "../../lib/perfDiagnostics";

interface ScreenPanelProps {
  active?: boolean;
  criteria: FilterCriteria;
  onCriteriaChange: (criteria: FilterCriteria) => void;
  watchlist: WatchlistItem[];
  onWatchlistChange: (items: WatchlistItem[]) => void;
  onObserveStock?: (code: string) => void;
  onNewsStock?: (code: string) => void;
  onRunBacktest?: (screenSpec?: AdaptiveScreenRequest, criteriaSnapshot?: FilterCriteria) => void;
  mobileRuntime?: boolean;
  marketStatus?: DataStatus | null;
  market?: "cn" | "hk";
  onMarketDataChanged?: () => void;
  preferredModeRequest?: { mode: ScreenMode; requestId: number } | null;
}

export type ScreenMode = "screen" | "sectorScreen" | "boardScreen" | "customScreen" | "trendScreen";

const TABS: { key: ScreenMode; label: string }[] = [
  { key: "screen", label: "智能选股" },
  { key: "sectorScreen", label: "概念分组" },
  { key: "boardScreen", label: "板块分组" },
  { key: "customScreen", label: "自定义选股" },
  { key: "trendScreen", label: "趋势选股" },
];

const MODE_NOTES: Partial<Record<ScreenMode, string>> = {
  screen: "全市场综合评分选股",
  sectorScreen: "概念分组筛选",
  boardScreen: "板块分组筛选",
  customScreen: "自定义条件筛选",
  trendScreen: "日线趋势筛选",
};

const FULL_UNIVERSE_CRITERIA = DEFAULT_FILTER_CRITERIA;

function criteriaDiffer(left: FilterCriteria, right: FilterCriteria) {
  return (Object.keys(DEFAULT_FILTER_CRITERIA) as (keyof FilterCriteria)[]).some(key => left[key] !== right[key]);
}

const SCREEN_RUN_REFRESH_OPTIONS = {
  mode: "full",
  batch_start: 0,
  batch_count: 32,
  max_candidates: 15000,
  prefetch_history_limit: 80,
  validate_after_write: true,
};

let screenRefreshDay = "";
let screenRefreshPromise: Promise<unknown> | null = null;

export function screenRefreshTradingDay(status?: DataStatus | null, now = new Date()): string {
  const fromStatus = String(status?.current_trade_date ?? "").replace(/\D/g, "").slice(0, 8);
  if (/^\d{8}$/.test(fromStatus)) return fromStatus;
  const expected = expectedMarketQuoteDateCompact(now);
  const date = new Date(`${expected.slice(0, 4)}-${expected.slice(4, 6)}-${expected.slice(6, 8)}T12:00:00`);
  if (date.getDay() === 6) date.setDate(date.getDate() - 1);
  else if (date.getDay() === 0) date.setDate(date.getDate() - 2);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("");
}

function refreshScreenMarketDataOncePerDay(status?: DataStatus | null): Promise<unknown> {
  const day = screenRefreshTradingDay(status);
  if (screenRefreshDay === day && screenRefreshPromise) return screenRefreshPromise;
  screenRefreshDay = day;
  screenRefreshPromise = postJson("/api/data-sources/refresh-universe", SCREEN_RUN_REFRESH_OPTIONS).catch((error) => {
    screenRefreshDay = "";
    screenRefreshPromise = null;
    throw error;
  });
  return screenRefreshPromise;
}

export function resetScreenRefreshForTests(): void {
  screenRefreshDay = "";
  screenRefreshPromise = null;
}

function shouldPrepareResearchDataForRetry(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("本地数据不足")
    || message.includes("LOCAL_DATA_MISSING")
    || message.includes("市场状态数据不足")
    || message.includes("历史数据不足");
}

type ScreenRunState = {
  result: unknown | null;
  error: string | null;
  loading: boolean;
  progress: { percent: number; message: string } | null;
  adaptiveRequest?: AdaptiveScreenRequest;
  criteriaSnapshot: FilterCriteria;
  trendDatesSnapshot?: { start: string; end: string };
};

type ScreenRunOverride = {
  mode?: ScreenMode;
  criteria?: FilterCriteria;
  trendStart?: string;
  trendEnd?: string;
};

function criteriaForMode(mode: ScreenMode, customCriteria: FilterCriteria): FilterCriteria {
  return mode === "customScreen" ? customCriteria : FULL_UNIVERSE_CRITERIA;
}

function summarizeCriteria(criteria: FilterCriteria): string {
  const sortLabel = ({ score: "综合评分", market_cap: "市值", pe: "市盈率", pb: "市净率", roe: "净资产收益率", change_pct: "涨跌幅" } as Record<string, string>)[criteria.sortBy] || criteria.sortBy;
  const profileLabel = ({ balanced: "综合平衡", quality: "稳健质量", trend: "趋势轮动", rotation: "趋势轮动" } as Record<string, string>)[criteria.scoreProfile] || criteria.scoreProfile;
  return [
    criteria.industry || "全部行业", criteria.marketScope || "全部范围",
    criteria.includeSt ? "包含 ST" : "排除 ST",
    criteria.maxPe && `PE≤${criteria.maxPe}`, criteria.maxPb && `PB≤${criteria.maxPb}`,
    criteria.minRoe && `ROE≥${criteria.minRoe}`, criteria.minMcap && `市值≥${criteria.minMcap}亿`,
    criteria.requireInstitutionBuyRatio && "机构买入占比高于卖出", `最多 ${criteria.resultLimit} 只`,
    `${sortLabel}${criteria.sortDir === "asc" ? "升序" : "降序"}`, profileLabel,
  ].filter(Boolean).join(" · ");
}

function emptyRunState(criteriaSnapshot: FilterCriteria): ScreenRunState {
  return {
    result: null,
    error: null,
    loading: false,
    progress: null,
    criteriaSnapshot,
  };
}

export function ScreenPanel({
  active = true,
  criteria,
  onCriteriaChange,
  watchlist,
  onWatchlistChange,
  onObserveStock,
  onNewsStock,
  onRunBacktest,
  mobileRuntime = false,
  marketStatus,
  onMarketDataChanged,
  market = "cn",
  preferredModeRequest,
}: ScreenPanelProps) {
  const mobileLayout = useMediaQuery("(max-width: 768px)");
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const [customCollapsed, setCustomCollapsed] = useState(false);
  const [draftCriteria, setDraftCriteria] = useState(criteria);
  const [draftDates, setDraftDates] = useState({ start: "", end: "" });
  const [mode, setMode] = useState<ScreenMode>("screen");
  const lastModeRequestIdRef = useRef(0);
  useEffect(() => {
    if (!preferredModeRequest || preferredModeRequest.requestId === lastModeRequestIdRef.current) return;
    lastModeRequestIdRef.current = preferredModeRequest.requestId;
    setMode(preferredModeRequest.mode);
    if (preferredModeRequest.mode === "customScreen") setCustomCollapsed(false);
    setCriteriaOpen(false);
  }, [preferredModeRequest]);
  const selectedTabRef = useRef<HTMLButtonElement>(null);
  const [runs, setRuns] = useState<Record<ScreenMode, ScreenRunState>>(() => ({
    screen: emptyRunState(FULL_UNIVERSE_CRITERIA),
    sectorScreen: emptyRunState(FULL_UNIVERSE_CRITERIA),
    boardScreen: emptyRunState(FULL_UNIVERSE_CRITERIA),
    customScreen: emptyRunState(criteria),
    trendScreen: emptyRunState(FULL_UNIVERSE_CRITERIA),
  }));
  const [trendStart, setTrendStart] = useState(defaultTrendStartDateInputValue());
  const [trendEnd, setTrendEnd] = useState(currentSystemDateInputValue());
  const activeRunIdRef = useRef<string | null>(null);
  const requestVersions = useRef<Record<ScreenMode, number>>({
    screen: 0,
    sectorScreen: 0,
    boardScreen: 0,
    customScreen: 0,
    trendScreen: 0,
  });
  const runInFlightRef = useRef<Record<ScreenMode, boolean>>({
    screen: false,
    sectorScreen: false,
    boardScreen: false,
    customScreen: false,
    trendScreen: false,
  });
  const pendingStableRenderRef = useRef<{ startedAt: number; mode: ScreenMode } | null>(null);
  const [hkRefreshing, setHkRefreshing] = useState(false);

  // The workspace keeps inactive panels mounted, but an offscreen sheet must not lock the page.
  useEffect(() => {
    if (!active || !mobileLayout) setCriteriaOpen(false);
  }, [active, mobileLayout]);

  useEffect(() => {
    if (active && mobileLayout) selectedTabRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active, mobileLayout, mode]);

  const updateRun = useCallback((
    target: ScreenMode,
    patch: Partial<ScreenRunState> | ((current: ScreenRunState) => ScreenRunState),
  ) => {
    setRuns((current) => ({
      ...current,
      [target]: typeof patch === "function" ? patch(current[target]) : { ...current[target], ...patch },
    }));
  }, []);

  useEffect(() => {
    const listen = getTauriListen();
    if (!listen) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("adaptive-screen-progress", (event) => {
      const payload = (event as { payload?: unknown }).payload;
      if (!isAdaptiveProgressForRun(payload, activeRunIdRef.current)) return;
      updateRun("screen", {
        progress: {
          percent: Number(payload.percent) || 0,
          message: payload.message || "正在计算",
        },
      });
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [updateRun]);

  const run = useCallback(async (override?: ScreenRunOverride) => {
    const requestMode = override?.mode ?? mode;
    if (runInFlightRef.current[requestMode]) return;
    runInFlightRef.current[requestMode] = true;
    const runStartedAt = performance.now();
    const requestCriteria = criteriaForMode(requestMode, override?.criteria ?? criteria);
    const requestTrendStart = override?.trendStart ?? trendStart;
    const requestTrendEnd = override?.trendEnd ?? trendEnd;
    const requestVersion = ++requestVersions.current[requestMode];
    let finalCacheStrategy: "cache_only" | "refresh" = "cache_only";
    let adaptiveRequest: AdaptiveScreenRequest | undefined;
    updateRun(requestMode, (current) => ({
      ...current,
      loading: true,
      error: null,
      progress: requestMode === "screen" ? { percent: 2, message: "准备初选" } : null,
    }));
    try {
      let endpoint = "/api/screen";
      let payload: unknown;
      if (requestMode === "screen") {
        const request = buildAdaptiveScreenRequest(requestCriteria);
        adaptiveRequest = request;
        activeRunIdRef.current = request.run_id;
        payload = request;
      } else {
        payload = buildCustomScreenRequest(requestCriteria);
      }

      if (requestMode === "sectorScreen") {
        endpoint = "/api/sector-screen";
        payload = buildSectorScreenRequest(requestCriteria, "concept", 10, 12);
      } else if (requestMode === "boardScreen") {
        endpoint = "/api/sector-screen";
        payload = buildSectorScreenRequest(requestCriteria, "board", 5, 5);
      } else if (requestMode === "customScreen") {
        endpoint = "/api/custom-screen";
        payload = buildCustomScreenRequest(requestCriteria);
      } else if (requestMode === "trendScreen") {
        endpoint = "/api/trend-screen";
        payload = buildTrendScreenRequest(requestCriteria, requestTrendStart, requestTrendEnd);
      }

      const perfEnabled = perfDiagnosticsAreEnabled(mobileRuntime);
      const requestPayload = {
        ...(payload as Record<string, unknown>),
        market,
        data_policy: "cache_only",
        ...(perfEnabled ? { perf_diagnostics: true } : {}),
      };
      let data: unknown;
      try {
        data = await postJson(endpoint, requestPayload);
      } catch (firstError) {
        const canRetryWithPreparedData = (requestMode === "screen" || requestMode === "trendScreen")
          && shouldPrepareResearchDataForRetry(firstError);
        if (!canRetryWithPreparedData) throw firstError;
        if (market === "hk" && requestMode !== "trendScreen") {
          throw firstError;
        }
        if (requestMode === "screen") {
          finalCacheStrategy = "refresh";
          const refreshStartedAt = performance.now();
          try {
            await refreshScreenMarketDataOncePerDay(marketStatus);
            logPerfRecord({
              flow: "screening",
              stage: "universe_refresh",
              elapsedMs: performance.now() - refreshStartedAt,
              cacheStrategy: "refresh",
              requestBytes: jsonByteLength(SCREEN_RUN_REFRESH_OPTIONS),
              outcome: "ok",
            }, mobileRuntime);
          } catch (refreshError) {
            logPerfRecord({
              flow: "screening",
              stage: "universe_refresh",
              elapsedMs: performance.now() - refreshStartedAt,
              cacheStrategy: "refresh",
              requestBytes: jsonByteLength(SCREEN_RUN_REFRESH_OPTIONS),
              outcome: perfOutcomeForError(refreshError),
            }, mobileRuntime);
            throw refreshError;
          }
        }
        finalCacheStrategy = "refresh";
        const refreshPayload = {
          ...(payload as Record<string, unknown>),
          market,
          data_policy: "refresh",
          ...(perfEnabled ? { perf_diagnostics: true } : {}),
        };
        data = await postJson(endpoint, refreshPayload, market === "hk" ? { timeoutMs: 90_000 } : undefined);
      }
      if (requestVersion !== requestVersions.current[requestMode]) return;
      logPerfRecord({
        flow: "screening",
        stage: "user_trigger",
        elapsedMs: performance.now() - runStartedAt,
        cacheStrategy: finalCacheStrategy,
        outcome: "ok",
      }, mobileRuntime);
      pendingStableRenderRef.current = { startedAt: runStartedAt, mode: requestMode };
      updateRun(requestMode, (current) => ({
        ...current,
        result: data,
        loading: false,
        error: null,
        progress: null,
        adaptiveRequest: requestMode === "screen" && adaptiveRequest ? freezeAdaptiveScreenRequest(adaptiveRequest, data) : current.adaptiveRequest,
        criteriaSnapshot: { ...requestCriteria },
        trendDatesSnapshot: requestMode === "trendScreen" ? { start: requestTrendStart, end: requestTrendEnd } : undefined,
      }));
    } catch (err) {
      if (requestVersion !== requestVersions.current[requestMode]) return;
      logPerfRecord({
        flow: "screening",
        stage: "user_trigger",
        elapsedMs: performance.now() - runStartedAt,
        cacheStrategy: finalCacheStrategy,
        outcome: perfOutcomeForError(err),
      }, mobileRuntime);
      updateRun(requestMode, (current) => ({
        ...current,
        loading: false,
        error: formatLocalDataError(err),
        progress: null,
      }));
    } finally {
      runInFlightRef.current[requestMode] = false;
      if (market === "hk") onMarketDataChanged?.();
      if (requestVersion === requestVersions.current[requestMode] && requestMode === "screen") {
        activeRunIdRef.current = null;
      }
    }
  }, [criteria, market, marketStatus, mobileRuntime, mode, onMarketDataChanged, trendEnd, trendStart, updateRun]);

  const refreshHkMarket = async () => {
    if (market !== "hk" || hkRefreshing || loading) return;
    setHkRefreshing(true);
    try {
      await postJson("/api/hk/refresh");
      await run();
    } catch (error) {
      onMarketDataChanged?.();
      updateRun(mode, (current) => ({
        ...current,
        loading: false,
        error: formatLocalDataError(error),
        progress: null,
      }));
    } finally {
      setHkRefreshing(false);
    }
  };

  const applyDraftAndRun = () => {
    if (mode === "customScreen") {
      const nextCriteria = { ...draftCriteria };
      onCriteriaChange(nextCriteria);
      setCriteriaOpen(false);
      void run({ mode, criteria: nextCriteria });
      return;
    }
    const nextStart = draftDates.start;
    const nextEnd = draftDates.end;
    setTrendStart(nextStart);
    setTrendEnd(nextEnd);
    setCriteriaOpen(false);
    void run({ mode, trendStart: nextStart, trendEnd: nextEnd });
  };

  const toggleWatchlist = useCallback((item: StockRowView) => {
    const exists = watchlist.some((w) => w.code === item.code);
    if (exists) {
      onWatchlistChange(watchlist.filter((w) => w.code !== item.code));
    } else {
      onWatchlistChange([
        { code: item.code, name: item.name, industry: item.industry, added_at: new Date().toISOString(), source: mode },
        ...watchlist,
      ]);
    }
  }, [mode, onWatchlistChange, watchlist]);

  const current = runs[mode];
  const { result, error, loading } = current;
  useEffect(() => {
    if (error) {
      pendingStableRenderRef.current = null;
      return;
    }
    if (!perfDiagnosticsAreEnabled(mobileRuntime)) {
      pendingStableRenderRef.current = null;
      return;
    }
    const pending = pendingStableRenderRef.current;
    if (!pending || pending.mode !== mode || loading || !result) return;
    if (typeof requestAnimationFrame !== "function") {
      pendingStableRenderRef.current = null;
      logPerfRecord({
        flow: "screening",
        stage: "first_stable_render",
        elapsedMs: performance.now() - pending.startedAt,
        cacheStrategy: "local",
        outcome: "ok",
      }, mobileRuntime);
      return;
    }
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (pendingStableRenderRef.current !== pending) return;
        pendingStableRenderRef.current = null;
        logPerfRecord({
          flow: "screening",
          stage: "first_stable_render",
          elapsedMs: performance.now() - pending.startedAt,
          cacheStrategy: "local",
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
  }, [error, loading, mobileRuntime, mode, result]);
  const adaptiveProgress = current.progress;
  const hasControlFields = mode === "customScreen" || mode === "trendScreen";
  const appliedCriteriaSummary = summarizeCriteria(criteria);
  const currentConditions = mode === "customScreen" ? `当前条件：${appliedCriteriaSummary}`
    : mode === "trendScreen" ? `趋势区间：${trendStart} 至 ${trendEnd}` : "当前条件：全市场 · 按综合评分排序";
  const resultConditionsChanged = result != null && (mode === "customScreen"
    ? criteriaDiffer(criteria, current.criteriaSnapshot)
    : mode === "trendScreen" && Boolean(current.trendDatesSnapshot
      && (trendStart !== current.trendDatesSnapshot.start || trendEnd !== current.trendDatesSnapshot.end)));
  const resultConditions = mode === "customScreen" ? summarizeCriteria(current.criteriaSnapshot)
    : mode === "trendScreen" && current.trendDatesSnapshot ? `${current.trendDatesSnapshot.start} 至 ${current.trendDatesSnapshot.end}`
      : "全市场 · 按综合评分排序";
  const mobileResults = mobileLayout && result != null;
  const controlsClassName = `panel-controls screen-panel-controls ${mode === "customScreen" ? "custom-screen-controls" : mode === "sectorScreen" || mode === "boardScreen" ? "grouped-screen-controls" : ""}`;
  const dataUnavailable = localDataUnavailable(marketStatus);
  const emptyDescription = dataUnavailable
    ? "行情还没准备好。先点上方「刷新」，完成后再运行筛选。顶部若显示待检查或待同步，就是还不能筛选。"
    : mode === "customScreen"
      ? "设置筛选条件后运行查询。"
      : "点击运行查看当前模式的全市场筛选结果。";

  const controlFields = (
    <>
      {mode === "customScreen" && (
        <div className="custom-screen-criteria">
          <CriteriaFields criteria={criteria} onChange={onCriteriaChange} idPrefix="customScreen" />
        </div>
      )}
      {mode === "trendScreen" && (
        <>
          <div className="form-row inline">
            <label htmlFor="trendStart">开始日期</label>
            <input id="trendStart" type="date" value={trendStart} onChange={(e) => setTrendStart(e.target.value)} />
          </div>
          <div className="form-row inline">
            <label htmlFor="trendEnd">结束日期</label>
            <input id="trendEnd" type="date" value={trendEnd} onChange={(e) => setTrendEnd(e.target.value)} />
          </div>
        </>
      )}
    </>
  );

  const runButton = (
    <LocalFirstRunControl action="筛选" loading={loading} disabled={hkRefreshing} onRun={() => void run()} loadingLabel="筛选中..." />
  );
  const hkRefreshButton = market === "hk" ? (
    <button
      type="button"
      className="action-btn hk-screen-refresh"
      disabled={loading || hkRefreshing}
      onClick={() => void refreshHkMarket()}
    >{hkRefreshing ? "刷新中…" : "刷新港股行情"}</button>
  ) : null;

  const selectMode = (next: ScreenMode) => {
    setMode(next);
    setCriteriaOpen(false);
  };

  const handleModeKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = (index + TABS.length - 1) % TABS.length; break;
      case "ArrowRight": next = (index + 1) % TABS.length; break;
      case "Home": next = 0; break;
      case "End": next = TABS.length - 1; break;
      default: return;
    }
    event.preventDefault();
    selectMode(TABS[next].key);
    event.currentTarget?.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const modeTabs = (
    <div className="panel-tabs screen-panel-tabs" role="tablist" aria-label="选股模式">
      {TABS.map((tab, index) => (
        <button
          key={tab.key}
          ref={mode === tab.key ? selectedTabRef : undefined}
          className={`panel-tab ${mode === tab.key ? "active" : ""}`}
          role="tab"
          aria-selected={mode === tab.key}
          aria-busy={runs[tab.key].loading || undefined}
          tabIndex={mode === tab.key ? 0 : -1}
          onClick={() => selectMode(tab.key)}
          onKeyDown={(event) => handleModeKey(event, index)}
          type="button"
        >
          {runs[tab.key].loading ? `${tab.label}（运行中）` : tab.label}
        </button>
      ))}
    </div>
  );
  const modeNote = <p className="screen-mode-note"><span className="workspace-boundary">仅供研究，不构成投资建议。</span></p>;
  const adjustmentButton = mobileLayout && hasControlFields ? (
    <button type="button" className="action-btn screen-adjust-criteria" aria-haspopup="dialog" onClick={() => {
      setDraftCriteria({ ...criteria });
      setDraftDates({ start: trendStart, end: trendEnd });
      setCriteriaOpen(true);
    }}><SlidersHorizontal size={16} aria-hidden="true" />{mobileResults ? "调整条件" : "筛选条件"}</button>
  ) : null;
  const resetButton = mode === "customScreen" ? (
    <button
      type="button"
      className="action-btn screen-reset-criteria"
      disabled={!criteriaDiffer(mobileLayout ? draftCriteria : criteria, DEFAULT_FILTER_CRITERIA)}
      onClick={() => (mobileLayout ? setDraftCriteria : onCriteriaChange)({ ...DEFAULT_FILTER_CRITERIA })}
    >
      <RotateCcw size={15} aria-hidden="true" />重置条件
    </button>
  ) : null;

  return (
    <div className={`panel-container screen-panel-container ${result != null ? "has-result" : ""}`}>
      {modeTabs}
      {mobileLayout ? (
        <div className={`panel-controls screen-panel-run-card${mobileResults ? " screen-panel-result-toolbar" : ""}`}>
          {adjustmentButton}
          {hkRefreshButton}
          {runButton}
        </div>
      ) : hasControlFields && (mode !== "customScreen" || !customCollapsed) && (
        <div id="screen-controls" className={controlsClassName}>
          {controlFields}
        </div>
      )}

      <div className="screen-criteria-summary">
        {mobileResults ? (
          <details className="screen-current-conditions" key={mode}>
            <summary>当前条件</summary>
            <p>{currentConditions}</p>
          </details>
        ) : <span>{currentConditions}</span>}
        {!mobileLayout && (
          <div className="screen-panel-desktop-toolbar">
            {mode === "customScreen" && (
              <button
                type="button"
                className="action-btn screen-adjust-criteria"
                aria-expanded={!customCollapsed}
                aria-controls={customCollapsed ? undefined : "screen-controls"}
                onClick={() => setCustomCollapsed(value => !value)}
              >
                {customCollapsed ? <SlidersHorizontal size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
                {customCollapsed ? "调整条件" : "收起条件"}
              </button>
            )}
            {resetButton}
            {hkRefreshButton}
            {runButton}
          </div>
        )}
        {mobileLayout && !mobileResults && modeNote}
      </div>
      <Sheet open={active && mobileLayout && criteriaOpen} onClose={()=>setCriteriaOpen(false)} label="筛选条件" className="screen-criteria-sheet" backdropClassName="screen-criteria-sheet-backdrop">
        <header><h3>筛选条件</h3><button type="button" className="action-btn" onClick={()=>setCriteriaOpen(false)}>取消</button></header>
        <div className="screen-criteria-sheet-body">
        {mode === "customScreen" ? <div className="custom-screen-criteria"><CriteriaFields criteria={draftCriteria} onChange={setDraftCriteria} idPrefix="mobileScreenDraft" /></div> : <>
          <label>开始日期<input type="date" value={draftDates.start} onChange={e=>setDraftDates({...draftDates,start:e.target.value})} /></label>
          <label>结束日期<input type="date" value={draftDates.end} onChange={e=>setDraftDates({...draftDates,end:e.target.value})} /></label>
        </>}
        </div>
        <footer>
          {resetButton}
          <button type="button" className="run-btn" onClick={applyDraftAndRun} disabled={loading}>应用并筛选</button>
        </footer>
      </Sheet>

      <div className="panel-result screen-panel-result" aria-busy={loading}>
        {result != null && (resultConditionsChanged || loading || error) && (
          <p className="screen-result-conditions" role="status">
            {resultConditionsChanged ? "条件已修改，当前结果仍使用：" : "当前结果使用："}{resultConditions}
          </p>
        )}
        {error && <PanelFeedback compact={result != null} kind="error" title="查询失败" description={market !== "hk" && dataUnavailable ? `${error} 若顶部仍是待检查或待同步，先点「刷新」再重试。` : error} action={<button type="button" className="action-btn" onClick={() => void run()}>重试</button>} />}
        {loading && !error && (
          <PanelFeedback
            compact={result != null}
            kind="loading"
            description={mode === "screen" && adaptiveProgress
              ? adaptiveProgress.message + "（" + adaptiveProgress.percent + "%）"
              : market === "hk" && mode === "trendScreen" ? "正在准备港股日线并计算趋势..." : "正在分析候选股票..."}
          />
        )}
        {result != null && (
          <ScreenResultView
            key={mode}
            result={result}
            grouped={mode === "sectorScreen" || mode === "boardScreen"}
            watchlist={watchlist}
            onToggleWatchlist={toggleWatchlist}
            onObserveStock={onObserveStock}
            onNewsStock={onNewsStock}
            onRunBacktest={onRunBacktest}
            adaptiveRequest={mode === "screen" ? current.adaptiveRequest : undefined}
            criteriaSnapshot={current.criteriaSnapshot}
          />
        )}
        {!result && !loading && !error && <PanelFeedback kind="empty" title={MODE_NOTES[mode]} description={emptyDescription} />}
      </div>
      {(!mobileLayout || mobileResults) && modeNote}
    </div>
  );
}


function compactGroupMeta(meta: string) {
  const total = meta.match(/总数\s*([\d,]+)/)?.[1];
  return total ? `/ ${total}` : meta.replace(/返回\s*[\d,]+\s*\/\s*/, "");
}
export const ScreenResultView = memo(function ScreenResultView({
  result,
  grouped,
  watchlist,
  onToggleWatchlist,
  onObserveStock,
  onNewsStock,
  onRunBacktest,
  adaptiveRequest,
  criteriaSnapshot,
}: {
  result: unknown;
  grouped: boolean;
  watchlist: WatchlistItem[];
  onToggleWatchlist: (item: StockRowView) => void;
  onObserveStock?: (code: string) => void;
  onNewsStock?: (code: string) => void;
  onRunBacktest?: (screenSpec?: AdaptiveScreenRequest, criteriaSnapshot?: FilterCriteria) => void;
  adaptiveRequest?: AdaptiveScreenRequest;
  criteriaSnapshot?: FilterCriteria;
}) {
  const resultRecord = result as ScreenResult;
  const notes = (resultRecord.notes || []).filter((note) => !/^仅供研究，不构成投资建议[。.]?$/.test(note.trim()));
  const dataSummary = localDataPreview(resultRecord);
  const dataDetails = localDataSummary(resultRecord);
  const groups = useMemo(
    () => grouped ? normalizeSectorGroups(result as SectorScreenResult) : normalizeScreenGroups(result),
    [grouped, result],
  );
  const rows = useMemo(() => normalizeScreenRows(result), [result]);
  const highestScore = rows.reduce<number | undefined>((best, row) => {
    const score = displayStockScore(row);
    return score === undefined ? best : best === undefined ? score : Math.max(best, score);
  }, undefined);

  return (
    <div className="result-list screen-result-list">
      <div className="screen-result-overview">
        <dl className="screen-result-summary" aria-label="筛选结果统计">
          <div><dt>返回数</dt><dd>{resultRecord.returned ?? rows.length}</dd></div>
          <div><dt>总数</dt><dd>{resultRecord.total ?? rows.length}</dd></div>
          <div><dt>最高分</dt><dd>{highestScore?.toFixed(2) ?? "—"}</dd></div>
        </dl>
        <details className="screen-data-summary">
          <summary>
            <span>{dataSummary || "结果说明"}</span>
            {dataSummary && <small>查看明细</small>}
          </summary>
          {dataDetails && <p>{dataDetails}</p>}
          <p>评分表示条件匹配度，入选依据见个股详情。</p>
          {(resultRecord.parameter_set_id || resultRecord.scoring_revision) && (
            <dl>
              {resultRecord.parameter_set_id && <div><dt>参数版本</dt><dd>{resultRecord.parameter_set_id}</dd></div>}
              <div><dt>评分修订</dt><dd>{resultRecord.scoring_revision || "未记录"}</dd></div>
            </dl>
          )}
        </details>
      </div>

      {resultRecord.market_regime && (
        <section className="adaptive-regime-summary" aria-label="市场状态">
          <div>
            <span>系统识别</span>
            <strong>{regimeLabel(resultRecord.market_regime.detected)}</strong>
            {resultRecord.market_regime.overridden && (
              <em>人工覆盖为 {regimeLabel(resultRecord.market_regime.effective)}</em>
            )}
          </div>
          <p className="screen-result-regime-plain">当前识别为{regimeLabel(resultRecord.market_regime.effective || resultRecord.market_regime.detected)}。名单按这个状态排列，覆盖和证据可以展开。</p>
          <details className="adaptive-regime-details">
            <summary>查看覆盖和证据</summary>
            <p>
              置信度 {(resultRecord.market_regime.confidence * 100).toFixed(0)}% ·
              数据 {resultRecord.market_regime.as_of_date || "--"} ·
              候选覆盖 {(resultRecord.market_regime.coverage.candidate_ratio * 100).toFixed(0)}% ·
              宽基 {resultRecord.market_regime.coverage.benchmark_usable}/{resultRecord.market_regime.coverage.benchmark_requested} ·
              市场宽度 {resultRecord.market_regime.coverage.breadth_usable ? "有效" : "不足"}
              （{resultRecord.market_regime.coverage.breadth_observed}/{resultRecord.market_regime.coverage.breadth_requested}，
              {(resultRecord.market_regime.coverage.breadth_coverage_ratio * 100).toFixed(0)}%）
            </p>
            <ul>
              {resultRecord.market_regime.evidence.map((item) => (
                <li key={item.key}><span>{item.label}</span><strong>{formatRegimeEvidence(item.key, item.value)}</strong></li>
              ))}
            </ul>
          </details>
        </section>
      )}


      {groups.length > 0 ? (
        <div className="sector-groups">
          {groups.map((group, index) => (
            <details
              key={`${group.title}-${index}`}
              className="sector-group"
              open={group.key === "primary"}
            >
              <summary>
                <div className="sector-group-head"><h3>{group.title}</h3></div>
                <span className="sector-group-meta" title={group.meta} aria-label={group.meta}><strong>{group.rows.length}</strong><small>{compactGroupMeta(group.meta)}</small></span>
              </summary>
              <div className="sector-group-content">
                <StockList items={group.rows} watchlist={watchlist} onToggleWatchlist={onToggleWatchlist} onObserveStock={onObserveStock} onNewsStock={onNewsStock} />
              </div>
            </details>
          ))}
        </div>
      ) : (
        <StockList items={rows} watchlist={watchlist} onToggleWatchlist={onToggleWatchlist} onObserveStock={onObserveStock} onNewsStock={onNewsStock} />
      )}

      <CollapsibleNotes notes={notes} label="数据覆盖" />

      {onRunBacktest && rows.length > 0 && (
        <div className="result-actions screen-result-actions">
          <div><span>下一步</span><strong>用当前条件回测</strong></div>
          <button
            type="button"
            onClick={() => onRunBacktest(
              (resultRecord.algorithm_version === "adaptive_swing_v1" || resultRecord.algorithm_version === "adaptive_swing_v2") && adaptiveRequest
                ? freezeAdaptiveScreenRequest(adaptiveRequest, resultRecord) : undefined,
              criteriaSnapshot || FULL_UNIVERSE_CRITERIA,
            )}
          >
            回测
          </button>
        </div>
      )}
      <RawJson result={result} />
    </div>
  );
});

function regimeLabel(mode: string): string {
  return {
    range: "震荡",
    trend: "趋势",
    defensive: "防守",
    transition: "过渡",
    insufficient: "数据不足",
  }[mode] || mode;
}

function formatRegimeEvidence(key: string, value: number): string {
  if (key === "breadth"
    || key === "return_20"
    || key === "ma_spread"
    || key === "atr_percentile"
    || key === "direction_consistency"
    || key === "breadth_coverage") {
    return (value * 100).toFixed(1) + "%";
  }
  return value.toFixed(2);
}
