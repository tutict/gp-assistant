import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "./hooks/useTheme";
import { useDensity } from "./hooks/useDensity";
import { useFontScale } from "./hooks/useFontScale";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { useMarketDataStatus } from "./hooks/useMarketDataStatus";
import { useWorkspaceState, useWorkspaceStore, useWorkspaceStatus, WorkspaceCredentialsReady } from "./hooks/useWorkspace";
import { WorkspaceErrorBoundary } from "./components/ui/ErrorBoundary";
import { MarketCapabilityStatus } from "./components/ui/MarketCapabilityStatus";
import { getJson, isMobileTauriRuntime, isTauriRuntime, postJson } from "./lib/tauri";
import { createPersistentMarketWatchlistSetter, filterWatchlistByMarket, loadLocalWatchlistSnapshot, loadPersistentWatchlist } from "./lib/watchlistStore";
import { useLlmCredentials } from "./hooks/useLlmCredentials";
import { buildScreenCriteria } from "./lib/contracts";
import { createSettingsRegistry } from "./lib/settingsRegistry";
import { DEFAULT_FILTER_CRITERIA } from "./lib/screenCriteria";
import { Header } from "./components/Header";
import { Sidebar } from "./components/Sidebar";
import { FilterBar, type FilterCriteria } from "./components/FilterBar";
import { ScreenPanel, type ScreenMode } from "./components/panels/ScreenPanel";
import { formatSentimentFieldValue, sentimentFieldLabel } from "./lib/evolutionPolicy";
import { WatchlistPanel } from "./components/panels/WatchlistPanel";
import { HkObservePanel } from "./components/panels/HkObservePanel";
import { PanelFeedback } from "./components/ui/PanelFeedback";
import type { AdaptiveScreenRequest, ScreenCriteria, WatchlistItem } from "./types";
import { marketCapabilityLabel, type CapabilityId, type MarketCapability, type MarketId } from "./lib/marketDomain";
import { marketCapabilityIdsForView, marketTransition, shouldApplyMarketCapabilities } from "./lib/marketCapabilities";
import {
  consumeBacktestRouteRequest,
  nextBacktestRouteRequest,
  revealActivePanels,
  type BacktestRouteRequest,
} from "./lib/viewNavigation";

type ViewKey = "screen" | "observe" | "backtest" | "news" | "agent";

function viewFromHash(hash: string): ViewKey {
  const map: Record<string, ViewKey> = {
    "#sectionScreen": "screen",
    "#sectionGraph": "screen",
    "#sectionTrend": "screen",
    "#sectionObserve": "observe",
    "#sectionBacktest": "backtest",
    "#sectionNewsRag": "news",
    "#sectionAgent": "agent",
  };
  return map[hash] || "screen";
}

type ResearchView = "screen" | "observe" | "backtest";

function isResearchView(view: ViewKey): view is ResearchView {
  return view === "screen" || view === "observe" || view === "backtest";
}
type StockRouteRequest = { code: string; requestId: number };
type NewsRouteRequest = StockRouteRequest & { view?: "sources" | "sentiment" };
type AgentDraftRequest = { prompt: string; requestId: number };

const loadObservePanel = () => import("./components/panels/ObservePanel");
const loadBacktestPanel = () => import("./components/panels/BacktestPanel");
const loadNewsRagPanel = () => import("./components/panels/SentimentPanel");
const loadAgentPanel = () => import("./components/panels/AgentPanel");
const ObservePanel = lazy(async () => ({ default: (await loadObservePanel()).ObservePanel }));
const BacktestPanel = lazy(async () => ({ default: (await loadBacktestPanel()).BacktestPanel }));
const NewsRagPanel = lazy(async () => ({ default: (await loadNewsRagPanel()).SentimentPanel }));
const AgentPanel = lazy(async () => ({ default: (await loadAgentPanel()).AgentPanel }));
const adjacentPanelLoaders: Record<ViewKey, Array<() => Promise<unknown>>> = {
  screen: [loadObservePanel],
  observe: [loadBacktestPanel],
  backtest: [loadObservePanel, loadNewsRagPanel],
  news: [loadBacktestPanel, loadAgentPanel],
  agent: [loadNewsRagPanel],
};

interface AppProps {
  onMounted?: () => void;
}

export default function App({ onMounted }: AppProps) {
  const { theme, setTheme, toggleTheme } = useTheme();
  const { density, setDensity } = useDensity();
  const { fontScale, setFontScale } = useFontScale();
  const workspace = useWorkspaceStore();
  const workspaceStatus = useWorkspaceStatus();
  const [backtestDefaultApplied, setBacktestDefaultApplied] = useState(false);
  const [view, setView] = useWorkspaceState<ViewKey>("app.view", viewFromHash(window.location.hash));
  const [selectedStock, setSelectedStock] = useWorkspaceState("app.stock", "");
  const [market, setMarket] = useWorkspaceState<MarketId>("app.market", "cn");
  const marketRef = useRef(market);
  marketRef.current = market;
  const [backtestSource, setBacktestSource] = useWorkspaceState<"criteria" | "watchlist">("app.backtest.source", "criteria");
  const [visitedResearch, setVisitedResearch] = useState<Record<ResearchView, boolean>>(() => {
    const initial = viewFromHash(window.location.hash);
    return {
      screen: initial === "screen",
      observe: initial === "observe",
      backtest: initial === "backtest",
    };
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileRuntime, setMobileRuntime] = useState(() => isMobileTauriRuntime());
  const [observeRequest, setObserveRequest] = useState<StockRouteRequest | null>(null);
  const [newsRequest, setNewsRequest] = useState<NewsRouteRequest | null>(null);
  const [agentDraftRequest, setAgentDraftRequest] = useState<AgentDraftRequest | null>(null);
  const [backtestRouteRequest, setBacktestRouteRequest] = useState<BacktestRouteRequest | null>(null);
  const lastBacktestRequestIdRef = useRef(0);
  const [searchCode, setSearchCode] = useState("");
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { marketStatus, setMarketStatus, refreshMarketStatus } = useMarketDataStatus(market);
  const [marketCapabilities, setMarketCapabilities] = useState<MarketCapability[] | null>(null);
  const [marketCapabilityError, setMarketCapabilityError] = useState<string | null>(null);
  const marketCapabilitiesRequestIdRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Persistent state
  const [watchlistLocalSnapshot] = useState<WatchlistItem[]>(() => loadLocalWatchlistSnapshot());
  const [watchlist, setWatchlistState] = useState<WatchlistItem[]>(watchlistLocalSnapshot);
  const { llmSettings, setLlmSettings: saveLlmSettings, credentialsReady, credentialError, credentialMigrationPending, retryCredentialMigration } = useLlmCredentials();
  const setLlmSettings = useCallback<typeof saveLlmSettings>(async (value) => {
    if (!credentialsReady) throw new Error("密钥存储仍在初始化，请稍后再试。");
    return await saveLlmSettings(value);
  }, [credentialsReady, saveLlmSettings]);

  const setMarketWatchlist = useMemo(
    () => createPersistentMarketWatchlistSetter(setWatchlistState, market),
    [market],
  );
  const visibleWatchlist = useMemo(() => filterWatchlistByMarket(watchlist, market), [market, watchlist]);

  useEffect(() => {
    void loadPersistentWatchlist(watchlistLocalSnapshot, setWatchlistState);
  }, [watchlistLocalSnapshot]);

  useEffect(() => {
    let disposed = false;
    let resuming = false;
    const resumeExplicitRuns = () => {
      if (!isTauriRuntime() || disposed || resuming || document.visibilityState !== "visible" || !navigator.onLine) return;
      resuming = true;
      void postJson("/api/data/resume-explicit", {})
        .catch((error) => console.warn("explicit external data recovery failed", error))
        .finally(() => { resuming = false; });
    };
    document.addEventListener("visibilitychange", resumeExplicitRuns);
    window.addEventListener("online", resumeExplicitRuns);
    resumeExplicitRuns();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", resumeExplicitRuns);
      window.removeEventListener("online", resumeExplicitRuns);
    };
  }, []);

  // Filter criteria state
  const [criteria, setCriteria] = useWorkspaceState("app.criteria", DEFAULT_FILTER_CRITERIA);
  const [temporaryCriteriaBackup, setTemporaryCriteriaBackup] = useState<FilterCriteria | null>(null);
  const [temporaryCriteriaSummary, setTemporaryCriteriaSummary] = useState<string>("");
  const [screenModeRequest, setScreenModeRequest] = useState<{ mode: ScreenMode; requestId: number } | null>(null);
  const screenModeRequestIdRef = useRef(0);

  useEffect(() => {
    const mobile = isMobileTauriRuntime();
    setMobileRuntime(mobile);
    const root = document.documentElement;
    root.classList.toggle("mobile-tauri", mobile);
    root.classList.toggle("desktop-runtime", !mobile);
    onMounted?.();
  }, [onMounted]);

  useEffect(() => {
    const requestId = ++marketCapabilitiesRequestIdRef.current;
    let cancelled = false;
    setMarketCapabilities(null);
    setMarketCapabilityError(null);
    void getJson<MarketCapability[]>(`/api/market/capabilities?market=${market}`)
      .then((capabilities) => {
        if (cancelled || !shouldApplyMarketCapabilities(market, marketRef.current, requestId, marketCapabilitiesRequestIdRef.current)) return;
        setMarketCapabilities(capabilities);
      })
      .catch((error) => {
        if (cancelled || !shouldApplyMarketCapabilities(market, marketRef.current, requestId, marketCapabilitiesRequestIdRef.current)) return;
        setMarketCapabilityError(error instanceof Error ? error.message : String(error));
      });
    return () => { cancelled = true; };
  }, [market, marketStatus?.quote_generated_at, marketStatus?.universe_updated_at, marketStatus?.history_updated_at, marketStatus?.financial_updated_at]);

  // Hash routing
  useEffect(() => {
    const onHashChange = () => {
      const next = viewFromHash(window.location.hash);
      setView(next);
      void workspace.flush();
      if (isResearchView(next)) {
        setVisitedResearch((current) => current[next] ? current : { ...current, [next]: true });
      }
    };
    window.addEventListener("hashchange", onHashChange);
    if (window.location.hash) onHashChange();
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [setView, workspace]);


  const navigate = useCallback((v: ViewKey) => {
    setView(v);
    void workspace.flush();
    if (isResearchView(v)) {
      setVisitedResearch((current) => current[v] ? current : { ...current, [v]: true });
    }
    setMobileNavOpen(false);
    const hrefMap: Record<ViewKey, string> = {
      screen: "#sectionScreen",
      observe: "#sectionObserve",
      backtest: "#sectionBacktest",
      news: "#sectionNewsRag",
      agent: "#sectionAgent",
    };
    if (window.location.hash !== hrefMap[v]) {
      history.replaceState(null, "", hrefMap[v]);
    }
    revealActivePanels();
  }, [setView, workspace]);

  useEffect(() => {
    if (isResearchView(view)) setVisitedResearch(current => current[view] ? current : { ...current, [view]: true });
  }, [view]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
      document.querySelector<HTMLElement>(".workbench")?.scrollTo({ top: 0, left: 0, behavior: "auto" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [view]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      for (const loadPanel of adjacentPanelLoaders[view]) void loadPanel();
    }, 240);
    return () => window.clearTimeout(timer);
  }, [view]);

  const observeStock = useCallback((code: string) => {
    setSelectedStock(code);
    setObserveRequest((prev) => ({ code, requestId: (prev?.requestId ?? 0) + 1 }));
    navigate("observe");
  }, [navigate, setSelectedStock]);
  const hkObserveCode = observeRequest?.code || selectedStock;

  const changeMarket = useCallback((next: MarketId) => {
    const transition = marketTransition(market, next);
    if (!transition) return;
    marketRef.current = transition.market;
    if (transition.clearCapabilities) {
      marketCapabilitiesRequestIdRef.current += 1;
      setMarketCapabilities(null);
      setMarketCapabilityError(null);
    }
    setMarket(transition.market);
    if (transition.clearSelection) setSelectedStock("");
    if (transition.clearObserveRequest) setObserveRequest(null);
    if (transition.clearNewsRequest) setNewsRequest(null);
    if (transition.clearBacktestRequest) setBacktestRouteRequest(null);
    setAgentDraftRequest(null);
    setMarketStatus(null);
  }, [market, setMarket, setSelectedStock, setMarketStatus]);

  const marketCapability = useCallback((id: CapabilityId) =>
    marketCapabilities?.find((item) => item.id === id) || null,
  [marketCapabilities]);

  const runCurrentCriteriaBacktest = useCallback((screenSpec?: AdaptiveScreenRequest, criteriaSnapshot?: FilterCriteria) => {
    setBacktestSource("criteria");
    const next = nextBacktestRouteRequest(
      null,
      "criteria",
      screenSpec,
      criteriaSnapshot,
      lastBacktestRequestIdRef.current,
    );
    lastBacktestRequestIdRef.current = next.requestId;
    setBacktestRouteRequest(next);
    navigate("backtest");
  }, [navigate, setBacktestSource]);

  const runWatchlistBacktest = useCallback(() => {
    setBacktestSource("watchlist");
    const next = nextBacktestRouteRequest(
      null,
      "watchlist",
      undefined,
      undefined,
      lastBacktestRequestIdRef.current,
    );
    lastBacktestRequestIdRef.current = next.requestId;
    setBacktestRouteRequest(next);
    navigate("backtest");
  }, [navigate, setBacktestSource]);

  const handleBacktestRouteConsumed = useCallback((requestId: number) => {
    setBacktestDefaultApplied(true);
    setBacktestRouteRequest((current) => consumeBacktestRouteRequest(current, requestId));
  }, []);

  const openNewsForStock = useCallback((code: string) => {
    setSelectedStock(code);
    setNewsRequest((prev) => ({ code, requestId: (prev?.requestId ?? 0) + 1, view: "sources" }));
    navigate("news");
  }, [navigate, setSelectedStock]);
  const applyEvolutionCriteria = useCallback((next: ScreenCriteria) => {
    setTemporaryCriteriaBackup((existing) => existing ?? criteria);
    const summaryParts: string[] = [];
    for (const [key, value] of [
      ["max_pe", next.max_pe],
      ["max_pb", next.max_pb],
      ["min_roe", next.min_roe],
      ["min_market_cap_billion", next.min_market_cap_billion],
      ["limit", next.limit],
      ["score_profile", next.score_profile],
    ] as const) {
      if (value !== undefined && value !== null) {
        summaryParts.push(`${sentimentFieldLabel(key)}：${formatSentimentFieldValue(key, value)}`);
      }
    }
    setTemporaryCriteriaSummary(summaryParts.join(" · "));
    setCriteria((previous) => ({
      ...previous,
      minRoe: next.min_roe == null ? previous.minRoe : String(next.min_roe * 100),
      maxPe: next.max_pe == null ? previous.maxPe : String(next.max_pe),
      maxPb: next.max_pb == null ? previous.maxPb : String(next.max_pb),
      minMcap: next.min_market_cap_billion == null ? previous.minMcap : String(next.min_market_cap_billion),
      resultLimit: next.limit ?? previous.resultLimit,
      scoreProfile: next.score_profile ?? previous.scoreProfile,
    }));
    const nextRequestId = ++screenModeRequestIdRef.current;
    setScreenModeRequest({ mode: "customScreen", requestId: nextRequestId });
  }, [criteria, setCriteria]);
  const restoreTemporaryCriteria = useCallback(() => {
    if (!temporaryCriteriaBackup) return;
    setCriteria(temporaryCriteriaBackup);
    setTemporaryCriteriaBackup(null);
    setTemporaryCriteriaSummary("");
  }, [setCriteria, temporaryCriteriaBackup]);
  const handoffToAgent = useCallback((prompt: string) => {
    setAgentDraftRequest((prev) => ({ prompt, requestId: (prev?.requestId ?? 0) + 1 }));
    navigate("agent");
  }, [navigate]);


  const focusGlobalSearch = useCallback(() => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, []);

  const handleGlobalSearchCommit = useCallback((code: string) => {
    const normalizedCode = code.trim().toUpperCase();
    if (!normalizedCode) return;
    setSearchCode(normalizedCode);
    observeStock(normalizedCode);
  }, [observeStock]);

  const toggleShortcutHelp = useCallback(() => {
    setSettingsOpen(false);
    setShortcutHelpOpen((open) => !open);
  }, []);

  const toggleSettings = useCallback(() => {
    setShortcutHelpOpen(false);
    setSettingsOpen((open) => !open);
  }, []);

  const settings = useMemo(() => createSettingsRegistry({
    density,
    setDensity,
    theme,
    setTheme,
    fontScale,
    setFontScale,
    market,
    setMarket: changeMarket,
  }), [changeMarket, density, fontScale, market, setDensity, setFontScale, setTheme, theme]);

  const closeOverlays = useCallback(() => {
    setShortcutHelpOpen(false);
    setSettingsOpen(false);
    setMobileNavOpen(false);
    if (document.activeElement === searchInputRef.current) searchInputRef.current?.blur();
  }, []);

  useGlobalShortcuts({
    onFocusSearch: focusGlobalSearch,
    onNavigate: navigate,
    onToggleHelp: toggleShortcutHelp,
    onEscape: closeOverlays,
  });

  return (
    <WorkspaceCredentialsReady.Provider value={credentialsReady}>
    <div className={`app ${mobileNavOpen ? "mobile-nav-open" : ""}`} data-active-view={view}>
      <Header
        theme={theme}
        searchCode={searchCode}
        searchInputRef={searchInputRef}
        watchlistCount={watchlist.length}
        dataStatus={marketStatus}
        shortcutHelpOpen={shortcutHelpOpen}
        settingsOpen={settingsOpen}
        settings={settings}
        onSearchCodeChange={setSearchCode}
        onSearchCommit={handleGlobalSearchCommit}
        onToggleHelp={toggleShortcutHelp}
        onCloseHelp={() => setShortcutHelpOpen(false)}
        onToggleSettings={toggleSettings}
        onCloseSettings={() => setSettingsOpen(false)}
        onToggleTheme={toggleTheme}
        onToggleMobileNav={() => setMobileNavOpen(true)}
        llmSettings={llmSettings}
        onLlmSettingsChange={(settings) => setLlmSettings(settings)}
      />

      <Sidebar
        view={view}
        onNavigate={navigate}
        open={mobileNavOpen}
        onClose={() => setMobileNavOpen(false)}
      />

      <main className="workbench">
        <div className="workbench-notices">
      {!credentialsReady && <p role="status">密钥正在初始化，可继续本地编辑；模型提交与设置保存暂不可用。</p>}
      {credentialError && <PanelFeedback kind="error" title="密钥保存状态" description={credentialError} action={credentialMigrationPending ? <button type="button" onClick={() => void retryCredentialMigration()}>重试安全迁移</button> : undefined} />}
      {temporaryCriteriaBackup && <PanelFeedback kind="empty" title="已临时应用情绪筛选候选（已切至自定义选股）" description={temporaryCriteriaSummary ? `当前覆盖：${temporaryCriteriaSummary}。不影响正式评分权重，也不改动行业与板块保护字段。` : "当前筛选条件为研究候选临时覆盖，不影响正式评分权重，也不改动行业与板块保护字段。"} action={<button type="button" className="action-btn" onClick={restoreTemporaryCriteria}>恢复应用前条件</button>} />}
        </div>
        {view === "screen" && (
          market === "hk" ? null : <FilterBar status={marketStatus} onStatusChange={setMarketStatus} />
        )}

        <div className="panels">
          {visitedResearch.screen && (
            <div className="persistent-panel" hidden={view !== "screen"}>
              {market === "hk" ? <div className="hk-market-workspace">
                <WorkspaceErrorBoundary label="港股选股"><ScreenPanel
                  active={view === "screen"}
                  market="hk" criteria={criteria} onCriteriaChange={setCriteria}
                  watchlist={visibleWatchlist} onWatchlistChange={setMarketWatchlist}
                  onObserveStock={observeStock} onNewsStock={openNewsForStock}
                  onRunBacktest={runCurrentCriteriaBacktest} mobileRuntime={mobileRuntime}
                  onMarketDataChanged={refreshMarketStatus}
                  preferredModeRequest={screenModeRequest}
                /></WorkspaceErrorBoundary>
              </div> : <WorkspaceErrorBoundary label="选股"><ScreenPanel
                active={view === "screen"}
                criteria={criteria} onCriteriaChange={setCriteria} watchlist={visibleWatchlist} onWatchlistChange={setMarketWatchlist}
                onObserveStock={observeStock} onNewsStock={openNewsForStock} onRunBacktest={runCurrentCriteriaBacktest} mobileRuntime={mobileRuntime} marketStatus={marketStatus}
                preferredModeRequest={screenModeRequest}
              /></WorkspaceErrorBoundary>}
            </div>
          )}
          {visitedResearch.observe && (
            <Suspense fallback={view === "observe" ? <PanelFeedback kind="loading" description="正在加载工作区..." /> : null}>
              <div className="persistent-panel" hidden={view !== "observe"}>
                {market === "hk" ? <HkObservePanel
                  code={hkObserveCode}
                  watchlist={visibleWatchlist}
                  onWatchlistChange={setMarketWatchlist}
                  mobileRuntime={mobileRuntime}
                  onOpenNews={openNewsForStock}
                  onAskAgent={handoffToAgent}
                  capability={marketCapability("observe") || undefined}
                  onMarketDataChanged={refreshMarketStatus}
                /> : <WorkspaceErrorBoundary label="观察"><ObservePanel
                  watchlist={visibleWatchlist} onWatchlistChange={setMarketWatchlist} initialCode={observeRequest?.code || selectedStock} initialCodeRequestId={observeRequest?.requestId ?? 0}
                  mobileRuntime={mobileRuntime} onOpenNews={openNewsForStock} onAskAgent={handoffToAgent}
                  capability={marketCapability("observe") || undefined}
                /></WorkspaceErrorBoundary>}
              </div>
            </Suspense>
          )}
          {visitedResearch.backtest && (
            <Suspense fallback={view === "backtest" ? <PanelFeedback kind="loading" description="正在加载工作区..." /> : null}>
              <div className="persistent-panel" hidden={view !== "backtest"}>
                {market === "hk" ? <WorkspaceErrorBoundary label="港股回测"><BacktestPanel
                  key="hk" market="hk" criteria={criteria} watchlist={visibleWatchlist} marketStatus={marketStatus}
                  preferredSource={backtestRouteRequest} onPreferredSourceConsumed={handleBacktestRouteConsumed}
                  onMarketDataChanged={refreshMarketStatus}
                /></WorkspaceErrorBoundary> : <WorkspaceErrorBoundary label="回测"><BacktestPanel
                  key="cn"
                  criteria={criteria} watchlist={visibleWatchlist} preferredSource={backtestRouteRequest ?? (workspaceStatus.ready && !backtestDefaultApplied ? { source: backtestSource, requestId: -1 } : null)} onPreferredSourceConsumed={handleBacktestRouteConsumed}
                /></WorkspaceErrorBoundary>}
              </div>
            </Suspense>
          )}
          {view === "news" && (
            <Suspense fallback={<PanelFeedback kind="loading" description="正在加载工作区..." />}>
              <WorkspaceErrorBoundary label="消息研究"><NewsRagPanel
                key={market}
                llmSettings={llmSettings}
                onLlmSettingsChange={setLlmSettings}
                market={market}
                marketCapabilities={marketCapabilities}
                marketCapabilityError={marketCapabilityError}
                watchlist={visibleWatchlist}
                initialCode={newsRequest?.code || selectedStock}
                initialCodeRequestId={newsRequest?.requestId ?? 0}
                initialView={newsRequest?.view}
                onAskAgent={handoffToAgent}
                onGoToScreen={() => navigate("screen")}
                criteria={buildScreenCriteria(criteria)}
                onApplyScreenCriteria={applyEvolutionCriteria}
              /></WorkspaceErrorBoundary>
            </Suspense>
          )}
          {view === "agent" && (
            <Suspense fallback={<PanelFeedback kind="loading" description="正在加载工作区..." />}>
              <WorkspaceErrorBoundary label="智能体"><AgentPanel
                key={market}
                llmSettings={llmSettings}
                onLlmSettingsChange={setLlmSettings}
                watchlist={visibleWatchlist}
                onWatchlistChange={setMarketWatchlist}
                market={market}
                draftPrompt={agentDraftRequest?.prompt || ""}
                draftRequestId={agentDraftRequest?.requestId ?? 0}
              /></WorkspaceErrorBoundary>
            </Suspense>
          )}
        </div>

        {market === "hk" && view !== "agent" && view !== "news" && <WorkspaceErrorBoundary label="港股自选"><WatchlistPanel
          compact={view === "screen"}
          items={visibleWatchlist}
          onChange={setMarketWatchlist}
          onObserve={observeStock}
          onNews={openNewsForStock}
          onBacktest={runWatchlistBacktest}
        /></WorkspaceErrorBoundary>}
        {market === "cn" && view !== "agent" && view !== "news" && (
          <WorkspaceErrorBoundary label="自选股"><WatchlistPanel
            compact={view === "screen"}
            items={visibleWatchlist}
            onChange={setMarketWatchlist}
            onObserve={observeStock}
            onNews={openNewsForStock}
            onBacktest={runWatchlistBacktest}
          /></WorkspaceErrorBoundary>
        )}

        {view !== "agent" && view !== "news" && (
          <details className="workbench-more-info">
            <summary>
              <span>更多信息</span>
              <span className="workbench-more-info__hint">数据覆盖、来源与缺失项</span>
            </summary>
            <div className="workbench-more-info__body">
              {marketCapabilityIdsForView(view).map((id) => (
                <MarketCapabilityStatus
                  key={id}
                  label={`${market === "hk" ? "港股" : "A 股"}${marketCapabilityLabel(id)}`}
                  capability={marketCapability(id)}
                  loading={marketCapabilities === null && !marketCapabilityError}
                  error={marketCapabilityError}
                  plain
                />
              ))}
            </div>
          </details>
        )}

      </main>
    </div>
    </WorkspaceCredentialsReady.Provider>
  );
}
