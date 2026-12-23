import { useEffect, useId, useMemo, useRef, useState } from "react";
import { LocateFixed, Maximize2, Minimize2, ZoomIn, ZoomOut } from "lucide-react";
import type { TrendIndicatorPoint } from "../../types";
import {
  aggregateBars,
  buildMacdScale,
  computeKdj,
  computeMacd,
  KLINE_PERIODS,
  marketDirection,
  movingAverage,
  toDailyBars,
  type KlineBar,
  type KlinePeriod,
} from "../../lib/kline";
import { formatNumber, formatPrice, formatTradeDate } from "../../lib/format";
import { formatHkPrice } from "../../lib/hkFormat";
import { isMobileTauriRuntime } from "../../lib/tauri";
import { useMediaQuery } from "../../hooks/useMediaQuery";

import { exitChartFullscreen, requestChartFullscreen, unlockChartOrientation } from "../../lib/chartFullscreen";
import {
  chartVisibleBounds,
  clampChartVisibleCount,
  zoomChartVisibleCount,
  type ChartZoomDirection,
} from "../../lib/chartViewport";

const DEFAULT_VISIBLE_BARS = 96;
const MOBILE_DEFAULT_VISIBLE_BARS = 72;
const MA_DEFINITIONS = [
  { window: 5, label: "MA5", className: "ma-5" },
  { window: 10, label: "MA10", className: "ma-10" },
  { window: 20, label: "MA20", className: "ma-20" },
  { window: 30, label: "MA30", className: "ma-30" },
  { window: 60, label: "MA60", className: "ma-60" },
] as const;

type SeriesPoint = { date: string; [key: string]: number | string };

const klineDirectionClass = (value: number, reference: number | null | undefined) =>
  `kline-${marketDirection(value, reference)}`;
const macdDirectionClass = (value: number) => `macd-${marketDirection(value, 0)}`;

// Keep SVG units aligned with CSS pixels as the desk, font scale and fullscreen size change.
function usePlotSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1180, height: 640 });
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) setSize({ width, height });
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, ...size };
}

export function TrendCharts({ series, market = "cn" }: { series: TrendIndicatorPoint[]; market?: "cn" | "hk" }) {
  const dailyBars = useMemo(() => toDailyBars(series), [series]);
  if (dailyBars.length < 2) {
    return (
      <div className="kline-empty-state" role="status">
        <strong>{series.length < 2 ? "行情数据不足，暂时无法绘制图表。" : "暂无可用 K 线数据"}</strong>
        <span>完整日 K {dailyBars.length} 条，至少需要两条含开、高、低、收的记录。请刷新行情后重试。</span>
      </div>
    );
  }
  return <KlineWorkspace dailyBars={dailyBars} market={market} />;
}

function KlineWorkspace({ dailyBars, market }: { dailyBars: KlineBar[]; market: "cn" | "hk" }) {
  const mobileRuntime = useMediaQuery("(max-width: 768px), (orientation: landscape) and (max-height: 768px) and (pointer: coarse), (max-width: 980px) and (max-height: 560px)");
  const workspaceRef = useRef<HTMLDivElement>(null);
  const nativeFullscreenRef = useRef(false);
  const [period, setPeriod] = useState<KlinePeriod>("daily");
  const [visibleCount, setVisibleCount] = useState(() => (mobileRuntime ? MOBILE_DEFAULT_VISIBLE_BARS : DEFAULT_VISIBLE_BARS));
  const [endIndex, setEndIndex] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const bars = useMemo(() => aggregateBars(dailyBars, period), [dailyBars, period]);

  useEffect(() => {
    setEndIndex(bars.length);
    setVisibleCount((count) => clampChartVisibleCount(count, bars.length));
  }, [period, bars.length]);

  useEffect(() => {
    const workspace = workspaceRef.current;
    const handleFullscreenChange = () => {
      const ownsFullscreen = workspace && document.fullscreenElement === workspace;
      if (ownsFullscreen) {
        nativeFullscreenRef.current = true;
        setIsFullscreen(true);
      } else if (nativeFullscreenRef.current) {
        nativeFullscreenRef.current = false;
        setIsFullscreen(false);
        unlockChartOrientation();
      }
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      if (nativeFullscreenRef.current) void exitChartFullscreen(workspace);
    };
  }, []);

  useEffect(() => {
    if (!isFullscreen) return;
    document.documentElement.classList.add("observe-chart-fullscreen");
    document.documentElement.classList.add("kline-mobile-fullscreen");
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.fullscreenElement) {
        setIsFullscreen(false);
        unlockChartOrientation();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.documentElement.classList.remove("observe-chart-fullscreen");
      document.documentElement.classList.remove("kline-mobile-fullscreen");
    };
  }, [isFullscreen]);

  const enterFullscreen = async () => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    setIsFullscreen(true);
    const fullscreenResult = await requestChartFullscreen(workspace, { lockLandscape: isMobileTauriRuntime() });
    const needsRotationFallback = isMobileTauriRuntime()
      && fullscreenResult.nativeFullscreen
      && !fullscreenResult.orientationLocked
      && window.innerWidth < window.innerHeight;
    if (needsRotationFallback) {
      nativeFullscreenRef.current = false;
      await exitChartFullscreen(workspace);
      setIsFullscreen(true);
      return;
    }
    nativeFullscreenRef.current = fullscreenResult.nativeFullscreen;
  };

  const leaveFullscreen = async () => {
    await exitChartFullscreen(workspaceRef.current);
    nativeFullscreenRef.current = false;
    setIsFullscreen(false);
  };

  const toggleFullscreen = () => {
    void (isFullscreen ? leaveFullscreen() : enterFullscreen());
  };

  const effectiveCount = clampChartVisibleCount(visibleCount, bars.length);
  const visibleBounds = chartVisibleBounds(bars.length);
  const effectiveEnd = Math.min(Math.max(endIndex ?? bars.length, Math.min(effectiveCount, bars.length)), bars.length);
  const visibleStart = Math.max(0, effectiveEnd - effectiveCount);
  const visibleBars = bars.slice(visibleStart, effectiveEnd);

  const dragTo = (targetEnd: number) => {
    const minEnd = Math.min(effectiveCount, bars.length);
    setEndIndex(Math.max(minEnd, Math.min(bars.length, targetEnd)));
  };

  const changeVisibleCount = (count: number) => {
    setVisibleCount(clampChartVisibleCount(count, bars.length));
  };

  const zoom = (direction: ChartZoomDirection) => {
    changeVisibleCount(zoomChartVisibleCount(effectiveCount, direction, bars.length));
  };

  return (
    <div
      ref={workspaceRef}
      className={`signal-chart-stack kline-workspace kline-market-workspace ${mobileRuntime ? "mobile-board" : "desktop-board"} ${isFullscreen ? "fullscreen" : ""}`}
      data-fullscreen={isFullscreen ? "true" : "false"}
    >
      <CandlestickChart
        market={market}
        period={period}
        onPeriodChange={setPeriod}
        allBars={bars}
        visibleBars={visibleBars}
        visibleStart={visibleStart}
        visibleEnd={effectiveEnd}
        onDragTo={dragTo}
        mobileRuntime={mobileRuntime}
        isFullscreen={isFullscreen}
        onToggleFullscreen={toggleFullscreen}
        onZoom={zoom}
        onVisibleCountChange={changeVisibleCount}
        onReturnLatest={() => setEndIndex(bars.length)}
        canZoomIn={effectiveCount > visibleBounds.minimum}
        canZoomOut={effectiveCount < visibleBounds.maximum}
        isAtLatest={effectiveEnd >= bars.length}
      />
    </div>
  );
}

function PeriodTabs({ period, onPeriodChange }: { period: KlinePeriod; onPeriodChange: (period: KlinePeriod) => void }) {
  return (
    <div className="kline-period-tabs" role="tablist" aria-label="K线周期">
      {KLINE_PERIODS.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={period === item.key}
          className={period === item.key ? "active" : ""}
          onClick={() => onPeriodChange(item.key)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function CandlestickChart({
  market,
  period,
  onPeriodChange,
  allBars,
  visibleBars,
  visibleStart,
  visibleEnd,
  onDragTo,
  mobileRuntime,
  isFullscreen,
  onToggleFullscreen,
  onZoom,
  onVisibleCountChange,
  onReturnLatest,
  canZoomIn,
  canZoomOut,
  isAtLatest,
}: {
  market: "cn" | "hk";
  period: KlinePeriod;
  onPeriodChange: (period: KlinePeriod) => void;
  allBars: KlineBar[];
  visibleBars: KlineBar[];
  visibleStart: number;
  visibleEnd: number;
  onDragTo: (targetEnd: number) => void;
  mobileRuntime: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onZoom: (direction: ChartZoomDirection) => void;
  onVisibleCountChange: (count: number) => void;
  onReturnLatest: () => void;
  canZoomIn: boolean;
  canZoomOut: boolean;
  isAtLatest: boolean;
}) {
  const { ref: plotRef, width, height } = usePlotSize();
  const priceText = market === "hk" ? formatHkPrice : formatPrice;
  const priceTop = 16;
  const priceHeight = Math.round(height * (mobileRuntime ? 0.49 : 0.42)) - priceTop;
  const panelStep = (height - priceTop - priceHeight) / (mobileRuntime ? 3 : 5);
  const panelTop = (index: number) => priceTop + priceHeight + index * panelStep + 12;
  const panelHeight = Math.max(8, panelStep - 20);
  const volumeTop = panelTop(mobileRuntime ? 2 : 0);
  const macdTop = panelTop(mobileRuntime ? 0 : 1);
  const kdjTop = panelTop(mobileRuntime ? 1 : 4);
  const plotInsetStart = 8;
  const currentPriceLabelWidth = width < 500 ? 64 : 80;
  const plotInsetEnd = currentPriceLabelWidth + 8;

  const priceMax = Math.max(...visibleBars.map((bar) => bar.high));
  const priceMin = Math.min(...visibleBars.map((bar) => bar.low));
  const pricePadding = Math.max((priceMax - priceMin) * 0.08, market === "hk" ? 0.001 : 0.01);
  const priceUpper = priceMax + pricePadding;
  const priceLower = priceMin - pricePadding;
  const priceRange = priceUpper - priceLower || 1;
  const yPrice = (value: number) => priceTop + (1 - (value - priceLower) / priceRange) * priceHeight;

  const plotWidth = Math.max(width - plotInsetStart - plotInsetEnd, 1);
  const slot = plotWidth / Math.max(visibleBars.length, 1);
  const dragStepPixels = Math.max(slot * (mobileRuntime ? 1.3 : 1), mobileRuntime ? 12 : 6);
  const dragDeadZonePixels = mobileRuntime ? 10 : 6;
  const bodyWidth = Math.max(1, Math.min(slot * 0.62, mobileRuntime ? 12 : 9));
  const center = (index: number) => plotInsetStart + (index + 0.5) * slot;
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const indicators = useMemo(() => {
    const closes = allBars.map((bar) => bar.close);
    return {
      averages: MA_DEFINITIONS.map((definition) => ({ ...definition, values: movingAverage(closes, definition.window) })),
      macd: computeMacd(allBars),
      dma: computeDmaLines(allBars),
      mtm: computeMtmLines(allBars),
      kdj: computeKdj(allBars),
    };
  }, [allBars]);
  const maLines = useMemo(() => indicators.averages.map(line => ({
    ...line,
    points: line.values.slice(visibleStart, visibleEnd).map((value, index) => value == null
      ? null
      : `${center(index).toFixed(2)},${yPrice(value).toFixed(2)}`
    ).filter(Boolean).join(" "),
  })), [indicators, visibleStart, visibleEnd, slot, priceLower, priceRange, priceHeight]);

  const macd = indicators.macd.slice(visibleStart, visibleEnd);
  const dmaSeries = indicators.dma.slice(visibleStart, visibleEnd);
  const mtmSeries = indicators.mtm.slice(visibleStart, visibleEnd);
  const kdjSeries = indicators.kdj.slice(visibleStart, visibleEnd);
  const volumes = visibleBars.map((bar) => (Number.isFinite(bar.volume) ? bar.volume : 0));
  const volumeMax = Math.max(...volumes, 1);
  const selectedIndex = selectedDate ? visibleBars.findIndex((bar) => bar.date === selectedDate) : -1;
  const selectedBar = selectedIndex >= 0 ? visibleBars[selectedIndex] : null;
  const latest = visibleBars[visibleBars.length - 1];
  const inspectedBar = selectedBar || latest;
  const inspectedAbsoluteIndex = selectedIndex >= 0 ? visibleStart + selectedIndex : visibleEnd - 1;
  const inspectedPrevious = allBars[inspectedAbsoluteIndex - 1];
  const inspectedChangePercent = inspectedPrevious?.close
    ? ((inspectedBar.close - inspectedPrevious.close) / inspectedPrevious.close) * 100
    : null;
  const latestPrevious = allBars[visibleEnd - 2];
  const latestDirectionClass = klineDirectionClass(latest.close, latestPrevious?.close);
  const selectedX = selectedIndex >= 0 ? center(selectedIndex) : null;
  const selectedY = selectedBar ? yPrice(selectedBar.close) : null;
  const startDate = formatTradeDate(visibleBars[0].date);
  const endDate = formatTradeDate(latest.date);
  const priceTicks = buildTicks(priceLower, priceUpper, priceHeight < 160 ? 3 : 5);
  const currentPriceY = yPrice(latest.close);
  const currentPriceLabelX = width - plotInsetEnd;
  const currentPriceLabelY = Math.max(priceTop, Math.min(priceTop + priceHeight - 24, currentPriceY - 12));
  const inspectorId = useId();
  const clipId = useId();
  const pinnedDate = useRef<string | null>(null);

  const selectDate = (date: string | null) => {
    pinnedDate.current = date;
    setSelectedDate(date);
  };
  const handleKeyDown = (event: React.KeyboardEvent<SVGSVGElement>) => {
    let index = selectedIndex < 0 ? visibleBars.length - 1 : selectedIndex;
    switch (event.key) {
      case "ArrowLeft": index -= 1; break;
      case "ArrowRight": index += 1; break;
      case "Home": index = 0; break;
      case "End": index = visibleBars.length - 1; break;
      case "Escape":
        if (!selectedBar) return;
        event.stopPropagation();
        selectDate(null);
        return;
      default: return;
    }
    event.preventDefault();
    selectDate(visibleBars[Math.max(0, Math.min(visibleBars.length - 1, index))].date);
  };

  const pointerX = (event: React.PointerEvent<SVGSVGElement>) => {
    // The portrait WebView fallback rotates the entire fullscreen workspace.
    const matrix = event.currentTarget.getScreenCTM?.();
    if (matrix) return new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse()).x;
    const bounds = event.currentTarget.getBoundingClientRect();
    return ((event.clientX - bounds.left) / Math.max(bounds.width, 1)) * width;
  };
  const getBarIndexFromPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const index = Math.floor((pointerX(event) - plotInsetStart) / slot);
    return Math.max(0, Math.min(visibleBars.length - 1, index));
  };

  const dragRef = useRef<{ pointerId: number; startX: number; startEnd: number; lastTargetEnd: number; moved: boolean } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ startDistance: number; startCount: number; lastCount: number } | null>(null);
  const onPointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    event.preventDefault();
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.focus?.({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointersRef.current.size >= 2) {
      selectDate(null);
      const [first, second] = Array.from(pointersRef.current.values());
      pinchRef.current = {
        startDistance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
        startCount: visibleBars.length,
        lastCount: visibleBars.length,
      };
      dragRef.current = null;
      return;
    }
    dragRef.current = { pointerId: event.pointerId, startX: pointerX(event), startEnd: visibleEnd, lastTargetEnd: visibleEnd, moved: false };
  };
  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    const pinch = pinchRef.current;
    if (pinch && pointersRef.current.size >= 2) {
      const [first, second] = Array.from(pointersRef.current.values());
      const distance = Math.max(1, Math.hypot(first.x - second.x, first.y - second.y));
      const targetCount = Math.round(pinch.startCount * (pinch.startDistance / distance));
      if (targetCount !== pinch.lastCount) {
        event.preventDefault();
        onVisibleCountChange(targetCount);
        pinch.lastCount = targetCount;
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag) {
      if (event.pointerType === "mouse" && !pinnedDate.current) {
        setSelectedDate(visibleBars[getBarIndexFromPointer(event)]?.date ?? null);
      }
      return;
    }
    if (drag.pointerId !== event.pointerId) return;
    const deltaX = drag.startX - pointerX(event);
    if (Math.abs(deltaX) < dragDeadZonePixels) return;
    event.preventDefault();
    const deltaBars = deltaX >= 0 ? Math.floor(deltaX / dragStepPixels) : Math.ceil(deltaX / dragStepPixels);
    if (deltaBars === 0) return;
    const targetEnd = drag.startEnd + deltaBars;
    if (targetEnd !== drag.lastTargetEnd) {
      selectDate(null);
      drag.moved = true;
      onDragTo(targetEnd);
      drag.lastTargetEnd = targetEnd;
    }
  };
  const endGesture = (event: React.PointerEvent<SVGSVGElement>, commitSelection = true) => {
    const wasPinching = pinchRef.current !== null || pointersRef.current.size > 1;
    pointersRef.current.delete(event.pointerId);
    const drag = dragRef.current;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (wasPinching) {
      event.preventDefault();
      pinchRef.current = null;
      dragRef.current = null;
      return;
    }
    if (drag?.pointerId !== event.pointerId) return;
    event.preventDefault();
    dragRef.current = null;
    if (commitSelection && !drag.moved) {
      const date = visibleBars[getBarIndexFromPointer(event)]?.date;
      selectDate(date === pinnedDate.current ? null : date ?? null);
    }
  };

  const stats = (
    <div
      id={inspectorId}
      className="kline-stats"
      role={selectedBar ? "tooltip" : undefined}
      aria-label={selectedBar ? "选中K线" : isAtLatest ? "当前周期最新K线" : "当前历史区间末端K线"}
      data-side={selectedX !== null && selectedX > width / 2 ? "left" : "right"}
    >
      <span>{selectedBar ? "选中" : isAtLatest ? "最新" : "区间末"} {formatTradeDate(inspectedBar.date)}</span>
      <span>开 {priceText(inspectedBar.open)}</span>
      <span>高 {priceText(inspectedBar.high)}</span>
      <span>低 {priceText(inspectedBar.low)}</span>
      <span>收 {priceText(inspectedBar.close)}</span>
      <span className={klineDirectionClass(inspectedChangePercent ?? 0, 0)}>涨跌 {formatSignedPercent(inspectedChangePercent)}</span>
      <span>量 {formatNumber(inspectedBar.volume)}</span>
    </div>
  );

  return (
    <section className={`chart-wrap kline-chart kline-market-chart ${mobileRuntime ? "mobile-chart" : "desktop-chart"}`}>
      <header className="kline-market-header">
        <div className="kline-instrument-toolbar">
          <PeriodTabs period={period} onPeriodChange={next => { selectDate(null); onPeriodChange(next); }} />
          <div className="kline-nav" aria-label="K线视图工具">
            <button type="button" onClick={() => { selectDate(null); onZoom("in"); }} disabled={!canZoomIn} aria-label="放大K线" title="减少当前可见K线数量">
              <ZoomIn aria-hidden="true" /><span>放大</span>
            </button>
            <button type="button" onClick={() => { selectDate(null); onZoom("out"); }} disabled={!canZoomOut} aria-label="缩小K线" title="增加当前可见K线数量">
              <ZoomOut aria-hidden="true" /><span>缩小</span>
            </button>
            <button type="button" onClick={() => { selectDate(null); onReturnLatest(); }} disabled={isAtLatest && !selectedBar} aria-label="回到最新K线" title="回到最近交易日">
              <LocateFixed aria-hidden="true" /><span>最新</span>
            </button>
            <button
              type="button"
              className="kline-fullscreen-toggle"
              onClick={onToggleFullscreen}
              aria-label={isFullscreen ? "退出全屏" : mobileRuntime ? "横屏全屏" : "全屏"}
              aria-pressed={isFullscreen}
            >
              {isFullscreen ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
              <span>{isFullscreen ? "退出全屏" : mobileRuntime ? "横屏全屏" : "全屏"}</span>
            </button>
          </div>
        </div>
        <div className="kline-legend" aria-label="均线">
          <span>{periodLabel(period)} · 均线</span>
          {maLines.map((line) => (
            <span key={line.window} className={line.className}>{line.label} {priceText(line.values[inspectedAbsoluteIndex])}</span>
          ))}
        </div>
      </header>
      <div className="kline-plot-area" ref={plotRef}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          tabIndex={0}
          aria-describedby={inspectorId}
          aria-label={`${periodLabel(period)}线图`}
          className="kline-plot kline-market-plot"
          style={{ touchAction: isFullscreen ? "none" : "pan-y" }}
          onKeyDown={handleKeyDown}
          onPointerLeave={() => { if (!pinnedDate.current) setSelectedDate(null); }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endGesture}
          onPointerCancel={(event) => endGesture(event, false)}
        >
          <desc>点击固定或取消十字线，左右键逐条查看，Esc 取消选择</desc>
          <defs>
            <clipPath id={clipId}><rect width={currentPriceLabelX} height={priceTop + priceHeight} /></clipPath>
          </defs>
          <rect className="kline-plot-bg" x="0" y="0" width={width} height={height} />
          {buildTicks(plotInsetStart, currentPriceLabelX, width < 500 ? 5 : 7).map(x => (
            <line key={x} className="kline-grid-line" x1={x} x2={x} y1={priceTop} y2={height - 8} />
          ))}
          {priceTicks.map((tick) => {
            const y = yPrice(tick);
            return (
              <g key={`price-${tick}`}>
                <line className="kline-grid-line" x1={plotInsetStart} x2={width - plotInsetEnd} y1={y} y2={y} />
                {(y < currentPriceLabelY - 8 || y > currentPriceLabelY + 32) &&
                  <text className="kline-axis-label right" x={width - 12} y={y + 4}>{priceText(tick)}</text>}
              </g>
            );
          })}
          <line className={`kline-current-line ${latestDirectionClass}`} x1={plotInsetStart} x2={currentPriceLabelX} y1={currentPriceY} y2={currentPriceY} />
          {visibleBars.map((bar, index) => {
            const cx = center(index);
            const bodyTop = Math.min(yPrice(bar.open), yPrice(bar.close));
            const bodyHeight = Math.max(1, Math.abs(yPrice(bar.close) - yPrice(bar.open)));
            return (
              <g key={`${bar.date}-${index}`} className={`kline-candle ${klineDirectionClass(bar.close, bar.open)} ${selectedDate === bar.date ? "selected" : ""}`}>
                <line className="kline-wick" x1={cx} x2={cx} y1={yPrice(bar.high)} y2={yPrice(bar.low)} stroke="currentColor" />
                <rect className="kline-body" x={cx - bodyWidth / 2} y={bodyTop} width={bodyWidth} height={bodyHeight} fill="currentColor" />
              </g>
            );
          })}
          <g clipPath={`url(#${clipId})`}>
            {maLines.map((line) => (line.points ? <polyline key={`ma-${line.window}`} className={line.className} points={line.points} fill="none" /> : null))}
          </g>
          <g className={`kline-last-price ${latestDirectionClass}`} pointerEvents="none">
            <rect x={currentPriceLabelX} y={currentPriceLabelY} width={currentPriceLabelWidth} height="24" rx="4" />
            <text x={currentPriceLabelX + currentPriceLabelWidth / 2} y={currentPriceLabelY + 16}>{priceText(latest.close)}</text>
          </g>
          <PanelBorder width={width} y={volumeTop - 4} />
          <VolumeLayer bars={visibleBars} volumes={volumes} max={volumeMax} top={volumeTop} height={panelHeight} center={center} barWidth={bodyWidth} />
          <PanelTitle x={width - 12} y={volumeTop + 12} label="成交量" />
          <PanelBorder width={width} y={macdTop - 4} />
          <MacdLayer series={macd} top={macdTop} height={panelHeight} width={currentPriceLabelX} center={center} barWidth={bodyWidth} />
          <PanelTitle x={width - 12} y={macdTop + 12} label="MACD" />
          {panelHeight > 40 && <PanelTitle x={width - 12} y={macdTop + 32} label="12,26,9" />}
          {!mobileRuntime && (
            <>
              <PanelBorder width={width} y={panelTop(2) - 4} />
              <MultiLineLayer series={dmaSeries} top={panelTop(2)} height={panelHeight} width={currentPriceLabelX} center={center} keys={["ddd", "ama"]} classNames={["line-dma", "line-ama"]} includeZero />
              <PanelTitle x={width - 12} y={panelTop(2) + 12} label="新DMA" />
              <PanelBorder width={width} y={panelTop(3) - 4} />
              <MultiLineLayer series={mtmSeries} top={panelTop(3)} height={panelHeight} width={currentPriceLabelX} center={center} keys={["mtm", "mamtm"]} classNames={["line-mtm", "line-mamtm"]} includeZero />
              <PanelTitle x={width - 12} y={panelTop(3) + 12} label="MTM" />
            </>
          )}
          <PanelBorder width={width} y={kdjTop - 4} />
          {mobileRuntime
            ? <KdjLayer series={kdjSeries} top={kdjTop} height={panelHeight} width={currentPriceLabelX} center={center} />
            : <MultiLineLayer series={kdjSeries} top={kdjTop} height={panelHeight} width={currentPriceLabelX} center={center} keys={["k", "d", "j"]} classNames={["line-k", "line-d", "line-j"]} />}
          <PanelTitle x={width - 12} y={kdjTop + 12} label="KDJ" />
          {panelHeight > 40 && <PanelTitle x={width - 12} y={kdjTop + 32} label="9,3,3" />}
          {selectedBar && selectedX !== null && selectedY !== null && (
            <g className="kline-inspector" pointerEvents="none">
              <line className="kline-inspector-line" x1={selectedX} x2={selectedX} y1={priceTop} y2={height - 8} />
              <line className="kline-inspector-line" x1={plotInsetStart} x2={currentPriceLabelX} y1={selectedY} y2={selectedY} />
              <circle className="kline-inspector-dot" cx={selectedX} cy={selectedY} r="4" />
            </g>
          )}
        </svg>
        {selectedBar && stats}
      </div>
      <div className="chart-labels">
        <span>{startDate} – {endDate}</span>
        <span>{periodLabel(period)} · {visibleBars.length}/{allBars.length}</span>
      </div>
      <div className="kline-readout">
        {selectedBar ? <span>点击固定或取消 · 左右键逐条查看 · Esc 清除</span> : stats}
      </div>
    </section>
  );
}

function PanelBorder({ width, y }: { width: number; y: number }) {
  return <line className="kline-section-border" x1="0" x2={width} y1={y} y2={y} />;
}

function PanelTitle({ x, y, label }: { x: number; y: number; label: string }) {
  return <text className="kline-subpanel-title" x={x} y={y}>{label}</text>;
}

function MacdLayer({
  series,
  top,
  height,
  width,
  center,
  barWidth,
}: {
  series: ReturnType<typeof computeMacd>;
  top: number;
  height: number;
  width: number;
  center: (index: number) => number;
  barWidth: number;
}) {
  if (series.length < 2) return null;
  const scale = buildMacdScale(series, top, height);
  const midY = scale.zeroY;
  const y = scale.y;
  const line = (key: "dif" | "dea") => series.map((point, index) => `${center(index).toFixed(2)},${y(point[key]).toFixed(2)}`).join(" ");
  const crosses = buildCrossMarkers(series, "dif", "dea");

  return (
    <g className="kline-macd-layer">
      <line className="trend-grid-line macd-zero-line" x1="0" x2={width} y1={midY} y2={midY} />
      {series.map((point, index) => {
        const barTop = y(Math.max(point.macd, 0));
        const barBottom = y(Math.min(point.macd, 0));
        const histogramWidth = Math.max(1, Math.min(barWidth * 1.08, 8.4));
        return (
          <rect
            key={`${point.date}-${index}`}
            className={`macd-bar ${macdDirectionClass(point.macd)}`}
            x={center(index) - histogramWidth / 2}
            y={Math.min(barTop, barBottom)}
            width={histogramWidth}
            height={Math.abs(barBottom - barTop)}
            fill="currentColor"
          />
        );
      })}
      <CrossMarkerLayer crosses={crosses} center={center} y={(point) => y((point.dif + point.dea) / 2)} />
      <polyline className="trend-line line-dif" points={line("dif")} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <polyline className="trend-line line-dea" points={line("dea")} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </g>
  );
}

function KdjLayer({
  series,
  top,
  height,
  width,
  center,
}: {
  series: ReturnType<typeof computeKdj>;
  top: number;
  height: number;
  width: number;
  center: (index: number) => number;
}) {
  if (series.length < 2) return null;
  const values = series.flatMap((point) => [point.k, point.d, point.j]).filter(Number.isFinite);
  values.push(0, 20, 50, 80, 100);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const y = (value: number) => top + (1 - (value - min) / range) * height;
  const line = (key: "k" | "d" | "j") =>
    series
      .map((point, index) => {
        const value = point[key];
        if (!Number.isFinite(value)) return null;
        return `${center(index).toFixed(2)},${y(value).toFixed(2)}`;
      })
      .filter(Boolean)
      .join(" ");
  const crosses = buildCrossMarkers(series, "k", "d");

  return (
    <g className="kline-kdj-layer">
      <line className="trend-grid-line kdj-guide-line" x1="0" x2={width} y1={y(80)} y2={y(80)} />
      <line className="trend-grid-line kdj-guide-line" x1="0" x2={width} y1={y(50)} y2={y(50)} />
      <line className="trend-grid-line kdj-guide-line" x1="0" x2={width} y1={y(20)} y2={y(20)} />
      <polyline className="trend-line line-k" points={line("k")} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <polyline className="trend-line line-d" points={line("d")} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <polyline className="trend-line line-j" points={line("j")} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <CrossMarkerLayer crosses={crosses} center={center} y={(point) => y((point.k + point.d) / 2)} />
    </g>
  );
}

function buildCrossMarkers<T extends Record<string, number | string>>(series: T[], fastKey: string, slowKey: string) {
  const crosses: Array<{ index: number; type: "golden" | "death"; point: T }> = [];
  for (let index = 1; index < series.length; index += 1) {
    const prevFast = Number(series[index - 1][fastKey]);
    const prevSlow = Number(series[index - 1][slowKey]);
    const fast = Number(series[index][fastKey]);
    const slow = Number(series[index][slowKey]);
    if (![prevFast, prevSlow, fast, slow].every(Number.isFinite)) continue;
    const prevDiff = prevFast - prevSlow;
    const diff = fast - slow;
    if (prevDiff <= 0 && diff > 0) crosses.push({ index, type: "golden", point: series[index] });
    if (prevDiff >= 0 && diff < 0) crosses.push({ index, type: "death", point: series[index] });
  }
  return crosses;
}

function CrossMarkerLayer<T>({
  crosses,
  center,
  y,
}: {
  crosses: Array<{ index: number; type: "golden" | "death"; point: T }>;
  center: (index: number) => number;
  y: (point: T) => number;
}) {
  if (!crosses.length) return null;
  return (
    <g className="indicator-cross-layer" pointerEvents="none">
      {crosses.map((cross) => {
        const x = center(cross.index);
        const markerY = y(cross.point);
        const isGolden = cross.type === "golden";
        return (
          <g key={`${cross.type}-${cross.index}`} className={`indicator-cross-marker ${isGolden ? "golden" : "death"}`} transform={`translate(${x.toFixed(2)} ${markerY.toFixed(2)})`}>
            <circle r="5.8" fill="none" />
            <path d={isGolden ? "M -5 3 L 0 -5 L 5 3" : "M -5 -3 L 0 5 L 5 -3"} fill="none" />
          </g>
        );
      })}
    </g>
  );
}

function MultiLineLayer({
  series,
  top,
  height,
  width,
  center,
  keys,
  classNames,
  includeZero = false,
}: {
  series: SeriesPoint[];
  top: number;
  height: number;
  width: number;
  center: (index: number) => number;
  keys: string[];
  classNames: string[];
  includeZero?: boolean;
}) {
  if (series.length < 2) return null;
  const values = series.flatMap((point) => keys.map((key) => Number(point[key]))).filter(Number.isFinite);
  if (includeZero) values.push(0);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const y = (value: number) => top + (1 - (value - min) / range) * height;
  const zeroY = 0 >= min && 0 <= max ? y(0) : null;
  const line = (key: string) =>
    series
      .map((point, index) => {
        const value = Number(point[key]);
        if (!Number.isFinite(value)) return null;
        return `${center(index).toFixed(2)},${y(value).toFixed(2)}`;
      })
      .filter(Boolean)
      .join(" ");

  return (
    <g className="kline-line-panel">
      {zeroY !== null ? <line className="trend-grid-line" x1="0" x2={width} y1={zeroY} y2={zeroY} /> : null}
      {keys.map((key, index) => <polyline key={key} className={`trend-line ${classNames[index]}`} points={line(key)} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />)}
    </g>
  );
}

function VolumeLayer({
  bars,
  volumes,
  max,
  top,
  height,
  center,
  barWidth,
}: {
  bars: KlineBar[];
  volumes: number[];
  max: number;
  top: number;
  height: number;
  center: (index: number) => number;
  barWidth: number;
}) {
  return (
    <g className="kline-volume-layer">
      {bars.map((bar, index) => {
        const barHeight = (volumes[index] / max) * height;
        return (
          <rect
            key={`vol-${bar.date}-${index}`}
            className={klineDirectionClass(bar.close, bar.open)}
            x={center(index) - barWidth / 2}
            y={top + (height - barHeight)}
            width={barWidth}
            height={Math.max(0.5, barHeight)}
            fill="currentColor"
          />
        );
      })}
    </g>
  );
}

function computeDmaLines(bars: KlineBar[]): SeriesPoint[] {
  const closes = bars.map((bar) => bar.close);
  const ma10 = movingAverage(closes, 10);
  const ma50 = movingAverage(closes, 50);
  const ddd = closes.map((_, index) => valueOrNaN(ma10[index]) - valueOrNaN(ma50[index]));
  const ama = movingAverage(ddd.map((value) => (Number.isFinite(value) ? value : 0)), 10);
  return bars.map((bar, index) => ({ date: bar.date, ddd: ddd[index], ama: valueOrNaN(ama[index]) }));
}

function computeMtmLines(bars: KlineBar[]): SeriesPoint[] {
  const closes = bars.map((bar) => bar.close);
  const mtm = closes.map((close, index) => index >= 12 ? close - closes[index - 12] : NaN);
  const mamtm = movingAverage(mtm.map((value) => (Number.isFinite(value) ? value : 0)), 6);
  return bars.map((bar, index) => ({ date: bar.date, mtm: mtm[index], mamtm: valueOrNaN(mamtm[index]) }));
}

function valueOrNaN(value: number | null | undefined): number {
  return value == null ? NaN : value;
}

function buildTicks(min: number, max: number, count: number): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || count <= 1) return [];
  return Array.from({ length: count }, (_, index) => min + ((max - min) * index) / (count - 1)).reverse();
}


function formatSignedPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "--";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function periodLabel(period: KlinePeriod): string {
  return KLINE_PERIODS.find((item) => item.key === period)?.label || period;
}
