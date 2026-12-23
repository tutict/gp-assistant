import type { ReactElement } from "react";
import { WorkspaceProvider } from "../../hooks/useWorkspace";
import { workspaceTestHarness } from "../../test/workspace";
let workspaceTest = workspaceTestHarness();
function create(element: ReactElement) {
  const store = workspaceTest.store;
  const renderer = createRenderer(<WorkspaceProvider store={store}>{element}</WorkspaceProvider>);
  const update = renderer.update.bind(renderer);
  renderer.update = (next) => update(<WorkspaceProvider store={store}>{next}</WorkspaceProvider>);
  return renderer;
}
import { act, create as createRenderer, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FilterCriteria } from "../FilterBar";
import type { AdaptiveScreenRequest, BacktestResult, WatchlistItem } from "../../types";
import { currentSystemDateInputValue } from "../../lib/format";

const { getJsonMock, postJsonMock } = vi.hoisted(() => ({ getJsonMock: vi.fn(), postJsonMock: vi.fn() }));

vi.mock("../../lib/tauri", () => ({ getJson: getJsonMock, postJson: postJsonMock }));

import { BacktestPanel, BacktestResultView } from "./BacktestPanel";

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

const watchlist: WatchlistItem[] = [{ code: "002432.SZ", name: "九安医疗" }];
const result: BacktestResult = {
  metrics: { total_return: 0.12, num_stocks: 1 },
  equity_curve: [{ date: "2026-07-17", equity: 1.12 }],
  symbols: ["002432.SZ"],
};
const adaptiveScreenSpec: AdaptiveScreenRequest = {
  criteria: {
    include_st: false,
    limit: 80,
    sort_by: "score",
    sort_dir: "desc",
    score_profile: "balanced",
  },
  mode: "auto",
  horizon: "swing_10_30d",
  primary_limit: 10,
  exploration_limit: 10,
  run_id: "run-backtest",
};

function textContent(renderer: ReactTestRenderer): string {
  return renderer.root.findAll((node) => typeof node.children[0] === "string")
    .flatMap((node) => node.children)
    .filter((child): child is string => typeof child === "string")
    .join(" ");
}

function runButton(renderer: ReactTestRenderer) {
  return renderer.root.find((node) => node.props["aria-label"] === "运行回测");
}

describe("BacktestPanel interactions", () => {
  it("starts HK backtests with independent HK conditions instead of restored A-share conditions", async () => {
    workspaceTest.store.dispose();
    workspaceTest = workspaceTestHarness(undefined, {
      "backtest.criteria": { ...criteria, industry: "电池", marketScope: "创业板", requireInstitutionBuyRatio: true },
      "backtest.end": "2026-10-16",
    });
    postJsonMock.mockResolvedValue({ ...result, symbols: ["00700.HK"] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<BacktestPanel market="hk" criteria={{ ...criteria, industry: "电池", marketScope: "创业板" }} watchlist={[{ code: "00700.HK", name: "腾讯控股" }]} marketStatus={{ market: "hk", industry_options: ["半导体", "药品及生物科技"] }} />); });
    expect(renderer.root.findByProps({ id: "btIndustry" }).props.value).toBe("");
    expect(textContent(renderer)).not.toContain("创业板");
    expect(textContent(renderer)).toContain("半导体");
    expect(renderer.root.findByProps({ id: "btEnd" }).props.value).toBe(currentSystemDateInputValue());
    await act(async () => { await runButton(renderer).props.onClick(); });
    const payload = postJsonMock.mock.calls[0][1];
    expect(payload.market).toBe("hk");
    expect(payload.data_policy).toBe("refresh");
    expect(payload.criteria).not.toHaveProperty("market_scope");
    expect(payload.criteria).not.toHaveProperty("industry");
    expect(payload.criteria).not.toHaveProperty("min_deducted_net_profit_growth_rate");
    await act(async () => renderer.unmount());
  });
  it("repairs persisted future and reversed dates before a request is made", async () => {
    const futureYear = Number(currentSystemDateInputValue().slice(0, 4)) + 1;
    workspaceTest.store.dispose();
    workspaceTest = workspaceTestHarness(undefined, {
      "backtest.start": `${futureYear}-01-02`,
      "backtest.end": `${futureYear}-01-01`,
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />); });

    expect(renderer.root.findByProps({ id: "btStart" }).props.value).toBe("2020-01-01");
    expect(renderer.root.findByProps({ id: "btEnd" }).props.value).toBe(currentSystemDateInputValue());
    expect(renderer.root.findByProps({ id: "btEnd" }).props.max).toBe(currentSystemDateInputValue());
    await act(async () => renderer.unmount());
  });

  it("prepares HK history on demand for candidate snapshot backtests", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<BacktestPanel criteria={criteria} watchlist={[{ code: "00700.HK", name: "Tencent" }]} market="hk" />); });
    await act(async () => { await runButton(renderer).props.onClick(); });

    expect(postJsonMock).toHaveBeenCalledWith("/api/backtest", expect.objectContaining({
      market: "hk",
      strategy_mode: "candidate_snapshot",
      data_policy: "refresh",
    }), expect.anything());
    expect(textContent(renderer)).toContain("港股历史覆盖有限");
    const limits = renderer.root.findAllByType("details").find((node) => node.findByType("summary").findAllByProps({ children: "港股历史限制" }).length > 0);
    expect(limits?.props.open).toBeUndefined();
    expect(limits?.findByType("p").children.join("")).toContain("退市证券");
    await act(async () => renderer.unmount());
  });

  it("groups backtest parameters by stock scope, date range, and portfolio settings", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />); });

    expect(renderer.root.findAllByProps({ className: "backtest-parameter-disclosure" })).toHaveLength(0);
    expect(renderer.root.findByProps({ className: "backtest-parameter-panel" }).findByType("h3").children).toContain("回测参数");
    const groups = renderer.root.findByProps({ className: "backtest-parameter-groups" });
    expect(groups.findAllByProps({ className: "criteria-field-group backtest-field-group" })).toHaveLength(3);
    expect(textContent(renderer)).toContain("仅供研究，不构成投资建议。");
    expect(groups.findByProps({ className: "backtest-parameter-boundary workspace-boundary" })).toBeTruthy();
    expect(textContent(renderer)).toContain("股票范围");
    expect(textContent(renderer)).toContain("回测区间");
    expect(textContent(renderer)).toContain("组合设置");
    for (const id of ["btIndustry", "btMarketScope", "btStart", "btEnd", "btTopN", "btRebalance", "btBenchmark", "btStrategyMode", "btCostBps"]) {
      expect(renderer.root.findAll((node) => node.type === "label" && node.props.htmlFor === id)).toHaveLength(1);
    }

    await act(async () => renderer.unmount());
  });

  it("keeps completed results visible and marks edited parameters stale", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />); });
    await act(async () => { await runButton(renderer).props.onClick(); });
    expect(renderer.root.findAllByProps({ className: "backtest-parameter-disclosure" })).toHaveLength(0);
    expect(renderer.root.findByProps({ className: "backtest-parameter-groups" }).props.hidden).toBe(true);
    await act(async () => renderer.root.findByProps({ className: "backtest-parameter-toggle" }).props.onClick());
    expect(renderer.root.findByProps({ className: "backtest-parameter-groups" }).props.hidden).toBe(false);
    await act(async () => renderer.root.findByProps({id:"btCostBps"}).props.onChange({target:{value:"25"}}));
    expect(textContent(renderer)).toContain("参数已修改，结果待更新");
    expect(textContent(renderer)).toContain("重新回测");
    expect(textContent(renderer)).toContain("基点");
    expect(textContent(renderer)).toContain("候选快照");
    expect(textContent(renderer)).toContain("滚动验证");
    expect(textContent(renderer)).not.toContain("bps");
    expect(textContent(renderer)).not.toContain("Walk-forward");
    expect(textContent(renderer)).not.toContain("Snapshot");
    expect(textContent(renderer)).not.toContain("Adaptive swing");
    expect(textContent(renderer)).not.toContain("Mode");
    expect(renderer.root.findByProps({className:"backtest-result"})).toBeTruthy();
    await act(async () => renderer.root.findAllByProps({role:"tab"})[1].props.onClick());
    expect(renderer.root.findAllByProps({role:"tabpanel"}).filter(node=>!node.props.hidden)).toHaveLength(1);
    expect(renderer.root.findAllByProps({role:"tab"})[1].props["aria-selected"]).toBe(true);
    await act(async () => renderer.root.findByProps({ role: "tab", children: "验证明细" }).props.onClick());
    const validation = renderer.root.findByProps({ role: "tabpanel", hidden: false });
    expect(validation.findByProps({ children: "本次回测没有发布门槛或逐折验证数据。" })).toBeTruthy();
    expect(renderer.root.findByProps({ className: "backtest-overview" }).props.hidden).toBe(true);
    await act(async () => renderer.unmount());
  });
  beforeEach(() => {
    workspaceTest = workspaceTestHarness();
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
    });
  });

  afterEach(() => {
    workspaceTest.store.dispose();
    getJsonMock.mockReset();
    postJsonMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("inspects normalized curve values by date with the keyboard and touch, without filling gaps", async () => {
    const curves = {
      ...result,
      equity_curve: [
        { date: "2026-07-15", equity: 200 },
        { date: "2026-07-16", equity: 210 },
        { date: "2026-07-17", equity: 220 },
      ],
      benchmark_curve: [
        { date: "2026-07-15", equity: 50 },
        { date: "2026-07-17", equity: 49 },
      ],
    };
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<BacktestResultView result={curves} watchlist={watchlist} />); });
    const plot = renderer.root.findByProps({ className: "equity-chart-plot" });
    const tooltip = () => plot.findByProps({ role: "tooltip" });
    const press = async (key: string) => {
      await act(async () => plot.props.onKeyDown({ key, preventDefault: vi.fn() }));
    };

    await act(async () => plot.props.onFocus());
    expect(plot.props["aria-describedby"]).toBe(tooltip().props.id);
    expect(tooltip().findByType("strong").children).toContain("2026-07-17");
    expect(tooltip().findAllByType("b").map(node => node.children.join(""))).toEqual(["110.00", "98.00"]);
    await press("ArrowLeft");
    expect(tooltip().findByType("strong").children).toContain("2026-07-16");
    expect(tooltip().findAllByType("b").map(node => node.children.join(""))).toEqual(["105.00", "--"]);
    await press("Home");
    expect(tooltip().findByType("strong").children).toContain("2026-07-15");
    await press("End");
    expect(tooltip().findByType("strong").children).toContain("2026-07-17");
    await press("Escape");
    expect(plot.findAllByProps({ role: "tooltip" })).toHaveLength(0);
    expect(plot.props["aria-describedby"]).toBeUndefined();

    await act(async () => plot.props.onPointerDown({
      clientX: 175,
      currentTarget: { getBoundingClientRect: () => ({ left: 25, width: 300 }) },
    }));
    await act(async () => plot.props.onPointerLeave({ pointerType: "touch" }));
    expect(tooltip().findByType("strong").children).toContain("2026-07-16");
    await act(async () => plot.props.onBlur());
    expect(plot.findAllByProps({ role: "tooltip" })).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("fills missing volatility stock names from stock detail lookup", async () => {
    postJsonMock.mockResolvedValue({
      ...result,
      symbols: ["000600.SZ"],
      volatility_snapshots: [{
        symbol: "000600.SZ",
        date: "2026-08-14",
        close: 8.23,
      }],
    });
    getJsonMock.mockResolvedValue({ code: "000600.SZ", name: "建投能源" });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />);
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(textContent(renderer)).toContain("000600.SZ");
    await act(async () => {
      await Promise.resolve();
    });

    expect(getJsonMock).toHaveBeenCalledWith("/api/stocks/000600.SZ", { timeoutMs: 5000 });
    expect(textContent(renderer)).toContain("建投能源（000600.SZ）");
  });

  it("shows industry and market scope for criteria backtests", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "影视院线", marketScope: "北交所" }}
          watchlist={watchlist}
        />,
      );
    });

    expect(textContent(renderer)).toContain("影视院线 / 北交所");
    expect(textContent(renderer)).toContain("细分行业");
  });

  it("labels broad industry filters without changing their exact filter semantics", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<BacktestPanel criteria={{ ...criteria, industry: "银行" }} watchlist={watchlist} />);
    });

    expect(textContent(renderer)).toContain("大类");
    expect(textContent(renderer)).toContain("不合并");
    expect(textContent(renderer)).toContain("5");
  });

  it("shows the effective adaptive scope instead of persisted custom filters", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "影视院线", marketScope: "北交所" }}
          watchlist={watchlist}
          preferredSource={{ source: "criteria", requestId: 1, adaptiveScreenSpec }}
        />,
      );
    });

    expect(textContent(renderer)).toContain("全部行业 / 全部范围");
    expect(textContent(renderer)).not.toContain("影视院线 / 北交所");
  });

  it("uses the originating tab criteria snapshot instead of global custom filters", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "影视院线", marketScope: "北交所" }}
          watchlist={watchlist}
          preferredSource={{
            source: "criteria",
            requestId: 1,
            criteriaSnapshot: { ...criteria, scoreProfile: "balanced" },
          }}
        />,
      );
    });

    expect(textContent(renderer)).toContain("全部行业 / 全部范围");
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    const payload = postJsonMock.mock.calls[0][1];
    expect(payload.criteria).not.toHaveProperty("industry");
    expect(payload.criteria).not.toHaveProperty("market_scope");
  });

  it("submits the originating custom industry and market scope", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "传媒", marketScope: "沪市A股" }}
          watchlist={watchlist}
          preferredSource={{
            source: "criteria",
            requestId: 1,
            criteriaSnapshot: {
              ...criteria,
              industry: "影视院线",
              marketScope: "北交所",
            },
          }}
        />,
      );
    });

    expect(textContent(renderer)).toContain("影视院线 / 北交所");
    const industrySelect = renderer.root.findByProps({ id: "btIndustry" });
    const marketScopeSelect = renderer.root.findByProps({ id: "btMarketScope" });
    await act(async () => {
      industrySelect.props.onChange({ target: { value: "传媒" } });
      marketScopeSelect.props.onChange({ target: { value: "沪市A股" } });
    });
    expect(textContent(renderer)).toContain("传媒 / 沪市A股");
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock.mock.calls[0][1].criteria).toMatchObject({
      industry: "传媒",
      market_scope: "沪市A股",
    });
  });

  it("preserves the local criteria draft when switching back from watchlist", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "影视院线", marketScope: "北交所" }}
          watchlist={watchlist}
        />,
      );
    });

    await act(async () => {
      renderer.root.findByProps({ id: "btIndustry" }).props.onChange({ target: { value: "传媒" } });
    });
    await act(async () => {
      renderer.root.find((node) => node.type === "button" && node.children.includes("自选股")).props.onClick();
    });
    await act(async () => {
      renderer.root.find((node) => node.type === "button" && node.children.includes("当前条件")).props.onClick();
    });

    expect(textContent(renderer)).toContain("传媒 / 北交所");
  });

  it("does not reapply a consumed route snapshot after parent criteria changes", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "银行", marketScope: "沪市A股" }}
          watchlist={watchlist}
          preferredSource={{
            source: "criteria",
            requestId: 7,
            criteriaSnapshot: { ...criteria, industry: "影视院线", marketScope: "北交所" },
          }}
        />,
      );
    });

    await act(async () => {
      renderer.root.findByProps({ id: "btIndustry" }).props.onChange({ target: { value: "传媒" } });
    });
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={{ ...criteria, industry: "证券", marketScope: "深市A股" }}
          watchlist={watchlist}
          preferredSource={{
            source: "criteria",
            requestId: 7,
            criteriaSnapshot: { ...criteria, industry: "影视院线", marketScope: "北交所" },
          }}
        />,
      );
    });

    expect(textContent(renderer)).toContain("传媒 / 北交所");
    expect(textContent(renderer)).not.toContain("影视院线 / 北交所");
  });

  it("keeps the backtest criteria draft independent from later custom-screen changes", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "影视院线", marketScope: "北交所" }}
          watchlist={watchlist}
        />,
      );
    });

    const industrySelect = renderer.root.findByProps({ id: "btIndustry" });
    await act(async () => {
      industrySelect.props.onChange({ target: { value: "传媒" } });
    });
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={{ ...criteria, industry: "银行", marketScope: "沪市A股" }}
          watchlist={watchlist}
        />,
      );
    });

    expect(textContent(renderer)).toContain("传媒 / 北交所");
    expect(textContent(renderer)).not.toContain("银行 / 沪市A股");
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock.mock.calls[0][1].criteria).toMatchObject({
      industry: "传媒",
      market_scope: "北交所",
    });
  });

  it("clears the adaptive specification when switching to watchlist", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={criteria}
          watchlist={watchlist}
          preferredSource={{ source: "criteria", requestId: 1, adaptiveScreenSpec }}
        />,
      );
    });
    const watchlistButton = renderer.root.find(
      (node) => node.type === "button" && node.children.includes("自选股"),
    );

    await act(async () => {
      watchlistButton.props.onClick();
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock).toHaveBeenCalledWith(
      "/api/backtest",
      expect.objectContaining({
        source: "watchlist",
        strategy_mode: "candidate_snapshot",
        stock_codes: ["002432.SZ"],
      }),
      { timeoutMs: 90_000 },
    );
    expect(postJsonMock.mock.calls[0][1]).not.toHaveProperty("adaptive_screen_spec");
  });

  it("uses live criteria for watchlist backtests after a custom-screen update", async () => {
    postJsonMock.mockResolvedValue(result);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, includeSt: false }}
          watchlist={watchlist}
          preferredSource={{ source: "watchlist", requestId: 3 }}
        />,
      );
    });
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={{ ...criteria, includeSt: true }}
          watchlist={watchlist}
        />,
      );
    });
    await act(async () => {
      await runButton(renderer).props.onClick();
    });

    expect(postJsonMock.mock.calls[0][1].criteria).toMatchObject({ include_st: true });
  });

  it("refreshes the criteria draft after leaving an adaptive source", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={{ ...criteria, industry: "银行" }}
          watchlist={watchlist}
          preferredSource={{ source: "criteria", requestId: 4, adaptiveScreenSpec }}
        />,
      );
    });
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={{ ...criteria, industry: "传媒" }}
          watchlist={watchlist}
          preferredSource={{ source: "criteria", requestId: 4, adaptiveScreenSpec }}
        />,
      );
    });
    await act(async () => {
      renderer.root.find((node) => node.type === "button" && node.children.includes("自选股")).props.onClick();
    });
    await act(async () => {
      renderer.root.find((node) => node.type === "button" && node.children.includes("当前条件")).props.onClick();
    });

    expect(renderer.root.findByProps({ id: "btIndustry" }).props.value).toBe("传媒");
  });

  it("applies a second criteria route handoff after the first request was consumed to null", async () => {
    const consumed: number[] = [];
    let renderer!: ReactTestRenderer;
    const firstCriteria = { ...criteria, industry: "银行" };
    const secondCriteria = { ...criteria, industry: "传媒" };

    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={firstCriteria}
          watchlist={watchlist}
          preferredSource={{ source: "criteria", requestId: 1, criteriaSnapshot: firstCriteria }}
          onPreferredSourceConsumed={(id) => consumed.push(id)}
        />,
      );
    });
    expect(consumed).toEqual([1]);
    expect(renderer.root.findByProps({ id: "btIndustry" }).props.value).toBe("银行");

    // Parent clears preferredSource to null upon consumption.
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={firstCriteria}
          watchlist={watchlist}
          preferredSource={null}
          onPreferredSourceConsumed={(id) => consumed.push(id)}
        />,
      );
    });

    // A second handoff arrives on the same persistently mounted BacktestPanel.
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={secondCriteria}
          watchlist={watchlist}
          preferredSource={{ source: "criteria", requestId: 1, criteriaSnapshot: secondCriteria }}
          onPreferredSourceConsumed={(id) => consumed.push(id)}
        />,
      );
    });

    expect(consumed).toEqual([1, 1]);
    expect(renderer.root.findByProps({ id: "btIndustry" }).props.value).toBe("传媒");
  });

  it("enters loading immediately and deduplicates repeated clicks", async () => {
    let resolveRequest: (value: BacktestResult) => void = () => undefined;
    postJsonMock.mockReturnValue(new Promise<BacktestResult>((resolve) => {
      resolveRequest = resolve;
    }));
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />);
    });

    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(postJsonMock).toHaveBeenCalledTimes(1);
    expect(postJsonMock).toHaveBeenCalledWith(
      "/api/backtest",
      expect.objectContaining({ strategy_mode: "candidate_snapshot" }),
      { timeoutMs: 90_000 },
    );
    expect(runButton(renderer).props["aria-disabled"]).toBe(true);
    expect(renderer.root.findAllByType("button").every((button) => button.props.disabled)).toBe(true);
    expect(renderer.root.findAll((node) => typeof node.props.id === "string" && node.props.id.startsWith("bt"))
      .every((control) => control.props.disabled)).toBe(true);
    expect(textContent(renderer)).toContain("回测计算中");

    await act(async () => {
      resolveRequest(result);
      await Promise.resolve();
    });

    expect(runButton(renderer).props["aria-disabled"]).toBe(false);
    expect(renderer.root.findAll((node) => typeof node.props.id === "string" && node.props.id.startsWith("bt"))
      .every((control) => !control.props.disabled)).toBe(true);
    expect(textContent(renderer)).toContain("002432.SZ");
  });

  it("clears a previous result before reporting an empty watchlist", async () => {
    postJsonMock.mockResolvedValueOnce(result);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <BacktestPanel
          criteria={criteria}
          watchlist={watchlist}
          preferredSource={{ source: "watchlist", requestId: 1 }}
        />,
      );
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(textContent(renderer)).toContain("002432.SZ");

    await act(async () => {
      renderer.update(<BacktestPanel criteria={criteria} watchlist={[]} />);
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(textContent(renderer)).toContain("自选股为空");
    expect(textContent(renderer)).not.toContain("002432.SZ");
  });

  it("shows request failures and restores the run button", async () => {
    postJsonMock.mockRejectedValueOnce(new Error("network down"));
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />);
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(textContent(renderer)).toContain("network down");
    expect(runButton(renderer).props["aria-disabled"]).toBe(false);
  });

  it("discards an in-flight result when an external route changes the source", async () => {
    let resolveRequest: (value: BacktestResult) => void = () => undefined;
    postJsonMock.mockReturnValue(new Promise<BacktestResult>((resolve) => {
      resolveRequest = resolve;
    }));
    const onPreferredSourceConsumed = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />);
    });
    await act(async () => {
      runButton(renderer).props.onClick();
      await Promise.resolve();
    });
    await act(async () => {
      renderer.update(
        <BacktestPanel
          criteria={criteria}
          watchlist={watchlist}
          preferredSource={{ source: "watchlist", requestId: 2 }}
          onPreferredSourceConsumed={onPreferredSourceConsumed}
        />,
      );
    });
    await act(async () => {
      resolveRequest(result);
      await Promise.resolve();
    });

    expect(onPreferredSourceConsumed).toHaveBeenCalledWith(2);
    expect(textContent(renderer)).not.toContain("002432.SZ");
    expect(textContent(renderer)).toContain("选择股票来源并设置参数后运行回测");
  });
});

it("runs backtests through their own history preparation path", async () => {
  postJsonMock.mockResolvedValue(result);
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<BacktestPanel criteria={criteria} watchlist={watchlist} />); });
  const button = renderer.root.findByProps({ className: "backtest-run-button" });
  expect(button.children).toContain("运行回测");
  expect(renderer.root.findAll(node => node.type === "select" && node.props["aria-label"] === "回测数据模式")).toHaveLength(0);
  await act(async () => { await button.props.onClick(); });
  expect(postJsonMock).toHaveBeenLastCalledWith("/api/backtest", expect.objectContaining({ data_policy: "refresh" }), expect.anything());
  await act(async () => renderer.unmount());
});
