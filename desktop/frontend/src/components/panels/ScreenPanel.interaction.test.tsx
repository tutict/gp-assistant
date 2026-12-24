import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FilterCriteria } from "../FilterBar";
import type { AdaptiveScreenRequest } from "../../types";

const { postJsonMock, getTauriListenMock } = vi.hoisted(() => ({
  postJsonMock: vi.fn(),
  getTauriListenMock: vi.fn(),
}));

vi.mock("../../lib/tauri", () => ({
  postJson: postJsonMock,
  getTauriListen: getTauriListenMock,
}));

import { ScreenPanel, resetScreenRefreshForTests, screenRefreshTradingDay } from "./ScreenPanel";
import { CriteriaFields } from "../CriteriaFields";

const criteria: FilterCriteria = {
  includeSt: false,
  requireInstitutionBuyRatio: false,
  minRoe: "",
  maxPe: "",
  maxPb: "",
  minMcap: "",
  industry: "",
  marketScope: "",
  resultLimit: 10,
  sortBy: "score",
  sortDir: "desc",
  scoreProfile: "quality",
};

const restrictiveCriteria: FilterCriteria = {
  ...criteria,
  requireInstitutionBuyRatio: true,
  minRoe: "15",
  maxPe: "30",
  industry: "传媒",
  marketScope: "北交所",
  sortBy: "roe",
  sortDir: "asc",
};

function runButton(renderer: ReactTestRenderer) {
  return renderer.root.find(
    (node) => node.type === "button" && node.props.className === "run-btn",
  );
}

function textContent(renderer: ReactTestRenderer): string {
  return renderer.root
    .findAll((node) => typeof node.children[0] === "string")
    .flatMap((node) => node.children)
    .filter((child): child is string => typeof child === "string")
    .join(" ");
}

function expectNoCustomFilters(criteriaPayload: Record<string, unknown>) {
  for (const field of [
    "industry",
    "market_scope",
    "min_roe",
    "max_pe",
    "min_deducted_net_profit_billion",
    "min_deducted_net_profit_growth_rate",
  ]) {
    expect(criteriaPayload).not.toHaveProperty(field);
  }
  expect(criteriaPayload.include_st).toBe(false);
  expect(criteriaPayload.require_institution_buy_ratio_gt_sell_ratio).toBe(false);
}

async function renderPanel(
  onCriteriaChange: (criteria: FilterCriteria) => void = () => undefined,
  panelCriteria: FilterCriteria = criteria,
  onRunBacktest?: (screenSpec?: AdaptiveScreenRequest, criteriaSnapshot?: FilterCriteria) => void,
  market?: "cn" | "hk",
) {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <ScreenPanel
        criteria={panelCriteria}
        onCriteriaChange={onCriteriaChange}
        watchlist={[]}
        onWatchlistChange={() => undefined}
        onRunBacktest={onRunBacktest}
        market={market}
      />,
    );
  });
  return renderer;
}

describe("ScreenPanel adaptive states", () => {
  it("prepares missing HK trend history without retrying the A-share route", async () => {
    postJsonMock.mockRejectedValueOnce(new Error(JSON.stringify({ code: "LOCAL_DATA_MISSING", operation: "hk_trend_screen", action: "refresh", missing: [] })))
      .mockResolvedValueOnce({ market: "hk", total: 100, returned: 0, items: [], notes: [], data_metadata: { data_policy: "refresh", history_as_of: "20261106" } });
    const renderer = await renderPanel(undefined, criteria, undefined, "hk");
    await act(async () => { renderer.root.findAllByProps({ role: "tab" }).find((node) => node.children.includes("趋势选股"))!.props.onClick(); });
    await act(async () => { await runButton(renderer).props.onClick(); });
    expect(postJsonMock.mock.calls.map(([url]) => url)).toEqual(["/api/trend-screen", "/api/trend-screen"]);
    expect(postJsonMock.mock.calls[1][1]).toMatchObject({ market: "hk", data_policy: "refresh" });
    expect(textContent(renderer)).not.toContain("查询失败");
    await act(async () => renderer.unmount());
  });
  beforeEach(() => {
    resetScreenRefreshForTests();
  });
  it("uses the latest trading date for the once-per-day refresh key", () => {
    expect(screenRefreshTradingDay(null, new Date(2026, 9, 11, 18, 0))).toBe("20261009");
    expect(screenRefreshTradingDay({ current_trade_date: "20261008" }, new Date(2026, 9, 11, 18, 0))).toBe("20261008");
  });
  it("tells the user to refresh before screening when market data is unavailable", async () => {
    const renderer = await renderPanel();
    expect(textContent(renderer)).toContain("点击运行查看当前模式的全市场筛选结果");
    await act(async () => { renderer.unmount(); });
    let blocked!: ReactTestRenderer;
    await act(async () => {
      blocked = create(
        <ScreenPanel
          criteria={criteria}
          onCriteriaChange={() => undefined}
          watchlist={[]}
          onWatchlistChange={() => undefined}
          marketStatus={null}
        />,
      );
    });
    expect(textContent(blocked)).toContain("行情还没准备好");
    expect(textContent(blocked)).toContain("待检查或待同步");
    expect(textContent(blocked)).not.toContain("点击运行查看当前模式的全市场筛选结果");
    await act(async () => { blocked.unmount(); });
  });

  it("applies mobile criteria only on Apply and discards cancelled drafts", async () => {
    Object.assign(window, {matchMedia: vi.fn(()=>({matches:true,addEventListener:vi.fn(),removeEventListener:vi.fn()}))});
    vi.stubGlobal("document", {activeElement:null,addEventListener:vi.fn(),removeEventListener:vi.fn()});
    const change = vi.fn();
    const renderer = await renderPanel(change);
    const button = (label: string) => renderer.root.find(node=>node.type === "button" && node.children.includes(label));
    await act(async()=>button("自定义选股").props.onClick());
    await act(async()=>button("筛选条件").props.onClick());
    await act(async()=>renderer.root.findByType(CriteriaFields).props.onChange({...criteria,maxPe:"25"}));
    expect(change).not.toHaveBeenCalled();
    await act(async()=>button("取消").props.onClick());
    await act(async()=>button("筛选条件").props.onClick());
    expect(renderer.root.findByType(CriteriaFields).props.criteria.maxPe).toBe(criteria.maxPe);
    await act(async()=>renderer.root.findByType(CriteriaFields).props.onChange({...criteria,maxPe:"35"}));
    expect(postJsonMock).not.toHaveBeenCalled();
    await act(async()=>button("应用并筛选").props.onClick());
    expect(change).toHaveBeenCalledWith(expect.objectContaining({maxPe:"35"}));
    expect(postJsonMock).toHaveBeenCalledTimes(1);
    expect(postJsonMock).toHaveBeenCalledWith(
      "/api/custom-screen",
      expect.objectContaining({ criteria: expect.objectContaining({ max_pe: 35 }) }),
    );
    await act(async()=>renderer.unmount());
  });
  beforeEach(() => {
    vi.stubGlobal("window", { location: { href: "http://localhost/" } });
    getTauriListenMock.mockReturnValue(undefined);
  });

  afterEach(() => {
    postJsonMock.mockReset();
    getTauriListenMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("shows adaptive loading immediately and sends the complete swing request", async () => {
    let resolveRequest: (value: unknown) => void = () => undefined;
    postJsonMock.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );
    const renderer = await renderPanel();

    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(runButton(renderer).props.disabled).toBe(true);
    expect(
      renderer.root.findAll(
        (node) =>
          typeof node.props.className === "string" &&
          node.props.className.includes("panel-feedback-loading"),
      ),
    ).toHaveLength(1);
    expect(postJsonMock).toHaveBeenCalledWith(
      "/api/screen",
      expect.objectContaining({
        mode: "auto",
        horizon: "swing_10_30d",
        primary_limit: 10,
        exploration_limit: 10,
        run_id: expect.any(String),
      }),
    );

    await act(async () => {
      resolveRequest({ total: 0, returned: 0, items: [], groups: [] });
      await Promise.resolve();
    });
    expect(runButton(renderer).props.disabled).toBe(false);
  });

  it("runs adaptive screening with isolated full-universe criteria", async () => {
    postJsonMock.mockResolvedValue({ total: 0, returned: 0, items: [], groups: [] });
    const renderer = await renderPanel(undefined, restrictiveCriteria);

    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock).toHaveBeenCalledWith("/api/screen", expect.any(Object));
    expectNoCustomFilters(postJsonMock.mock.calls[0][1].criteria);
  });

  it("sends HK market scope with HK screening requests", async () => {
    postJsonMock.mockResolvedValue({ total: 0, returned: 0, items: [], groups: [] });
    const renderer = await renderPanel(undefined, criteria, undefined, "hk");

    await act(async () => { await runButton(renderer).props.onClick(); });

    expect(postJsonMock).toHaveBeenCalledWith("/api/screen", expect.objectContaining({ market: "hk" }));
    await act(async () => renderer.unmount());
  });

  it("refreshes HK quotes from the screening toolbar and reruns screening", async () => {
    postJsonMock
      .mockResolvedValueOnce({ security_count: 2756 })
      .mockResolvedValueOnce({ total: 0, returned: 0, items: [], groups: [] });
    const renderer = await renderPanel(undefined, criteria, undefined, "hk");
    const refresh = renderer.root.find(
      (node) => node.type === "button" && node.props.className?.includes("hk-screen-refresh"),
    );

    await act(async () => { await refresh.props.onClick(); });

    expect(postJsonMock).toHaveBeenNthCalledWith(1, "/api/hk/refresh");
    expect(postJsonMock).toHaveBeenNthCalledWith(2, "/api/screen", expect.objectContaining({ market: "hk" }));
  });

  it("does not render fixed adaptive mode and horizon controls", async () => {
    const renderer = await renderPanel();

    expect(renderer.root.findAll((node) => node.props.id === "adaptiveMode")).toHaveLength(0);
    expect(renderer.root.findAll((node) => node.props.className === "adaptive-horizon")).toHaveLength(0);
    expect(renderer.root.findAll((node) => node.children.includes("高级过滤"))).toHaveLength(0);
    expect(renderer.root.findAll((node) => node.props.id === "adaptiveScreen-industry")).toHaveLength(0);
  });

  it("uses segmented sorting and chip toggles only for custom-screen criteria interactions", async () => {
    const onCriteriaChange = vi.fn();
    const renderer = await renderPanel(onCriteriaChange);
    const customTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("自定义选股"),
    );

    await act(async () => {
      customTab.props.onClick();
    });

    const sortGroup = renderer.root.find(
      (node) => node.props.role === "group" && node.props["aria-labelledby"] === "customScreen-sortDir-label",
    );
    const ascending = sortGroup.findAllByType("button").find((node) => node.children.includes("升序"));
    const includeSt = renderer.root.findAll(
      (node) => node.type === "input" && node.props.type === "checkbox",
    )[0];

    expect(renderer.root.findAll((node) => node.props.id === "customScreen-sortDir")).toHaveLength(0);
    expect(ascending?.props["aria-pressed"]).toBe(false);

    await act(async () => {
      ascending?.props.onClick();
    });
    expect(onCriteriaChange).toHaveBeenCalledWith(expect.objectContaining({ sortDir: "asc" }));

    await act(async () => {
      includeSt.props.onChange({ target: { checked: true } });
    });
    expect(onCriteriaChange).toHaveBeenCalledWith(expect.objectContaining({ includeSt: true }));
  });

  it("runs custom screening with independent industry and market-scope filters", async () => {
    postJsonMock.mockResolvedValue({ total: 0, returned: 0, items: [], groups: [] });
    const renderer = await renderPanel(undefined, {
      ...criteria,
      industry: "影视院线",
      marketScope: "北交所",
    });
    const customTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("自定义选股"),
    );

    await act(async () => {
      customTab.props.onClick();
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock).toHaveBeenCalledWith(
      "/api/custom-screen",
      expect.objectContaining({
        criteria: expect.objectContaining({
          industry: "影视院线",
          market_scope: "北交所",
          min_deducted_net_profit_billion: 0,
          min_deducted_net_profit_growth_rate: 10,
        }),
      }),
    );
  });

  it("carries custom-screen industry and market scope into the current-condition backtest", async () => {
    postJsonMock.mockResolvedValue({
      total: 1,
      returned: 1,
      items: [{
        stock: { code: "000001.SZ", name: "行业样本", industry: "影视院线", price: 10 },
        score: 12,
        reasons: [],
      }],
      groups: [],
    });
    const onRunBacktest = vi.fn();
    const renderer = await renderPanel(undefined, {
      ...criteria,
      industry: "影视院线",
      marketScope: "北交所",
    }, onRunBacktest);
    const customTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("自定义选股"),
    );

    await act(async () => { customTab.props.onClick(); });
    await act(async () => { await runButton(renderer).props.onClick(); });
    const backtestButton = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("回测"),
    );
    await act(async () => { backtestButton.props.onClick(); });

    expect(onRunBacktest).toHaveBeenCalledWith(undefined, expect.objectContaining({
      industry: "影视院线",
      marketScope: "北交所",
    }));
  });

  it("does not render a completed request after switching to another tab", async () => {
    let resolveRequest: (value: unknown) => void = () => undefined;
    postJsonMock.mockReturnValue(new Promise((resolve) => {
      resolveRequest = resolve;
    }));
    const renderer = await renderPanel();
    const customTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("自定义选股"),
    );
    const adaptiveTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("智能选股"),
    );

    await act(async () => {
      customTab.props.onClick();
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    await act(async () => {
      adaptiveTab.props.onClick();
    });
    await act(async () => {
      resolveRequest({ total: 0, returned: 0, items: [], groups: [] });
      await Promise.resolve();
    });

    expect(textContent(renderer)).not.toContain("暂无匹配股票");
    expect(textContent(renderer)).toContain("点击运行查看当前模式的全市场筛选结果");
    expect(runButton(renderer).props.disabled).toBe(false);

    await act(async () => {
      customTab.props.onClick();
    });
    expect(textContent(renderer)).toContain("暂无匹配股票");
    expect(customTab.props["aria-selected"]).toBe(true);
  });

  it("ignores a second run click while the current screening request is active", async () => {
    let resolveRequest: (value: unknown) => void = () => undefined;
    postJsonMock.mockReturnValue(new Promise((resolve) => {
      resolveRequest = resolve;
    }));
    const renderer = await renderPanel();

    await act(async () => {
      runButton(renderer).props.onClick();
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(postJsonMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRequest({ total: 0, returned: 0, items: [], groups: [] });
      await Promise.resolve();
    });
  });

  it("allows starting a different mode while another mode's screening request is still in flight", async () => {
    let resolveCustom: (value: unknown) => void = () => undefined;
    let resolveAdaptive: (value: unknown) => void = () => undefined;
    postJsonMock
      .mockReturnValueOnce(new Promise((resolve) => { resolveCustom = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveAdaptive = resolve; }));
    const renderer = await renderPanel();
    const customTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("自定义选股"),
    );
    const adaptiveTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("智能选股"),
    );

    await act(async () => {
      customTab.props.onClick();
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(postJsonMock).toHaveBeenCalledTimes(1);
    expect(postJsonMock.mock.calls[0][0]).toBe("/api/custom-screen");

    await act(async () => {
      adaptiveTab.props.onClick();
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(postJsonMock).toHaveBeenCalledTimes(2);
    expect(postJsonMock.mock.calls[1][0]).toBe("/api/screen");

    await act(async () => {
      resolveAdaptive({
        total: 1,
        returned: 1,
        items: [{ stock: { code: "600519.SH", name: "智能样本", price: 20 }, score: 9, reasons: [] }],
        groups: [],
      });
      resolveCustom({
        total: 1,
        returned: 1,
        items: [{ stock: { code: "000001.SZ", name: "自定义样本", price: 10 }, score: 8, reasons: [] }],
        groups: [],
      });
      await Promise.resolve();
    });

    expect(textContent(renderer)).toContain("智能样本");
    await act(async () => {
      customTab.props.onClick();
    });
    expect(textContent(renderer)).toContain("自定义样本");
  });

  it("restores each mode result and shows its fixed description", async () => {
    postJsonMock.mockResolvedValueOnce({
      total: 1,
      returned: 1,
      items: [{ stock: { code: "000001.SZ", name: "自定义样本", price: 10 }, score: 8, reasons: [] }],
      groups: [],
    }).mockResolvedValueOnce({
      total: 1,
      returned: 1,
      items: [{ stock: { code: "600519.SH", name: "智能样本", price: 20 }, score: 9, reasons: [] }],
      groups: [],
    });
    const renderer = await renderPanel();
    const customTab = renderer.root.find((node) => node.type === "button" && node.children.includes("自定义选股"));
    const adaptiveTab = renderer.root.find((node) => node.type === "button" && node.children.includes("智能选股"));
    const conceptTab = renderer.root.find((node) => node.type === "button" && node.children.includes("概念分组"));
    const boardTab = renderer.root.find((node) => node.type === "button" && node.children.includes("板块分组"));
    const trendTab = renderer.root.find((node) => node.type === "button" && node.children.includes("趋势选股"));

    await act(async () => { customTab.props.onClick(); });
    await act(async () => { await runButton(renderer).props.onClick(); });
    expect(textContent(renderer)).toContain("自定义样本");

    await act(async () => { adaptiveTab.props.onClick(); });
    expect(textContent(renderer)).not.toContain("自定义样本");
    expect(textContent(renderer)).toContain("全市场综合评分选股");
    await act(async () => { await runButton(renderer).props.onClick(); });
    expect(textContent(renderer)).toContain("智能样本");

    await act(async () => { customTab.props.onClick(); });
    expect(textContent(renderer)).toContain("自定义样本");
    expect(textContent(renderer)).not.toContain("智能样本");

    await act(async () => { conceptTab.props.onClick(); });
    expect(textContent(renderer)).toContain("概念分组筛选");
    await act(async () => { boardTab.props.onClick(); });
    expect(textContent(renderer)).toContain("板块分组筛选");
    await act(async () => { trendTab.props.onClick(); });
    expect(textContent(renderer)).not.toContain("在指定日期区间里看趋势强度");
  });

  it("requests ten stocks per concept group while retaining the five-stock group threshold", async () => {
    postJsonMock.mockResolvedValue({ total: 0, returned: 0, groups: [] });
    const renderer = await renderPanel(undefined, restrictiveCriteria);
    const conceptTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("概念分组"),
    );

    await act(async () => {
      conceptTab.props.onClick();
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock).toHaveBeenCalledWith(
      "/api/sector-screen",
      expect.objectContaining({
        group_by: "concept",
        per_sector_limit: 10,
        min_sector_candidates: 5,
      }),
    );
    expectNoCustomFilters(postJsonMock.mock.calls[0][1].criteria);
  });

  it.each([
    ["板块分组", "/api/sector-screen"],
    ["趋势选股", "/api/trend-screen"],
  ])("keeps %s independent from custom-screen filters", async (tabLabel, endpoint) => {
    postJsonMock.mockResolvedValue({ total: 0, returned: 0, items: [], groups: [] });
    const renderer = await renderPanel(undefined, restrictiveCriteria);
    const tab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes(tabLabel),
    );

    await act(async () => {
      tab.props.onClick();
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock).toHaveBeenCalledWith(endpoint, expect.any(Object));
    expectNoCustomFilters(postJsonMock.mock.calls[0][1].criteria);
  });

  it("passes the originating non-custom tab criteria into backtest navigation", async () => {
    postJsonMock.mockResolvedValue({
      total: 1,
      returned: 1,
      items: [{
        stock: { code: "000001.SZ", name: "行业样本", industry: "银行Ⅱ", price: 10 },
        score: 12,
        reasons: [],
      }],
      groups: [],
    });
    const onRunBacktest = vi.fn();
    const renderer = await renderPanel(undefined, restrictiveCriteria, onRunBacktest);
    const trendTab = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("趋势选股"),
    );

    await act(async () => {
      trendTab.props.onClick();
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
    });
    const backtestButton = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("回测"),
    );
    await act(async () => {
      backtestButton.props.onClick();
    });

    expect(onRunBacktest).toHaveBeenCalledWith(undefined, expect.objectContaining({
      industry: "",
      marketScope: "",
      minRoe: "",
    }));
  });

  it.each([
    "网络请求失败",
    "市场状态/历史数据不足：候选日线覆盖率低于 60%",
  ])("renders request and data-insufficient errors: %s", async (message) => {
    postJsonMock.mockRejectedValueOnce(new Error(message));
    if (message.includes("历史数据不足")) {
      postJsonMock.mockResolvedValueOnce({ refreshed: true });
      postJsonMock.mockRejectedValueOnce(new Error(message));
    }
    const renderer = await renderPanel();

    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(renderer.root.findAll((node) => node.props.role === "alert")).toHaveLength(1);
    expect(textContent(renderer)).toContain(message);
    expect(runButton(renderer).props.disabled).toBe(false);
  });
  it("prepares market data before retrying intelligent screening", async () => {
    postJsonMock
      .mockRejectedValueOnce(new Error("市场状态数据不足：自动模式的全市场上涨家数覆盖率不足60%"))
      .mockResolvedValueOnce({ refreshed: true })
      .mockResolvedValueOnce({ total: 1, returned: 1, items: [], groups: [] });
    const renderer = await renderPanel();

    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock.mock.calls[0][0]).toBe("/api/screen");
    expect(postJsonMock.mock.calls[0][1]).toEqual(expect.objectContaining({ data_policy: "cache_only" }));
    expect(postJsonMock.mock.calls[1][0]).toBe("/api/data-sources/refresh-universe");
    expect(postJsonMock.mock.calls[2][0]).toBe("/api/screen");
    expect(postJsonMock.mock.calls[2][1]).toEqual(expect.objectContaining({ data_policy: "refresh" }));
  });

  it("lets trend screening refill missing history on the run action", async () => {
    postJsonMock
      .mockRejectedValueOnce(new Error("本地数据不足（8 项）：日线 1/45"))
      .mockResolvedValueOnce({ total: 0, returned: 0, items: [], groups: [] });
    const renderer = await renderPanel();
    const trendTab = renderer.root.find((node) => node.type === "button" && node.children.includes("趋势选股"));

    await act(async () => { trendTab.props.onClick(); });
    await act(async () => { await runButton(renderer).props.onClick(); });

    expect(postJsonMock.mock.calls[0][0]).toBe("/api/trend-screen");
    expect(postJsonMock.mock.calls[0][1]).toEqual(expect.objectContaining({ data_policy: "cache_only" }));
    expect(postJsonMock.mock.calls[1][0]).toBe("/api/trend-screen");
    expect(postJsonMock.mock.calls[1][1]).toEqual(expect.objectContaining({ data_policy: "refresh" }));
  });

  it("keeps screening local when data is unavailable so refresh stays in the toolbar", async () => {
    postJsonMock.mockResolvedValue({ items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<ScreenPanel criteria={criteria} onCriteriaChange={() => undefined} watchlist={[]} onWatchlistChange={() => undefined} marketStatus={null} />);
    });
    expect(runButton(renderer).children).toContain("运行筛选");
    expect(renderer.root.findAll(node => node.type === "select" && node.props["aria-label"] === "筛选数据模式")).toHaveLength(0);
    await act(async () => { runButton(renderer).props.onClick(); await Promise.resolve(); });
    expect(postJsonMock).toHaveBeenLastCalledWith("/api/screen", expect.objectContaining({ data_policy: "cache_only" }));
    await act(async () => renderer.unmount());
  });

});
