import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObserveResult, TrendIndicatorPoint } from "../../types";

function buildSeries(length = 2_000): TrendIndicatorPoint[] {
  const start = Date.UTC(2020, 0, 1);
  return Array.from({ length }, (_, index) => {
    const close = 10 + index * 0.01 + Math.sin(index / 9);
    return {
      date: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      open: close - 0.1, high: close + 0.5, low: close - 0.5, close,
      volume: 1_000_000 + index * 100,
      volume_price_heat: 50, accumulation_strength: 50, accumulation_index: 0,
      trend_heat: 50, rebound_signal: 50,
    };
  });
}

describe("observation interaction computation", () => {
  let renderer: ReactTestRenderer | undefined;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    vi.stubGlobal("document", {
      addEventListener: () => undefined, removeEventListener: () => undefined,
      documentElement: { classList: { add: vi.fn(), remove: vi.fn() } },
    });
  });

  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it("changes the viewport without rereading the complete input history", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    let reads = 0;
    const series = buildSeries().map((point) => ({ ...point, get close() { reads += 1; return point.close; } }));
    await act(async () => { renderer = create(<TrendCharts series={series} />); });
    reads = 0;

    await act(async () => renderer!.root.findByProps({ "aria-label": "放大K线" }).props.onClick());

    expect(renderer!.root.findAllByProps({ className: "kline-body" }).length).toBeLessThan(96);
    expect(reads).toBe(0);
  });

  it("shows a crosshair without recalculating indicators over the complete history", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    await act(async () => { renderer = create(<TrendCharts series={buildSeries()} />); });
    const chart = renderer!.root.find((node) => typeof node.type === "function" && Array.isArray(node.props.allBars));
    let reads = 0;
    for (const bar of chart.props.allBars) {
      const close = bar.close;
      Object.defineProperty(bar, "close", { enumerable: true, get: () => { reads += 1; return close; } });
    }
    const target = {
      getBoundingClientRect: () => ({ left: 0, width: 1180 }),
      setPointerCapture: () => undefined,
      hasPointerCapture: () => true,
      releasePointerCapture: () => undefined,
    };
    const pointer = { pointerId: 1, clientX: 200, clientY: 100, currentTarget: target, preventDefault: () => undefined };
    const svg = renderer!.root.find((node) => node.type === "svg" && typeof node.props.onPointerDown === "function");

    await act(async () => { svg.props.onPointerDown(pointer); svg.props.onPointerUp(pointer); });

    expect(renderer!.root.findAllByProps({ className: "kline-inspector" })).toHaveLength(1);
    // The 96 visible candles may be read again; the 2,000 historical candles must not be.
    expect(reads).toBeLessThan(1_000);
  });

  it("tracks mouse inspection across both axes and pins a candle until cleared", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    await act(async () => { renderer = create(<TrendCharts series={buildSeries(80)} />); });
    const root = renderer!.root;
    const svg = root.findByProps({ className: "kline-plot kline-market-plot" });
    const target = {
      getBoundingClientRect: () => ({ left: 0, width: 1180 }),
      setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
    };
    const event = { pointerId: 1, pointerType: "mouse", clientX: 10, clientY: 0, currentTarget: target, preventDefault: vi.fn() };
    await act(async () => svg.props.onPointerMove(event));
    const tooltip = () => root.findByProps({ role: "tooltip" });
    expect(tooltip().findAllByType("span")[0].children.join("")).toContain("2020-01-01");
    expect(root.findAllByProps({ className: "kline-inspector-line" })).toHaveLength(2);
    expect(root.findByProps({ "aria-label": "均线" }).findByProps({ className: "ma-5" }).children.join("")).toBe("MA5 —");
    await act(async () => svg.props.onPointerLeave());
    expect(root.findAllByProps({ role: "tooltip" })).toHaveLength(0);
    await act(async () => { svg.props.onPointerDown(event); svg.props.onPointerUp(event); });
    await act(async () => svg.props.onPointerMove({ ...event, clientX: 1150 }));
    expect(tooltip().findAllByType("span")[0].children.join("")).toContain("2020-01-01");
    await act(async () => svg.props.onKeyDown({ key: "ArrowRight", preventDefault: vi.fn() }));
    expect(tooltip().findAllByType("span")[0].children.join("")).toContain("2020-01-02");
    await act(async () => svg.props.onKeyDown({ key: "Escape", stopPropagation: vi.fn() }));
    expect(root.findAllByProps({ role: "tooltip" })).toHaveLength(0);
  });

  it("relabels the legend and clears the selected candle on a period change", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    await act(async () => { renderer = create(<TrendCharts series={buildSeries(100)} />); });
    const root = renderer!.root;
    const plot = root.findByProps({ className: "kline-plot kline-market-plot" });
    await act(async () => plot.props.onKeyDown({ key: "Home", preventDefault: vi.fn() }));
    expect(root.findByProps({ role: "tooltip" })).toBeTruthy();
    await act(async () => root.findByProps({ role: "tab", children: "周K" }).props.onClick());
    expect(root.findAllByProps({ role: "tooltip" })).toHaveLength(0);
    expect(root.findByProps({ "aria-label": "均线" }).findAllByType("span")[0].children.join("")).toContain("周K");
    expect(root.findAllByProps({ className: "kline-body" }).length).toBeLessThan(20);
  });

  it("retains sub-cent HK quotes in the chart and inspected prices", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    const series = buildSeries(5).map(point => ({ ...point, open: 0.004, high: 0.006, low: 0.003, close: 0.005 }));
    await act(async () => { renderer = create(<TrendCharts series={series} market="hk" />); });
    const root = renderer!.root;
    expect(root.findByProps({ className: "kline-last-price kline-flat" }).findByType("text").children).toEqual(["0.005"]);
    const plot = root.findByProps({ className: "kline-plot kline-market-plot" });
    await act(async () => plot.props.onKeyDown({ key: "End", preventDefault: vi.fn() }));
    expect(root.findByProps({ role: "tooltip" }).findAllByType("span").map(span => span.children.join(""))).toContain("收 0.005");
  });

  it("shows an actionable empty state without inactive controls for partial daily data", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    const series = buildSeries(2);
    series[1].open = undefined;
    await act(async () => { renderer = create(<TrendCharts series={series} />); });
    expect(renderer!.root.findByProps({ role: "status" }).findByType("span").children.join("")).toContain("完整日 K 1 条");
    expect(renderer!.root.findAllByType("button")).toHaveLength(0);
  });

  it("fits grid, candles and labels to the measured plot after resizing the desk", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    let resize!: (entries: { contentRect: { width: number; height: number } }[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: typeof resize) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    await act(async () => {
      renderer = create(<TrendCharts series={buildSeries(100)} />, { createNodeMock: () => ({}) });
    });
    const root = renderer!.root;
    for (const width of [820, 320]) {
      await act(async () => resize([{ contentRect: { width, height: 480 } }]));
      const plot = root.findByProps({ className: "kline-plot kline-market-plot" });
      expect(plot.props.viewBox).toBe(`0 0 ${width} 480`);
      const last = plot.findAllByProps({ className: "kline-body" }).at(-1)!;
      const price = plot.find(node => node.type === "g" && node.props.className?.startsWith("kline-last-price ")).findByType("rect");
      expect(last.props.x + last.props.width).toBeLessThan(price.props.x);
      expect(price.props.x + price.props.width).toBe(width - 8);
      expect(plot.findAllByProps({ className: "kline-grid-line" }).some(line => line.props.x1 === line.props.x2)).toBe(true);
    }
    await act(async () => renderer!.update(<TrendCharts series={[]} />));
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("keeps the active period through fullscreen fallback and releases the scroll lock on exit", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    await act(async () => {
      renderer = create(<TrendCharts series={buildSeries(80)} />, { createNodeMock: () => ({}) });
    });
    const root = renderer!.root;
    await act(async () => root.findByProps({ role: "tab", children: "周K" }).props.onClick());
    await act(async () => root.findByProps({ "aria-label": "全屏" }).props.onClick());
    expect(root.findByProps({ "aria-label": "退出全屏" }).props["aria-pressed"]).toBe(true);
    expect(document.documentElement.classList.add).toHaveBeenCalledWith("kline-mobile-fullscreen");
    expect(document.documentElement.classList.add).toHaveBeenCalledWith("observe-chart-fullscreen");
    await act(async () => root.findByProps({ "aria-label": "退出全屏" }).props.onClick());
    expect(document.documentElement.classList.remove).toHaveBeenCalledWith("kline-mobile-fullscreen");
    expect(document.documentElement.classList.remove).toHaveBeenCalledWith("observe-chart-fullscreen");
    expect(root.findByProps({ role: "tab", children: "周K" }).props["aria-selected"]).toBe(true);
  });

  it("refreshes prices and indicators when a new history snapshot arrives", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    const series = buildSeries();
    await act(async () => { renderer = create(<TrendCharts series={series} />); });
    const updated = [...series.slice(0, -1), { ...series.at(-1)!, open: 87, high: 89, low: 86, close: 88 }];

    await act(async () => renderer!.update(<TrendCharts series={updated} />));

    const priceGroup = renderer!.root.find((node) => node.type === "g" && String(node.props.className).startsWith("kline-last-price "));
    const price = priceGroup.findByType("text");
    expect(price.children.join("")).toContain("88.00");
  });

  it("opens professional details without rerunning full-history quantitative analysis", async () => {
    const { ObserveResultView } = await import("../panels/ObservePanel");
    let reads = 0;
    const series = buildSeries().map((point) => ({ ...point, get close() { reads += 1; return point.close; } }));
    const stock = { code: "600519.SH", name: "贵州茅台", industry: "白酒", price: 30 };
    const result: ObserveResult = {
      source: "tdx", stock,
      trend: { stock, signal: { code: stock.code, date: "2026-10-30", close: 30, k: 50, d: 50, j: 50 }, series },
    };
    await act(async () => { renderer = create(<ObserveResultView result={result} mobileRuntime />); });
    reads = 0;

    await act(async () => renderer!.root.findByProps({ className: "observe-detail-disclosure" }).props.onToggle({ currentTarget: { open: true } }));

    expect(renderer!.root.findByProps({ className: "observe-detail-disclosure" }).props.open).toBe(true);
    expect(reads).toBeLessThan(20);
  });
});

describe("mobile chart instrument toolbar", () => {
  it("groups period and chart actions inside one instrument rail", async () => {
    const { TrendCharts } = await import("./ObserveCharts");
    const markup = renderToStaticMarkup(<TrendCharts series={buildSeries(120)} />);
    const toolbarIndex = markup.indexOf('class="kline-instrument-toolbar"');
    const periodsIndex = markup.indexOf('class="kline-period-tabs"', toolbarIndex);
    const actionsIndex = markup.indexOf('class="kline-nav"', periodsIndex);
    const toolbarEnd = markup.indexOf('</div>', actionsIndex);

    expect(toolbarIndex).toBeGreaterThanOrEqual(0);
    expect(periodsIndex).toBeGreaterThan(toolbarIndex);
    expect(actionsIndex).toBeGreaterThan(periodsIndex);
    expect(toolbarEnd).toBeGreaterThan(actionsIndex);
    expect(markup).toContain('aria-label="K线周期"');
    expect(markup).toContain('aria-label="K线视图工具"');
    expect(markup).toContain('aria-label="放大K线"');
    expect(markup).toContain('aria-label="缩小K线"');
    expect(markup).toContain('aria-label="回到最新K线"');
    expect(markup).toMatch(/aria-label="(?:全屏|横屏全屏)"/);
  });
});
