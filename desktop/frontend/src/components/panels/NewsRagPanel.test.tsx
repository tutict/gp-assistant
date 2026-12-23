import type { ReactElement } from "react";
import { WorkspaceProvider, WorkspaceCredentialsReady } from "../../hooks/useWorkspace";
import { workspaceTestHarness } from "../../test/workspace";
let workspaceTest = workspaceTestHarness();
function create(element: ReactElement, options?: Parameters<typeof createRenderer>[1]) { return createRenderer(<WorkspaceProvider store={workspaceTest.store}>{element}</WorkspaceProvider>, options); }
import { renderToStaticMarkup } from "react-dom/server";
import { act, create as createRenderer, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchCitation, ResearchMessage } from "../../types";
import { sentimentCivilDate } from "../../lib/sentimentView";

const tauriMocks = vi.hoisted(() => ({
  getJson: vi.fn(),
  postJson: vi.fn(),
  openExternalUrl: vi.fn(),
  mobile: false,
  native: false,
}));
vi.mock("../../lib/tauri", () => ({
  getJson: tauriMocks.getJson,
  postJson: tauriMocks.postJson,
  openExternalUrl: tauriMocks.openExternalUrl,
  isMobileTauriRuntime: () => tauriMocks.mobile,
  isTauriRuntime: () => tauriMocks.native,
}));
const { getJson, postJson } = tauriMocks;

import {
  EvidenceInspector,
  NewsRagPanel,
  NewsRagView,
  formatResearchUpdatedAt,
  researchOperationNotice,
  validateResearchFile,
} from "./NewsRagPanel";

const message: ResearchMessage = {
  id: "message-1",
  document_id: "document-1",
  stock_code: "600000.SH",
  title: "公司发布年度业绩预告",
  summary: "净利润预计同比增长。",
  sentiment: "positive",
  source_tier: "filing",
  source_name: "公司公告",
  published_at: "2026-07-21T08:00:00Z",
  unread: true,
};

const configuredLlmSettings = {
  active_provider_id: "test",
  providers: [{
    id: "test",
    name: "Test",
    provider: "openai-compatible",
    model: "test-model",
    api_key: "test-key",
  }],
};

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("");
  if (value && typeof value === "object" && "children" in value) {
    return textOf((value as { children?: unknown }).children);
  }
  return "";
}

async function openQuestions(renderer: ReactTestRenderer) {
  await act(async () => renderer.root.findByProps({ "aria-label": "打开研究问答" }).props.onClick());
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

describe("NewsRagPanel", () => {
  beforeEach(() => {
    workspaceTest = workspaceTestHarness();
    tauriMocks.mobile = false;
    tauriMocks.native = false;
    tauriMocks.openExternalUrl.mockResolvedValue(undefined);
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({
          schema_version: 2,
          document_count: 1,
          chunk_count: 1,
          unread_count: 1,
          messages: [message],
          retrieval: { vector: { ready: false } },
        });
      }
      if (path.startsWith("/api/research/messages")) {
        return Promise.resolve({ items: [message] });
      }
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });
    postJson.mockResolvedValue({});
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("window", {
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.clearAllMocks();
    workspaceTest.store.dispose();
    vi.unstubAllGlobals();
  });

  it.each([
    { label: "cached headline repeated on two lines", title: "腾讯健康与灵北中国达成战略合作", summary: "腾讯健康与灵北中国达成战略合作\n腾讯健康与灵北中国达成战略合作", expected: "" },
    { label: "headline repeated without a separator", title: "腾讯健康与灵北中国达成战略合作", summary: "腾讯健康与灵北中国达成战略合作腾讯健康与灵北中国达成战略合作", expected: "" },
    { label: "useful text after repeated headlines", title: "腾讯发布业务进展", summary: "腾讯发布业务进展\n腾讯发布业务进展\n公司披露季度收入增长 15%。", expected: "公司披露季度收入增长 15%。" },
    { label: "truncated cached headline echo", title: "模型追上第一梯队，腾讯AI还差什么？", summary: "模型追上第一梯队，腾讯AI还差什么？ 模型追上第一梯队，腾讯…", expected: "" },
    { label: "issuer prefix is part of a real sentence", title: "腾讯", summary: "腾讯控股披露季度收入增长 15%。", expected: "腾讯控股披露季度收入增长 15%。" },
    { label: "headline quoted inside useful text", title: "腾讯发布业务进展", summary: "报告在“腾讯发布业务进展”一节披露收入增长 15%。", expected: "报告在“腾讯发布业务进展”一节披露收入增长 15%。" },
    { label: "summary not supplied", title: "腾讯发布业务进展", summary: "", expected: "" },
  ])("normalizes message headline summaries ($label)", async ({ title, summary, expected }) => {
    const item: ResearchMessage = { ...message, stock_code: "00700.HK", title, summary,
      source_name: "新浪财经", source_tier: "news", url: "https://finance.sina.com.cn/stock/hk/tencent.shtml" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages")
      ? { items: [item] } : path.includes("/overview")
        ? { document_count: 1, unread_count: 1, retrieval: { vector: { ready: false } } }
        : { items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });
    const event = renderer.root.find((node) => node.type === "button" && String(node.props.className).startsWith("research-event "));
    expect(textOf(event.findByType("strong").children)).toBe(title);
    const displayed = expected || "暂未获取摘要，可更新消息或查看原文。";
    const previews = event.findAllByProps({ className: "research-event-summary" });
    expect(previews).toHaveLength(1);
    expect(textOf(previews[0].children)).toBe(displayed);
    if (!expected) expect(textOf(event.children).split(title)).toHaveLength(2);
    await act(async () => { event.props.onClick(); });
    const detail = renderer.root.findByProps({ className: "research-event-detail" });
    expect(detail.findAllByType("p")).toHaveLength(1);
    expect(textOf(detail.findByType("p").children)).toBe(displayed);
    expect(detail.findByType("a").props.href).toBe(item.url);
    await act(async () => renderer.unmount());
  });

  it("keeps questions and historical answers out of the reading stream until requested", async () => {
    postJson.mockResolvedValue({ answers: [{ id: "a", question: "旧问题", answer: "历史答案", citations: [] }] });
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads")
      ? { items: [{ id: "thread", stock_code: "600000.SH", title: "研究", updated_at_epoch_ms: 1 }] }
      : path.includes("/messages") ? { items: [message] } : { document_count: 9 });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
    expect(textOf(renderer.toJSON())).not.toContain("历史答案");
    const stream = renderer.root.findByProps({ className: "research-stream" });
    expect(stream.findAllByProps({ className: "research-answers" })).toHaveLength(0);
    await act(async () => renderer.root.findByProps({ "aria-label": "打开研究问答" }).props.onClick());
    expect(textOf(renderer.toJSON())).toContain("历史答案");
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "未发送草稿" } }));
    await act(async () => renderer.root.findByProps({ "aria-label": "关闭研究问答" }).props.onClick());
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
    await act(async () => renderer.root.findByProps({ "aria-label": "打开研究问答" }).props.onClick());
    expect(renderer.root.findByType("textarea").props.value).toBe("未发送草稿");
    await act(async () => renderer.unmount());
  });

  it("keeps HK research requests in the Hong Kong market namespace", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });

    expect(getJson).toHaveBeenCalledWith(expect.stringContaining("/api/research/messages?market=hk"));
    expect(getJson).toHaveBeenCalledWith(expect.stringContaining("/api/research/threads?market=hk"));
    await act(async () => renderer.unmount());
  });

  it("keeps HK research drafts and selected stocks separate from the mainland workspace", async () => {
    workspaceTest.store.dispose();
    workspaceTest = workspaceTestHarness(undefined, {"news.stock":"600000.SH","news.question":"A股未发送草稿","news.thread":"cn-thread"});
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" />); });
    await openQuestions(renderer);
    expect(renderer.root.findByType("textarea").props.value).toBe("");
    expect(getJson.mock.calls.some(([path]) => String(path).includes("stock_code=600000.SH"))).toBe(false);
    await act(async () => renderer.root.findByType("textarea").props.onChange({target:{value:"港股未发送草稿"}}));
    await act(async () => workspaceTest.store.flush());
    expect(workspaceTest.snapshot().values["news.question"]).toBe("A股未发送草稿");
    expect(workspaceTest.snapshot().values["hk.news.question"]).toBe("港股未发送草稿");
    await act(async () => renderer.unmount());
  });

  it("finishes the HK refresh state after reloading messages so another update is available", async () => {
    const hkMessage = {...message, stock_code:"00700.HK", title:"腾讯控股业绩公告"};
    getJson.mockImplementation(async (path:string) => path.includes("/messages") ? {items:[hkMessage]} : {items:[]});
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });
    const refresh = () => renderer.root.findByProps({className:"research-actions"}).findAllByType("button").find(button => /^更新/.test(textOf(button.children)))!;
    await act(async () => refresh().props.onClick());
    expect(refresh().props.disabled).toBe(false);
    expect(textOf(renderer.toJSON())).toContain("腾讯控股业绩公告");
    await act(async () => refresh().props.onClick());
    expect(postJson.mock.calls.filter(([path]) => path === "/api/research/refresh")).toHaveLength(2);
    await act(async () => renderer.unmount());
  });

  it("refreshes the stocks in the HK all-messages stream and reloads the extracted summary", async () => {
    const headline = { ...message, stock_code: "00700.HK", title: "腾讯正在大举招聘", summary: "腾讯正在大举招聘" };
    const completed = { ...headline, summary: "腾讯混元上线招聘，社招有60余个岗位。青云课题涵盖逾160个岗位。" };
    let refreshed = false;
    getJson.mockImplementation(async (path: string) => path.includes("/messages")
      ? { items: [refreshed ? completed : headline] } : { items: [] });
    postJson.mockImplementation(async (path: string, payload: Record<string, unknown>) => {
      if (path === "/api/research/refresh") {
        expect(payload).toMatchObject({ market: "hk", code: "", seed_codes: ["00700.HK"] });
        refreshed = true;
        return { news: { scope_codes: ["00700.HK"], message_count: 1, notes: ["港股原文摘要补全 1 条。"] } };
      }
      return {};
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" code="" onCodeChange={() => undefined} />); });
    await act(async () => renderer.root.find((node) => node.type === "button" && textOf(node) === "更新").props.onClick());
    expect(textOf(renderer.toJSON())).toContain(completed.summary);
    expect(textOf(renderer.toJSON())).toContain("港股原文摘要补全 1 条。");
    await act(async () => renderer.unmount());
  });

  it("shows the reason when an HK refresh resolves no stock instead of silently reloading old messages", async () => {
    const cached = { ...message, stock_code: "00700.HK", title: "已缓存腾讯消息" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [cached] } : { items: [] });
    postJson.mockResolvedValue({ news: { scope_codes: [], message_count: 0, notes: ["目标港股未匹配到证券目录，请确认股票代码。"] } });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });
    await act(async () => renderer.root.find((node) => node.type === "button" && textOf(node) === "更新").props.onClick());
    expect(textOf(renderer.toJSON())).toContain("目标港股未匹配到证券目录，请确认股票代码。");
    expect(textOf(renderer.toJSON())).toContain(cached.title);
    await act(async () => renderer.unmount());
  });

  it("opens a source with the desktop bridge and keeps a failed browser launch visible", async () => {
    tauriMocks.native = true;
    tauriMocks.openExternalUrl.mockRejectedValue(new Error("系统浏览器未能打开，请复制链接后打开。"));
    const item = { ...message, stock_code: "00700.HK", url: "https://t.cj.sina.cn/articles/view/1651428902/626ece2602001lifc" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [item] } : { items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });
    await act(async () => renderer.root.find((node) => node.type === "button" && String(node.props.className).startsWith("research-event ")).props.onClick());
    const link = renderer.root.findByProps({ className: "research-event-detail" }).findByType("a");
    const preventDefault = vi.fn();
    await act(async () => { link.props.onClick({ preventDefault }); });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(tauriMocks.openExternalUrl).toHaveBeenCalledWith(item.url);
    expect(textOf(renderer.toJSON())).toContain("系统浏览器未能打开，请复制链接后打开。");
    expect(renderer.root.findByProps({ role: "alert" }).findByType("a").props.href).toBe(item.url);
    await act(async () => renderer.unmount());
  });

  it("reports an HK client failure even when the backend returns cached messages with a valid stock scope", async () => {
    const cached = { ...message, stock_code: "00700.HK", title: "已缓存腾讯消息" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [cached] } : { items: [] });
    postJson.mockResolvedValue({ news: { scope_codes: ["00700.HK"], message_count: 1,
      notes: ["HK news HTTP client failed: invalid proxy settings"] } });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });
    await act(async () => renderer.root.find((node) => node.type === "button" && textOf(node) === "更新").props.onClick());
    const visible = textOf(renderer.toJSON());
    expect(visible).toContain("港股消息更新失败，请检查网络或代理设置后重试。");
    expect(visible).toContain(cached.title);
    expect(visible).not.toContain("消息已更新。");
    await act(async () => renderer.unmount());
  });

  it("refreshes visible HK news without expanding the scope to unrelated financial snapshots", async () => {
    const article = { ...message, stock_code: "00700.HK", title: "腾讯招聘", summary: "腾讯招聘",
      source_tier: "news", url: "https://t.cj.sina.cn/articles/view/1651428902/626ece2602001lifc" };
    const financial = { ...message, id: "financial", stock_code: "01288.HK", title: "农业银行财务快照", source_tier: "financial_snapshot" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [financial, article] } : { items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" code="" onCodeChange={() => undefined} />); });
    await act(async () => renderer.root.find((node) => node.type === "button" && textOf(node) === "更新").props.onClick());
    expect(postJson).toHaveBeenCalledWith("/api/research/refresh", expect.objectContaining({
      seed_codes: ["00700.HK"], summary_priority_urls: [article.url],
    }));
    await act(async () => renderer.unmount());
  });

  it.each([
    { online: false, visibility: "visible" },
    { online: true, visibility: "hidden" },
  ])("attempts a manual HK refresh and reports its result when connectivity metadata is $online/$visibility", async ({ online, visibility }) => {
    const hkMessage = { ...message, stock_code: "00700.HK", title: "已缓存腾讯公告" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [hkMessage] } : { items: [] });
    vi.stubGlobal("navigator", { onLine: online });
    Object.assign(document, { visibilityState: visibility });
    postJson.mockImplementation(async (path: string) => {
      if (path === "/api/research/refresh") throw new Error("本次消息刷新连接超时");
      return {};
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel market="hk" initialCode="00700.HK" />); });
    const refresh = () => renderer.root.findByProps({ className: "research-actions" }).findAllByType("button").find(button => /^更新/.test(textOf(button.children)))!;
    await act(async () => refresh().props.onClick());
    expect(textOf(renderer.toJSON())).toContain("本次消息刷新连接超时");
    expect(textOf(renderer.toJSON())).toContain("已缓存腾讯公告");
    expect(refresh().props.disabled).toBe(false);
    expect(postJson).toHaveBeenCalledWith("/api/research/refresh", expect.objectContaining({ market: "hk", code: "00700.HK" }));
    await act(async () => renderer.unmount());
  });

  it("shows the assistant research citations with their source and original link", () => {
    const result = {research_store:true,answer:"每股收益来自报告 [C1]",citations:[{citation_id:"C1",document_id:"hk-financial-00700",chunk_id:"hk-financial-00700:0",title:"腾讯控股 2026H1 财务快照",excerpt:"每股收益 CNY 12.639/股",source_tier:"financial_snapshot",source_name:"Eastmoney HK financial indicators",published_at:"2026-08-13",url:"https://example.com/filing",remote_export_allowed:true,lexical_score:1,retrieval_score:1}]};
    const html = renderToStaticMarkup(<NewsRagView result={result} />);
    expect(html).toContain("腾讯控股 2026H1 财务快照");
    expect(html).toContain("CNY 12.639/股");
    expect(html).toContain("Eastmoney HK financial indicators");
    expect(html).toContain("https://example.com/filing");
    expect(html).not.toContain("没有命中的消息证据");
  });

  it("opens a Hong Kong message with its original source link", async () => {
    getJson.mockImplementation(async (path:string) => path.includes("/messages") ? {items:[{...message,stock_code:"00700.HK",title:"腾讯控股业绩公告",url:"https://finance.sina.com.cn/stock/hk/example.shtml"}]} : {items:[]});
    let renderer!: ReactTestRenderer;
    await act(async () => {renderer=create(<NewsRagPanel market="hk" initialCode="00700.HK" />);});
    await act(async () => renderer.root.find(node => node.type === "button" && String(node.props.className).startsWith("research-event ")).props.onClick());
    const detail = renderer.root.findByProps({className:"research-event-detail"});
    expect(detail.findByType("a").props.href).toBe("https://finance.sina.com.cn/stock/hk/example.shtml");
    expect(detail.findByType("a").props.target).toBe("_blank");
    await act(async () => renderer.unmount());
  });

  it("orders messages by actual publish instant, groups Shanghai dates, and puts unknown dates last", async () => {
    const items = [
      { ...message, id: "old", title: "旧消息", published_at: "2026-10-27T23:00:00+08:00" },
      { ...message, id: "unknown", title: "无日期", published_at: null },
      { ...message, id: "utc", title: "UTC晚间", published_at: "2026-10-28T20:00:00Z" },
      { ...message, id: "late", title: "同日较晚", published_at: "2026-10-29T13:00:00+08:00" },
      { ...message, id: "tie", title: "同刻消息", published_at: "2026-10-29T13:00:00+08:00" },
    ];
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items } : { items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    const groups = renderer.root.findAll(node => node.type === "section" && String(node.props.className).startsWith("research-event-group"));
    expect(groups.map(group => textOf(group.findByType("header")))).toEqual(["2026-10-293", "2026-10-271", "日期未提供1"]);
    const events = renderer.root.findAll(node => node.type === "button" && String(node.props.className).startsWith("research-event "));
    expect(events.map(event => textOf(event.findByType("strong")))).toEqual(["同日较晚", "同刻消息", "UTC晚间", "旧消息", "无日期"]);
    expect(items.map(item => item.id)).toEqual(["old", "unknown", "utc", "late", "tie"]);
    await act(async () => events[0].props.onClick());
    await act(async () => events[1].props.onClick());
    expect(renderer.root.findAllByProps({ className: "research-event-detail" })).toHaveLength(1);
    expect(events.filter(event => event.props["aria-expanded"])).toHaveLength(1);
    await act(async () => renderer.unmount());
  });

  it("returns question evidence to its still-mounted question and keeps its draft", async () => {
    const citation = { citation_id: "C1", title: "证据标题", excerpt: "摘录", source_tier: "filing", source_name: "公告" };
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads") ? { items: [{ id: "thread", stock_code: "600000.SH", title: "研究" }] } : { items: [] });
    postJson.mockResolvedValue({ answers: [{ id: "a", question: "问题", answer: "回答[C1]", citations: [citation] }] });
    let renderer!: ReactTestRenderer;
    const surface = { scrollTop: 0 };
    const composer = { selectionStart: 1, selectionEnd: 3, setSelectionRange: vi.fn() };
    const origin = { focus: vi.fn() };
    await act(async () => {
      renderer = create(<NewsRagPanel initialCode="600000.SH" />, {
        createNodeMock(node) {
          if (node.type === "textarea") return composer;
          if ((node.props as { className?: string }).className === "research-question-surface") return surface;
          return null;
        },
      });
    });
    await act(async () => renderer.root.findByProps({ "aria-label": "打开研究问答" }).props.onClick());
    const input = renderer.root.findByType("textarea");
    await act(async () => input.props.onChange({ target: { value: "证据前草稿" } }));
    surface.scrollTop = 224;
    Object.assign(document, { activeElement: origin });
    await act(async () => renderer.root.findByProps({ className: "research-inline-citation" }).props.onClick());
    expect(renderer.root.findByProps({ className: "research-question-surface" }).props.hidden).toBe(true);
    expect(renderer.root.findByType("textarea")).toBe(input);
    surface.scrollTop = 0;
    await act(async () => renderer.root.findByProps({ "aria-label": "返回研究问答" }).props.onClick());
    expect(renderer.root.findByProps({ className: "research-question-surface" }).props.hidden).toBe(false);
    expect(renderer.root.findByType("textarea").props.value).toBe("证据前草稿");
    expect(surface.scrollTop).toBe(224);
    expect(composer.setSelectionRange).toHaveBeenLastCalledWith(1, 3);
    expect(origin.focus).toHaveBeenCalledWith({ preventScroll: true });
    await act(async () => renderer.unmount());
  });

  it("navigates dates without marking news read, and restores the mobile reader after evidence and collapse", async () => {
    Object.assign(window, { matchMedia: (query: string) => ({
      matches: query === "(max-width: 768px)", addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }) });
    const citation = { citation_id: "C1", title: "公告证据", excerpt: "摘录", source_tier: "filing", source_name: "公告" };
    const older = { ...message, id: "older", sentiment: "negative", title: "上一日公告", published_at: "2026-07-20T04:00:00Z", citations: [citation] };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [older, message] } : { items: [] });
    const stream = { scrollTop: 256 };
    const olderButton = { focus: vi.fn(), scrollIntoView: vi.fn() };
    const newestButton = { focus: vi.fn() };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel initialCode="600000.SH" />, {
        createNodeMock(node) {
          const props = node.props as { className?: string };
          if (props.className === "research-stream-body") return stream;
          if (props.className?.startsWith("research-event ")) return props.className.includes("negative") ? olderButton : newestButton;
          return null;
        },
      });
    });
    const [newestRow, olderRow] = renderer.root.findAll(node => node.type === "button" && String(node.props.className).startsWith("research-event "));
    const preventDefault = vi.fn();
    await act(async () => newestRow.props.onKeyDown({ key: "ArrowDown", preventDefault }));
    expect(olderButton.focus).toHaveBeenCalledOnce();
    expect(postJson).not.toHaveBeenCalledWith("/api/research/mark-read", expect.anything());
    await act(async () => olderRow.props.onClick());
    expect(olderButton.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "start", container: "nearest" }));
    stream.scrollTop = 480;
    await act(async () => renderer.root.findByProps({ className: "research-event-citation-links" }).findByType("button").props.onClick());
    stream.scrollTop = 0;
    await act(async () => renderer.root.findByProps({ "aria-label": "返回消息" }).props.onClick());
    expect(stream.scrollTop).toBe(480);
    expect(olderRow.props["aria-expanded"]).toBe(true);
    await act(async () => renderer.root.findByProps({ className: "research-ghost-button research-event-back" }).props.onClick());
    expect(olderRow.props["aria-expanded"]).toBe(false);
    expect(stream.scrollTop).toBe(256);
    expect(olderButton.focus).toHaveBeenCalledWith({ preventScroll: true });
    await act(async () => renderer.unmount());
  });

  it("retains citation history when returning to questions and selecting another visible citation", async () => {
    const citations = [
      { citation_id: "C1", title: "第一条证据", excerpt: "摘录一", source_tier: "filing", source_name: "公告" },
      { citation_id: "C2", title: "第二条证据", excerpt: "摘录二", source_tier: "filing", source_name: "公告" },
    ];
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads")
      ? { items: [{ id: "thread", stock_code: "600000.SH", title: "研究" }] } : { items: [] });
    postJson.mockResolvedValue({ answers: [{ id: "a", question: "问题", answer: "回答[C1][C2]", citations }] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "保留草稿" } }));
    await act(async () => renderer.root.findAllByProps({ className: "research-inline-citation" })[0].props.onClick());
    await act(async () => renderer.root.findByProps({ "aria-label": "返回研究问答" }).props.onClick());
    expect(renderer.root.findByProps({ className: "research-question-surface" }).props.hidden).toBe(false);
    await act(async () => renderer.root.findAllByProps({ className: "research-inline-citation" })[1].props.onClick());
    expect(textOf(renderer.root.findByProps({ "aria-label": "引用历史" }))).toContain("2 / 2");
    const previous = renderer.root.findByProps({ "aria-label": "上一条证据" });
    expect(previous.props.disabled).toBe(false);
    await act(async () => previous.props.onClick());
    expect(textOf(renderer.root.findByProps({ className: "research-evidence-card" }))).toContain("第一条证据");
    await act(async () => renderer.root.findByProps({ "aria-label": "返回研究问答" }).props.onClick());
    expect(renderer.root.findByType("textarea").props.value).toBe("保留草稿");
    await act(async () => renderer.unmount());
  });

  it("returns message evidence to the same single expanded message without opening questions", async () => {
    const citation = { citation_id: "C1", title: "公告证据", excerpt: "摘录", source_tier: "filing", source_name: "公告" };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [{ ...message, citations: [citation] }] } : { items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    const event = renderer.root.find(node => node.type === "button" && String(node.props.className).startsWith("research-event "));
    await act(async () => event.props.onClick());
    const detail = renderer.root.findByProps({ className: "research-event-detail" });
    await act(async () => detail.findByType("button").props.onClick());
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
    await act(async () => renderer.root.findByProps({ "aria-label": "返回消息" }).props.onClick());
    expect(renderer.root.findByProps({ className: "research-event-detail" })).toBe(detail);
    expect(event.props["aria-expanded"]).toBe(true);
    expect(renderer.root.findAllByProps({ className: "research-evidence has-selection" })).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("keeps question drafts while the embedded view is hidden, and clears old answers and citations on a controlled stock switch", async () => {
    const pending = deferred<{ items: ResearchMessage[] }>();
    const citation = { citation_id: "C1", title: "旧股票证据", excerpt: "摘录", source_tier: "filing", source_name: "公告" };
    getJson.mockImplementation(async (path: string) => path.includes("stock_code=000001.SZ") ? pending.promise
      : path.endsWith("/threads") ? { items: [{ id: "thread-a", stock_code: "600000.SH", title: "股票A研究" }] } : { items: [message] });
    postJson.mockResolvedValue({ answers: [{ id: "a", question: "旧问题", answer: "旧股票回答[C1]", citations: [citation] }] });
    const onCodeChange = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel embedded code="600000.SH" onCodeChange={onCodeChange} />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "切换标签前的草稿" } }));
    await act(async () => renderer.update(<WorkspaceProvider store={workspaceTest.store}><NewsRagPanel embedded active={false} code="600000.SH" onCodeChange={onCodeChange} /></WorkspaceProvider>));
    expect(renderer.root.findAllByType("textarea")).toHaveLength(0);
    await act(async () => renderer.update(<WorkspaceProvider store={workspaceTest.store}><NewsRagPanel embedded active code="600000.SH" onCodeChange={onCodeChange} /></WorkspaceProvider>));
    expect(renderer.root.findByType("textarea").props.value).toBe("切换标签前的草稿");
    await act(async () => renderer.root.findByProps({ className: "research-inline-citation" }).props.onClick());
    await act(async () => renderer.update(<WorkspaceProvider store={workspaceTest.store}><NewsRagPanel embedded code="000001.SZ" onCodeChange={onCodeChange} /></WorkspaceProvider>));
    expect(textOf(renderer.toJSON())).not.toContain("旧股票回答");
    expect(textOf(renderer.toJSON())).not.toContain("旧股票证据");
    expect(renderer.root.findByType("textarea").props.value).toBe("切换标签前的草稿");
    await act(async () => pending.resolve({ items: [] }));
    expect(renderer.root.findAllByProps({ className: "research-daily-brief" })).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it.each(["ctrlKey", "metaKey"])("submits from the question sheet with %s+Enter and ignores IME composition", async (modifier) => {
    postJson.mockImplementation(async (path: string) => path.endsWith("/create") ? { id: "keyboard-thread", stock_code: "600000.SH" } : { answer: "键盘回答", citations: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await openQuestions(renderer);
    const input = renderer.root.findByType("textarea");
    await act(async () => input.props.onChange({ target: { value: "核查公告" } }));
    const event = { key: "Enter", [modifier]: true, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    await act(async () => { input.props.onCompositionStart(); input.props.onKeyDown(event); });
    expect(postJson).not.toHaveBeenCalledWith("/api/research/query", expect.anything());
    await act(async () => { input.props.onCompositionEnd(); input.props.onKeyDown(event); });
    expect(postJson).toHaveBeenCalledWith("/api/research/query", expect.objectContaining({ query: "核查公告", stock_code: "600000.SH", thread_id: "keyboard-thread" }));
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("announces failed queries inside the open question Sheet and preserves the draft for retry", async () => {
    let failed = true;
    postJson.mockImplementation(async (path: string) => {
      if (path.endsWith("/create")) return { id: "retry-thread", stock_code: "600000.SH", title: "重试会话" };
      if (path.endsWith("/query")) { if (failed) throw new Error("查询服务暂时离线"); return { answer: "重试后的回答", citations: [] }; }
      return {};
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "保留待核查的问题" } }));
    await act(async () => renderer.root.findByProps({ className: "research-composer" }).props.onSubmit({ preventDefault: vi.fn() }));
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "研究问答" });
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain("查询服务暂时离线");
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain("提问失败");
    expect(dialog.findByType("textarea").props.value).toBe("保留待核查的问题");
    expect(dialog.findByProps({ className: "research-composer-send" }).props.disabled).toBe(false);
    failed = false;
    await act(async () => dialog.findByProps({ className: "research-composer" }).props.onSubmit({ preventDefault: vi.fn() }));
    expect(textOf(dialog)).toContain("重试后的回答");
    expect(dialog.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(postJson.mock.calls.filter(([path]) => path.endsWith("/query")).map(([, request]) => request.thread_id)).toEqual(["retry-thread", "retry-thread"]);
    await act(async () => renderer.unmount());
  });

  it("announces selected-thread load failures in the Sheet and retries the selected thread with the draft intact", async () => {
    const threads = [{ id: "a", stock_code: "600000.SH", title: "会话A" }, { id: "b", stock_code: "600000.SH", title: "会话B" }];
    let failed = true;
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads") ? { items: threads } : path.includes("/messages") ? { items: [message] } : {});
    postJson.mockImplementation(async (path: string, request: { thread_id?: string }) => {
      if (path.endsWith("/detail") && request.thread_id === "b") { if (failed) throw new Error("会话B读取失败"); return { answers: [{ id: "b-answer", question: "B问题", answer: "B历史回答", citations: [] }] }; }
      return { answers: [] };
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "会话切换草稿" } }));
    const selectB = renderer.root.find(node => node.type === "button" && node.props.className === "research-thread-main" && textOf(node).includes("会话B"));
    await act(async () => selectB.props.onClick());
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "研究问答" });
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain("会话B读取失败");
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain("会话加载失败");
    expect(dialog.findByType("textarea").props.value).toBe("会话切换草稿");
    expect(workspaceTest.store.get("news.thread", "")).toBe("b");
    failed = false;
    await act(async () => dialog.findAllByType("button").find(button => textOf(button) === "重试加载会话")!.props.onClick());
    expect(textOf(dialog)).toContain("B历史回答");
    expect(dialog.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(dialog.findByType("textarea").props.value).toBe("会话切换草稿");
    await act(async () => renderer.unmount());
  });

  it.each(["create", "delete"])("shows %s conversation failures locally and keeps draft and selected context until retry succeeds", async (operation) => {
    const thread = { id: "kept-thread", stock_code: "600000.SH", title: "保留的会话" };
    let failed = true;
    let deleted = false;
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads") ? { items: deleted ? [] : [thread] } : path.includes("/messages") ? { items: [message] } : {});
    postJson.mockImplementation(async (path: string) => {
      if (path.endsWith("/detail")) return { answers: [{ id: "kept-answer", question: "既有问题", answer: "既有历史回答", citations: [] }] };
      if (path.endsWith(`/${operation}`)) { if (failed) throw new Error("会话操作暂时失败"); if (operation === "delete") { deleted = true; return {}; } return { id: "new-thread", stock_code: "600000.SH", title: "新会话" }; }
      return {};
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "保留会话操作草稿" } }));
    const action = () => renderer.root.findByProps({ "aria-label": operation === "create" ? "新建研究会话" : "删除研究会话：保留的会话" });
    if (operation === "delete") await act(async () => action().props.onClick());
    await act(async () => action().props.onClick());
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "研究问答" });
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain(operation === "create" ? "新建会话失败" : "删除会话失败");
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain("会话操作暂时失败");
    expect(dialog.findByType("textarea").props.value).toBe("保留会话操作草稿");
    expect(workspaceTest.store.get("news.thread", "")).toBe("kept-thread");
    expect(textOf(dialog)).toContain("既有历史回答");
    failed = false;
    if (operation === "delete") await act(async () => action().props.onClick());
    await act(async () => action().props.onClick());
    expect(dialog.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(dialog.findByType("textarea").props.value).toBe("保留会话操作草稿");
    expect(workspaceTest.store.get("news.thread", "")).toBe(operation === "create" ? "new-thread" : "");
    await act(async () => renderer.unmount());
  });

  it("does not present reading refresh errors as question failures", async () => {
    postJson.mockImplementation(async (path: string) => { if (path.endsWith("/refresh")) throw new Error("消息刷新失败"); return {}; });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await act(async () => renderer.root.find(node => node.type === "button" && textOf(node) === "更新").props.onClick());
    await openQuestions(renderer);
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "研究问答" });
    expect(dialog.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(textOf(renderer.root.findByProps({ className: "research-error" }))).toContain("消息刷新失败");
    await act(async () => renderer.unmount());
  });

  it("ignores a rejected query from the prior stock instead of announcing it in the new stock question Sheet", async () => {
    let rejectQuery!: (reason: Error) => void;
    const query = new Promise((_, reject) => { rejectQuery = reject; });
    const threads = [{ id: "a", stock_code: "600000.SH", title: "A会话" }, { id: "b", stock_code: "000001.SZ", title: "B会话" }];
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads") ? { items: threads } : path.includes("/messages") ? { items: [] } : {});
    postJson.mockImplementation(async (path: string, request: { thread_id?: string }) => {
      if (path.endsWith("/query")) return query;
      if (path.endsWith("/detail")) return { answers: request.thread_id === "b" ? [{ id: "b-answer", question: "B问题", answer: "新股票历史回答", citations: [] }] : [] };
      return {};
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" watchlist={[{ code: "600000.SH", name: "A" }, { code: "000001.SZ", name: "B" }]} />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "仍未发送完的草稿" } }));
    await act(async () => renderer.root.findByProps({ className: "research-composer" }).props.onSubmit({ preventDefault: vi.fn() }));
    await act(async () => renderer.root.find(node => node.type === "button" && String(node.props.className).includes("research-stock-row") && textOf(node).includes("000001.SZ")).props.onClick());
    await act(async () => rejectQuery(new Error("旧股票查询失败")));
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "研究问答" });
    expect(dialog.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(textOf(dialog)).toContain("新股票历史回答");
    expect(textOf(dialog)).not.toContain("旧股票查询失败");
    expect(dialog.findByType("textarea").props.value).toBe("仍未发送完的草稿");
    await act(async () => renderer.unmount());
  });

  it.each(["success", "rejection"])("keeps a new conversation's answers and draft when a prior thread retry settles with %s", async (settlement) => {
    const threadA = { id: "retry-a", stock_code: "600000.SH", title: "旧会话A" };
    const threadB = { id: "new-b", stock_code: "600000.SH", title: "新会话B" };
    let created = false;
    let aLoads = 0;
    let resolveRetry!: (value: unknown) => void;
    let rejectRetry!: (reason: Error) => void;
    const pendingRetry = new Promise((resolve, reject) => { resolveRetry = resolve; rejectRetry = reject; });
    getJson.mockImplementation(async (path: string) => path.endsWith("/threads") ? { items: created ? [threadB, threadA] : [threadA] } : path.includes("/messages") ? { items: [message] } : {});
    postJson.mockImplementation(async (path: string, request: { thread_id?: string }) => {
      if (path.endsWith("/detail") && request.thread_id === threadA.id) {
        aLoads += 1;
        if (aLoads === 1) throw new Error("A初次加载失败");
        return pendingRetry;
      }
      if (path.endsWith("/create")) { created = true; return threadB; }
      if (path.endsWith("/query")) return { answer: "B自己的回答", citations: [] };
      return { answers: [] };
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    await openQuestions(renderer);
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "研究问答" });
    expect(textOf(dialog.findByProps({ role: "alert" }))).toContain("A初次加载失败");
    await act(async () => dialog.findAllByType("button").find(button => textOf(button) === "重试加载会话")!.props.onClick());
    expect(aLoads).toBe(2);
    await act(async () => dialog.findByType("textarea").props.onChange({ target: { value: "创建B时保留的草稿" } }));
    await act(async () => dialog.findByProps({ "aria-label": "新建研究会话" }).props.onClick());
    expect(workspaceTest.store.get("news.thread", "")).toBe(threadB.id);
    expect(dialog.findByType("textarea").props.value).toBe("创建B时保留的草稿");
    await act(async () => dialog.findByProps({ className: "research-composer" }).props.onSubmit({ preventDefault: vi.fn() }));
    expect(postJson).toHaveBeenCalledWith("/api/research/query", expect.objectContaining({ thread_id: threadB.id }));
    await act(async () => dialog.findByType("textarea").props.onChange({ target: { value: "B新的未发送草稿" } }));
    await act(async () => settlement === "success"
      ? resolveRetry({ answers: [{ id: "a-answer", question: "A旧问题", answer: "A迟到的旧回答", citations: [] }] })
      : rejectRetry(new Error("A迟到的重试失败")));
    expect(workspaceTest.store.get("news.thread", "")).toBe(threadB.id);
    expect(textOf(dialog)).toContain("B自己的回答");
    expect(textOf(dialog)).not.toContain("A迟到的旧回答");
    expect(textOf(dialog)).not.toContain("A迟到的重试失败");
    expect(dialog.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(dialog.findAllByType("button").filter(button => textOf(button) === "重试加载会话")).toHaveLength(0);
    expect(dialog.findByType("textarea").props.value).toBe("B新的未发送草稿");
    await act(async () => renderer.unmount());
  });

  it("restores unsent question and thread while offline without submitting", async () => {
    workspaceTest.store.dispose();
    workspaceTest = workspaceTestHarness(undefined, { "news.question": "unsent question", "news.thread": "offline-thread" });
    getJson.mockRejectedValue(new Error("offline"));
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel />); });
    await openQuestions(renderer);
    expect(renderer.root.findByType("textarea").props.value).toBe("unsent question");
    expect(workspaceTest.store.get("news.thread", "")).toBe("offline-thread");
    expect(postJson).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });

  it("does not overwrite question typed during asynchronous restore", async () => {
    const loading = deferred<import("../../lib/workspaceStore").WorkspaceSnapshot>();
    workspaceTest.transport.load = () => loading.promise;
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel />); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "typed now" } }));
    await act(async () => loading.resolve({ schemaVersion: 1, revision: 0, values: { "news.question": "older" } }));
    expect(renderer.root.findByType("textarea").props.value).toBe("typed now");
    expect(postJson).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });

  it("blocks model submission but not drafting during credential initialization", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<WorkspaceCredentialsReady.Provider value={false}><NewsRagPanel /></WorkspaceCredentialsReady.Provider>); });
    await openQuestions(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "local only" } }));
    const send = renderer.root.find(node => node.type === "button" && node.props.className === "research-composer-send");
    expect(send.props.disabled).toBe(true);
    expect(renderer.root.findByType("textarea").props.disabled).not.toBe(true);
    expect(postJson).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });

  it("formats the overview refresh timestamp for the desktop update label", () => {
    const text = formatResearchUpdatedAt({
      schema_version: 2,
      document_count: 1,
      chunk_count: 1,
      unread_count: 0,
      updated_at_epoch_ms: Date.UTC(2026, 0, 1, 0, 34),
      messages: [],
    });

    expect(text).toBe("2026/01/01 08:34");
  });

  it("loads the selected stock inbox and marks an unread event read", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={null}
          watchlist={[{ code: "600000.SH", name: "浦发银行" }]}
          initialCode="600000.SH"
        />,
      );
    });

    expect(textOf(renderer.toJSON())).toContain("公司发布年度业绩预告");
    expect(getJson).toHaveBeenCalledWith(
      "/api/research/messages?stock_code=600000.SH&limit=120",
    );
    const event = renderer.root.find((node) =>
      node.type === "button" &&
      typeof node.props.className === "string" &&
      node.props.className.includes("research-event"),
    );
    expect(textOf(event)).toContain("公司公告");
    expect(textOf(event)).toContain("公司发布年度业绩预告");
    expect(textOf(event)).toContain("净利润预计同比增长。");
    await act(async () => {
      await event.props.onClick();
    });
    expect(textOf(renderer.root.findByProps({ className: "research-event-detail" })))
      .toContain("净利润预计同比增长。");
    expect(postJson).toHaveBeenCalledWith("/api/research/mark-read", {
      message_ids: ["message-1"],
    });
    expect(event.props.className).not.toContain("unread");
    await act(async () => {
      renderer.unmount();
    });
  });

  it("marks a stock read using its inbox count after selecting it", async () => {
    const otherMessage: ResearchMessage = {
      ...message,
      id: "message-2",
      stock_code: "000001.SZ",
      title: "平安银行公告",
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) return Promise.resolve({
        schema_version: 2,
        document_count: 2,
        chunk_count: 2,
        unread_count: 2,
        unread_by_stock: { "600000.SH": 1, "000001.SZ": 1 },
        retrieval: { vector: { ready: false } },
      });
      if (path.includes("stock_code=600000.SH")) return Promise.resolve({ items: [message] });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [otherMessage] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null}
        watchlist={[
          { code: "600000.SH", name: "浦发银行" },
          { code: "000001.SZ", name: "平安银行" },
        ]}
        initialCode="600000.SH" />);
    });

    const target = renderer.root.find(node => node.type === "button" && String(node.props.className).includes("research-stock-row") && textOf(node).includes("000001.SZ"));
    await act(async () => target.props.onClick());
    const markRead = renderer.root.find(node => node.type === "button" && textOf(node) === "全部已读");
    await act(async () => { markRead.props.onClick(); });

    expect(postJson).toHaveBeenCalledWith("/api/research/mark-read", {
      stock_code: "000001.SZ",
    });
    expect(renderer.root.findAllByProps({
      "aria-label": "标记 000001.SZ 全部已读",
    })).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  it("closes the evidence inspector with Escape and exposes a desktop close control", async () => {
    const citation = {
      citation_id: "C1",
      title: "公告证据",
      excerpt: "公告摘录",
      source_tier: "filing",
      source_name: "公司公告",
    };
    const thread = {
      id: "thread-evidence",
      title: "证据研究",
      stock_code: "600000.SH",
      created_at_epoch_ms: 1,
      updated_at_epoch_ms: 2,
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) return Promise.resolve({
        schema_version: 2,
        document_count: 1,
        chunk_count: 1,
        unread_count: 0,
        retrieval: { vector: { ready: false } },
      });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [thread] });
      return Promise.resolve({});
    });
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/detail") {
        return Promise.resolve({ answers: [{
          id: "answer-evidence",
          question: "问题",
          answer: "回答 [C1]",
          citations: [citation],
        }] });
      }
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null}
        watchlist={[{ code: "600000.SH", name: "浦发银行" }]}
        initialCode="600000.SH" />);
    });
    expect(renderer.root.findAllByProps({ className: "research-evidence" })).toHaveLength(0);
    await openQuestions(renderer);
    const citationButton = renderer.root.findByProps({ className: "research-inline-citation" });
    await act(async () => { citationButton.props.onClick(); });
    const close = renderer.root.findByProps({ "aria-label": "关闭证据检查器" });
    expect(close.props.className).not.toContain("research-mobile-close");
    expect(renderer.root.findByProps({ className: "research-evidence has-selection" })).toBeTruthy();
    const keydown = vi.mocked(document.addEventListener).mock.calls.filter(([type]) => type === "keydown").at(-1)?.[1] as (event: unknown) => void;
    await act(async () => keydown({ key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() }));
    expect(renderer.root.findAllByProps({ className: "research-evidence has-selection" })).toHaveLength(0);
    expect(renderer.root.findByProps({ className: "research-question-surface" }).props.hidden).toBe(false);
    await act(async () => { renderer.unmount(); });
  });

  it("scrolls the newest answer card into view", async () => {
    const thread = {
      id: "thread-scroll",
      title: "滚动研究",
      stock_code: "600000.SH",
      created_at_epoch_ms: 1,
      updated_at_epoch_ms: 2,
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) return Promise.resolve({
        schema_version: 2,
        document_count: 1,
        chunk_count: 1,
        unread_count: 0,
        retrieval: { vector: { ready: false } },
      });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [thread] });
      return Promise.resolve({});
    });
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/detail") return Promise.resolve({ answers: [] });
      if (path === "/api/research/query") return Promise.resolve({ answer: "最新回答", citations: [] });
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    let answerMock: { scrollIntoView: ReturnType<typeof vi.fn>; className?: string } | undefined;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={configuredLlmSettings}
        watchlist={[{ code: "600000.SH", name: "浦发银行" }]}
        initialCode="600000.SH" />, {
        createNodeMock: (element) => {
          const props = element.props as { className?: string };
          if (element.type === "article") {
            answerMock ||= { scrollIntoView: vi.fn(), className: props.className };
            answerMock.className = props.className;
            return answerMock;
          }
          return { scrollIntoView: vi.fn(), className: props.className, querySelectorAll: () => [], querySelector: () => null, focus: vi.fn() };
        },
      });
    });
    await openQuestions(renderer);
    const composer = renderer.root.findByProps({ className: "research-composer" });
    await act(async () => {
      composer.findByType("textarea").props.onChange({ target: { value: "新问题" } });
    });
    await act(async () => {
      composer.props.onSubmit({ preventDefault: vi.fn() });
      await Promise.resolve();
      await Promise.resolve();
    });
    const answer = renderer.root.find((node) => node.type === "article"
      && node.props.className.includes("research-answer"));
    expect(answerMock).toBe(answer.instance);
    expect(answerMock?.scrollIntoView).toHaveBeenCalledWith({ block: "end", behavior: "smooth" });
    await act(async () => { renderer.unmount(); });
  });

  it("labels official policy messages with their mapping scope", async () => {
    const policyMessage: ResearchMessage = {
      ...message,
      id: "policy-message",
      title: "国务院发布电池产业支持政策",
      source_tier: "policy_official",
      scope_type: "industry",
      scope_tags: ["电池"],
      mapped_stock_codes: ["600000.SH"],
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) return Promise.resolve({
        schema_version: 2, document_count: 1, chunk_count: 1, unread_count: 1,
        messages: [policyMessage], retrieval: { vector: { ready: false } },
      });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [policyMessage] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null}
        watchlist={[{ code: "600000.SH", name: "浦发银行" }]} initialCode="600000.SH" />);
    });
    const policyEvent = renderer.root.find((node) => node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-event"));
    expect(textOf(policyEvent)).not.toContain("官方政策");
    expect(textOf(policyEvent)).not.toContain("行业 · 电池");
    expect(textOf(renderer.toJSON())).toContain("公司公告");
    await act(async () => { await policyEvent.props.onClick(); });
    const details = renderer.root.findByProps({ className: "research-event-detail" });
    expect(textOf(details)).toContain("官方政策");
    expect(textOf(details)).toContain("行业");
    expect(textOf(details)).toContain("电池");
    await act(async () => { renderer.unmount(); });
  });

  it("exposes a visible label for the research question input", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} />);
    });

    await openQuestions(renderer);
    const textarea = renderer.root.findByType("textarea");
    expect(textarea.props.id).toBeTruthy();
    const label = renderer.root.find((node) =>
      node.type === "label" && node.props.htmlFor === textarea.props.id
    );
    expect(textOf(label)).toContain("研究问题");
    await act(async () => { renderer.unmount(); });
  });

  it("moves the research-only risk boundary to the send affordance and empty footer", async () => {
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) return Promise.resolve({
        schema_version: 2, document_count: 0, chunk_count: 0, unread_count: 0,
        retrieval: { vector: { ready: false } },
      });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} />);
    });

    await openQuestions(renderer);
    const send = renderer.root.find((node) => node.type === "button"
      && node.props.className === "research-composer-send");
    expect(send.props.title).toContain("仅供研究，不构成投资建议");
    expect(send.props["aria-label"]).toContain("仅供研究，不构成投资建议");
    expect(renderer.root.findAllByProps({ className: "research-empty-boundary" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: "research-risk-boundary" })).toHaveLength(1);
    expect(textOf(renderer.root.findByProps({ className: "research-risk-boundary" })))
      .toBe("仅供研究，不构成投资建议。");
    await act(async () => { renderer.unmount(); });
  });

  it("omits the inner research title bar when the workspace header owns the actions", async () => {
    const onHeaderToolsChange = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} embedded onHeaderToolsChange={onHeaderToolsChange} />);
    });
    expect(renderer.root.findAllByProps({ className: "research-topbar" })).toHaveLength(0);
    expect(textOf(renderer.toJSON())).not.toContain("BM25");
    expect(renderer.root.findAllByProps({ className: "research-eyebrow" })).toHaveLength(0);
    expect(textOf(renderer.root.findByProps({ className: "research-risk-boundary" }))).toBe("仅供研究，不构成投资建议。");
    expect(onHeaderToolsChange).toHaveBeenCalled();
    const tools = onHeaderToolsChange.mock.calls.at(-1)?.[0];
    expect(tools.vectorReady).toBe(false);
    expect(typeof tools.onRefresh).toBe("function");
    expect(typeof tools.onOpenKnowledge).toBe("function");
    await act(async () => { renderer.unmount(); });
  });

  it("reads the HK research index from the HK workspace", async () => {
    const onHeaderToolsChange = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel market="hk" llmSettings={null} embedded onHeaderToolsChange={onHeaderToolsChange} />);
    });
    const tools = onHeaderToolsChange.mock.calls.at(-1)?.[0];
    await act(async () => tools.onOpenKnowledge());

    expect(getJson).toHaveBeenCalledWith("/api/research/index-status?market=hk");
    await act(async () => renderer.unmount());
  });

  it("uses a single-row mobile composer with an embedded send button", async () => {
    Object.assign(window, { matchMedia: vi.fn(() => ({matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()})) });
    tauriMocks.mobile = true;
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} />);
    });

    await openQuestions(renderer);
    const row = renderer.root.findByProps({ className: "research-composer-row" });
    expect(row.findAllByType("textarea")).toHaveLength(1);
    expect(row.findAll((node) => node.type === "button"
      && node.props.className === "research-composer-send")).toHaveLength(1);
    expect(renderer.root.findByType("textarea").props.placeholder).toContain("询问公告、财务或消息");
    await act(async () => { renderer.unmount(); });
  });

  it("keeps today's dated brief and four stats visible without a disclosure", async () => {
    const today = sentimentCivilDate(Date.now()) || new Date().toISOString().slice(0, 10);
    const dated: ResearchMessage = { ...message, published_at: `${today}T08:00:00+08:00`, sentiment: "positive" };
    getJson.mockImplementation((path: string) => path.includes("/messages")
      ? Promise.resolve({ items: [dated] })
      : path.includes("/overview") ? Promise.resolve({ schema_version: 2, document_count: 7, chunk_count: 12,
        unread_count: 1, messages: [dated], retrieval: { vector: { ready: false } } })
        : Promise.resolve({ items: [] }));
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} />);
    });

    const brief = renderer.root.findByProps({ className: "research-daily-brief" });
    expect(brief.type).toBe("section");
    expect(textOf(brief)).toContain("今日摘要");
    expect(textOf(brief)).toContain(today);
    expect(textOf(brief)).toContain("今日新增 1 条");
    expect(
      brief.findAll(
        (node) => typeof node.props.className === "string" && node.props.className.split(/\s+/).includes("research-brief-stat"),
      ),
    ).toHaveLength(4);
    expect(textOf(brief)).toContain("待核查");
    expect(textOf(brief)).toContain("利好");
    expect(renderer.root.findAll((node) => node.props.className === "research-daily-brief")).toHaveLength(1);
    await act(async () => { renderer.unmount(); });
  });

  it("keeps direct evidence on desktop in a dock and leaves modal semantics on mobile", async () => {
    Object.assign(window, { matchMedia: (query: string) => ({
      matches: query === "(min-width: 1280px)", addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }) });
    const citation: ResearchCitation = {
      citation_id: "C1",
      document_id: "doc-1",
      chunk_id: "chunk-1",
      title: "直接证据",
      excerpt: "原文摘录",
      source_tier: "filing",
      source_name: "公告",
      lexical_score: 0.9,
      retrieval_score: 0.9,
    };
    const item: ResearchMessage = {
      ...message,
      url: "https://example.test/filing",
      summary: "支持结论 [C1]",
      citations: [citation],
    };
    getJson.mockImplementation(async (path: string) => path.includes("/messages") ? { items: [item] }
      : path.includes("/overview") ? { schema_version: 2, document_count: 1, chunk_count: 1,
        unread_count: 0, messages: [item], retrieval: { vector: { ready: false } } } : { items: [] });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel initialCode="600000.SH" />); });
    const eventButton = renderer.root.find(
      (node) => node.type === "button" && typeof node.props.className === "string" && node.props.className.split(/\s+/).includes("research-event"),
    );
    await act(async () => eventButton.props.onClick());
    const citationLinks = renderer.root.findByProps({ className: "research-event-citation-links" });
    const citationButton = citationLinks.findAllByType("button")[0];
    await act(async () => citationButton.props.onClick());
    const dock = renderer.root.findByProps({ className: "research-evidence-dock" });
    expect(dock.type).toBe("aside");
    expect(dock.props["aria-label"]).toBe("引用证据检查器");
    expect(
      renderer.root.find(
        (node) => typeof node.props.className === "string" && node.props.className.split(/\s+/).includes("research-columns-with-evidence"),
      ),
    ).toBeTruthy();
    expect(renderer.root.findAll((node) => node.props.role === "dialog" && node.props["aria-label"] === "引用证据检查器")).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("keeps the compatibility evidence view available to the agent page", () => {
    const html = renderToStaticMarkup(
      <NewsRagView
        result={{
          sentiment_groups: {
            positive: [{ title: "公告证据", summary: "已披露事项", source_tier: "filing" }],
            negative: [],
            mixed: [],
            uncertain: [],
          },
        } as never}
      />,
    );
    expect(html).toContain("消息证据");
    expect(html).toContain("公告证据");
  });

  it("queries local research evidence and shows the risk boundary without a model", async () => {
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/create") {
        return Promise.resolve({
          id: "thread-local",
          title: "本地研究",
          stock_code: "",
          created_at_epoch_ms: 1,
          updated_at_epoch_ms: 1,
        });
      }
      if (path === "/api/research/query") {
        return Promise.resolve({
          id: "answer-local",
          answer: "本地证据回答",
          citations: [],
        });
      }
      return Promise.resolve({});
    });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel llmSettings={null} />); });
    await openQuestions(renderer);
    expect(textOf(renderer.toJSON())).toContain("未配置模型，将只用已导入资料回答");

    const composer = renderer.root.find((node) => node.type === "form"
      && node.props.className === "research-composer");
    await act(async () => {
      composer.findByType("textarea").props.onChange({ target: { value: "hi" } });
    });
    await act(async () => {
      await composer.props.onSubmit({ preventDefault: vi.fn() });
    });

    expect(postJson).toHaveBeenCalledWith("/api/research/threads/create", {
      title: "综合研究",
      stock_code: null,
    });
    const queryCall = postJson.mock.calls.find(([path]) => path === "/api/research/query");
    expect(queryCall?.[1]).toMatchObject({
      query: "hi",
      stock_code: null,
      thread_id: "thread-local",
      top_k: 8,
    });
    expect(queryCall?.[1]?.llm).toBeUndefined();
    expect(textOf(renderer.toJSON())).toContain("本地证据回答");
    expect(textOf(renderer.toJSON())).toContain("仅供研究，不构成投资建议。");
    expect(textOf(renderer.toJSON())).not.toContain("BM25");
    await act(async () => { renderer.unmount(); });
  });

  it("offers pack import and rollback on Android without desktop-only maintenance", async () => {
    tauriMocks.mobile = true;
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={null}
          watchlist={[{ code: "600000.SH", name: "浦发银行" }]}
          initialCode="600000.SH"
        />,
      );
    });

    await act(async () => renderer.root.findByProps({ "aria-label": "更多研究操作" }).props.onClick());
    const knowledgeButton = renderer.root.find(node => node.type === "button" && textOf(node) === "知识库管理");
    await act(async () => knowledgeButton.props.onClick());
    const drawerText = textOf(renderer.toJSON());
    expect(drawerText).toContain("导入 SQLite v2 / 旧版包");
    expect(drawerText).toContain("回滚导入");
    expect(drawerText).not.toContain("公网 HTTPS 地址");
    expect(drawerText).not.toContain("重建 FTS");
    expect(drawerText).not.toContain("生成向量");
    await act(async () => {
      renderer.unmount();
    });
  });

  it("rejects oversized files before reading them", () => {
    expect(() => validateResearchFile(
      { name: "too-large.pdf", size: 25 * 1024 * 1024 + 1 },
      "/api/research/import-pdf",
    )).toThrow("25 MB");
    expect(() => validateResearchFile(
      { name: "portable.sqlite", size: 25 * 1024 * 1024 + 1 },
      "/api/research/pack/import",
    )).not.toThrow();
    expect(() => validateResearchFile(
      { name: "too-large.sqlite", size: 64 * 1024 * 1024 + 1 },
      "/api/research/pack/import",
    )).toThrow("64 MB");
  });

  it("surfaces skipped PDF pages as an OCR warning", () => {
    expect(researchOperationNotice({
      kind: "pdf",
      page_count: 4,
      extracted_page_count: 2,
      skipped_pages: [2, 4],
      ocr_required: true,
    })).toEqual({
      tone: "warning",
      text: "已导入 2/4 页；第 2、4 页没有可提取文本，需要 OCR 后重新导入。",
    });
  });

  it("does not let a slower previous stock request replace the current workspace", async () => {
    const pendingB = deferred<{ items: ResearchMessage[] }>();
    const messageB: ResearchMessage = {
      ...message,
      id: "message-b",
      stock_code: "000001.SZ",
      title: "平安银行旧请求结果",
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({
          schema_version: 2,
          document_count: 2,
          chunk_count: 2,
          unread_count: 2,
          retrieval: { vector: { ready: false } },
        });
      }
      if (path.includes("stock_code=000001.SZ")) return pendingB.promise;
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [message] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={null}
          watchlist={[
            { code: "600000.SH", name: "浦发银行" },
            { code: "000001.SZ", name: "平安银行" },
          ]}
          initialCode="600000.SH"
        />,
      );
    });
    const stockButton = (code: string) => renderer.root.find((node) =>
      node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-stock-row")
      && textOf(node).includes(code),
    );
    await act(async () => { stockButton("000001.SZ").props.onClick(); });
    await act(async () => { stockButton("600000.SH").props.onClick(); });
    pendingB.resolve({ items: [messageB] });
    await act(async () => { await pendingB.promise; });

    const rendered = textOf(renderer.toJSON());
    expect(rendered).toContain("公司发布年度业绩预告");
    expect(rendered).not.toContain("平安银行旧请求结果");
    await act(async () => { renderer.unmount(); });
  });

  it("clears the prior stock evidence while the newly selected inbox is loading", async () => {
    const pendingMessages = deferred<{ items: ResearchMessage[] }>();
    const messageB: ResearchMessage = {
      ...message,
      id: "message-b-loading",
      stock_code: "000001.SZ",
      title: "平安银行新股票消息",
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({
          schema_version: 2,
          document_count: 1,
          chunk_count: 1,
          unread_count: 1,
          messages: [message],
          retrieval: { vector: { ready: false } },
        });
      }
      if (path.includes("stock_code=000001.SZ")) return pendingMessages.promise;
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [message] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} watchlist={[
        { code: "600000.SH", name: "浦发银行" },
        { code: "000001.SZ", name: "平安银行" },
      ]} initialCode="600000.SH" />);
    });
    expect(textOf(renderer.toJSON())).toContain("公司发布年度业绩预告");

    const targetStock = renderer.root.find((node) => node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-stock-row")
      && textOf(node).includes("000001.SZ"));
    await act(async () => { targetStock.props.onClick(); });

    const loadingMarkup = textOf(renderer.toJSON());
    expect(loadingMarkup).toContain("正在打开研究消息中心");
    expect(loadingMarkup).not.toContain("公司发布年度业绩预告");
    expect(renderer.root.findAllByProps({ className: "research-empty" })).toHaveLength(0);
    await act(async () => { pendingMessages.resolve({ items: [messageB] }); });
    expect(textOf(renderer.toJSON())).toContain("平安银行新股票消息");
    await act(async () => { renderer.unmount(); });
  });

  it("does not let an old manual refresh reclaim the workspace after switching stocks", async () => {
    const pendingRefresh = deferred<Record<string, never>>();
    const messageB: ResearchMessage = {
      ...message,
      id: "message-b-current",
      stock_code: "000001.SZ",
      title: "平安银行当前消息",
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({
          schema_version: 2,
          document_count: 2,
          chunk_count: 2,
          unread_count: 2,
          retrieval: { vector: { ready: false } },
        });
      }
      if (path.includes("stock_code=000001.SZ")) return Promise.resolve({ items: [messageB] });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [message] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/refresh") return pendingRefresh.promise;
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={null}
          watchlist={[
            { code: "600000.SH", name: "浦发银行" },
            { code: "000001.SZ", name: "平安银行" },
          ]}
          initialCode="600000.SH"
        />,
      );
    });
    const refreshButton = renderer.root.find((node) =>
      node.type === "button" && textOf(node) === "更新",
    );
    await act(async () => { refreshButton.props.onClick(); });
    const targetStock = renderer.root.find((node) =>
      node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-stock-row")
      && textOf(node).includes("000001.SZ"),
    );
    await act(async () => { targetStock.props.onClick(); });
    pendingRefresh.resolve({});
    await act(async () => { await pendingRefresh.promise; });

    const rendered = textOf(renderer.toJSON());
    expect(rendered).toContain("平安银行当前消息");
    expect(rendered).not.toContain("公司发布年度业绩预告");
    await act(async () => { renderer.unmount(); });
  });

  it("does not append a slower previous-stock answer after switching stocks", async () => {
    const pendingAnswer = deferred<{ answer: string; citations: never[] }>();
    const threadA = {
      id: "thread-a",
      title: "浦发研究",
      stock_code: "600000.SH",
      created_at_epoch_ms: 1,
      updated_at_epoch_ms: 2,
    };
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({
          schema_version: 2,
          document_count: 1,
          chunk_count: 1,
          unread_count: 0,
          retrieval: { vector: { ready: false } },
        });
      }
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [threadA] });
      return Promise.resolve({});
    });
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/detail") return Promise.resolve({ answers: [] });
      if (path === "/api/research/query") return pendingAnswer.promise;
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={configuredLlmSettings}
          watchlist={[
            { code: "600000.SH", name: "浦发银行" },
            { code: "000001.SZ", name: "平安银行" },
          ]}
          initialCode="600000.SH"
        />,
      );
    });
    await openQuestions(renderer);
    const composer = renderer.root.find((node) => node.type === "form"
      && node.props.className === "research-composer");
    const textarea = composer.findByType("textarea");
    await act(async () => { textarea.props.onChange({ target: { value: "旧股票问题" } }); });
    await act(async () => { composer.props.onSubmit({ preventDefault: vi.fn() }); });
    const targetStock = renderer.root.find((node) =>
      node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-stock-row")
      && textOf(node).includes("000001.SZ"),
    );
    await act(async () => { targetStock.props.onClick(); });
    pendingAnswer.resolve({ answer: "不应出现的旧股票回答", citations: [] });
    await act(async () => { await pendingAnswer.promise; });

    expect(textOf(renderer.toJSON())).not.toContain("不应出现的旧股票回答");
    await act(async () => { renderer.unmount(); });
  });

  it("does not continue a query when its thread creation becomes stale", async () => {
    const pendingThread = deferred<{
      id: string;
      title: string;
      stock_code: string;
      created_at_epoch_ms: number;
      updated_at_epoch_ms: number;
    }>();
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/create") return pendingThread.promise;
      return Promise.resolve({});
    });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={configuredLlmSettings}
          watchlist={[
            { code: "600000.SH", name: "浦发银行" },
            { code: "000001.SZ", name: "平安银行" },
          ]}
          initialCode="600000.SH"
        />,
      );
    });
    await openQuestions(renderer);
    const composer = renderer.root.find((node) => node.type === "form"
      && node.props.className === "research-composer");
    await act(async () => {
      composer.findByType("textarea").props.onChange({ target: { value: "需要新会话" } });
    });
    await act(async () => { composer.props.onSubmit({ preventDefault: vi.fn() }); });
    const targetStock = renderer.root.find((node) =>
      node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-stock-row")
      && textOf(node).includes("000001.SZ"),
    );
    await act(async () => { targetStock.props.onClick(); });
    pendingThread.resolve({
      id: "stale-thread",
      title: "过期会话",
      stock_code: "600000.SH",
      created_at_epoch_ms: 1,
      updated_at_epoch_ms: 1,
    });
    await act(async () => { await pendingThread.promise; });

    expect(postJson).not.toHaveBeenCalledWith("/api/research/query", expect.anything());
    expect(textOf(renderer.toJSON())).not.toContain("过期会话");
    await act(async () => { renderer.unmount(); });
  });

  it("loads the matching research thread after switching stocks", async () => {
    const threads = [
      {
        id: "thread-a",
        title: "浦发研究",
        stock_code: "600000.SH",
        created_at_epoch_ms: 1,
        updated_at_epoch_ms: 2,
      },
      {
        id: "thread-b",
        title: "平安研究",
        stock_code: "000001.SZ",
        created_at_epoch_ms: 1,
        updated_at_epoch_ms: 3,
      },
    ];
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({
          schema_version: 2,
          document_count: 1,
          chunk_count: 1,
          unread_count: 0,
          messages: [],
          retrieval: { vector: { ready: false } },
        });
      }
      if (path.startsWith("/api/research/messages")) {
        return Promise.resolve({ items: [] });
      }
      if (path === "/api/research/threads") return Promise.resolve({ items: threads });
      return Promise.resolve({});
    });
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/detail") return Promise.resolve({ answers: [] });
      return Promise.resolve({});
    });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NewsRagPanel
          llmSettings={null}
          watchlist={[
            { code: "600000.SH", name: "浦发银行" },
            { code: "000001.SZ", name: "平安银行" },
          ]}
          initialCode="600000.SH"
        />,
      );
    });
    expect(postJson).toHaveBeenCalledWith("/api/research/threads/detail", {
      thread_id: "thread-a",
    });

    const targetStock = renderer.root.find((node) =>
      node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("research-stock-row")
      && textOf(node).includes("000001.SZ"),
    );
    await act(async () => {
      targetStock.props.onClick();
    });

    expect(postJson).toHaveBeenCalledWith("/api/research/threads/detail", {
      thread_id: "thread-b",
    });
    await act(async () => {
      renderer.unmount();
    });
  });

  it("deletes a research thread after confirmation and clears its active answers", async () => {
    const thread = {
      id: "thread-delete",
      title: "待删除会话",
      stock_code: "",
      created_at_epoch_ms: 1,
      updated_at_epoch_ms: 2,
    };
    let deleted = false;
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({ schema_version: 2, document_count: 0, chunk_count: 0,
          unread_count: 0, retrieval: { vector: { ready: false } } });
      }
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path === "/api/research/threads") return Promise.resolve({ items: deleted ? [] : [thread] });
      return Promise.resolve({});
    });
    postJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads/detail") {
        return Promise.resolve({ answers: [{ id: "answer-1", question: "旧问题", answer: "旧回答", citations: [] }] });
      }
      if (path === "/api/research/threads/delete") {
        deleted = true;
        return Promise.resolve({ deleted: 1 });
      }
      return Promise.resolve({});
    });
    vi.stubGlobal("window", { setInterval: vi.fn(() => 1), clearInterval: vi.fn() });

    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel llmSettings={null} />); });
    await openQuestions(renderer);
    expect(textOf(renderer.toJSON())).toContain("旧回答");
    const deleteButton = renderer.root.findByProps({
      "aria-label": "删除研究会话：待删除会话",
    });
    await act(async () => { deleteButton.props.onClick(); });
    expect(textOf(renderer.toJSON())).toContain("确认删除？");
    await act(async () => { deleteButton.props.onClick(); });
    expect(postJson).toHaveBeenCalledWith("/api/research/threads/delete", {
      thread_id: "thread-delete",
    });
    expect(textOf(renderer.toJSON())).not.toContain("旧回答");
    await act(async () => { renderer.unmount(); });
  });

  it("requires a second in-app confirmation before deleting a research thread", async () => {
    const thread = {
      id: "thread-cancel",
      title: "保留会话",
      stock_code: "",
      created_at_epoch_ms: 1,
      updated_at_epoch_ms: 2,
    };
    getJson.mockImplementation((path: string) => {
      if (path === "/api/research/threads") return Promise.resolve({ items: [thread] });
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({ schema_version: 2, document_count: 0, chunk_count: 0,
          unread_count: 0, retrieval: { vector: { ready: false } } });
      }
      return Promise.resolve({});
    });
    vi.stubGlobal("window", { setInterval: vi.fn(() => 1), clearInterval: vi.fn() });
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<NewsRagPanel llmSettings={null} />); });
    await openQuestions(renderer);
    const deleteButton = renderer.root.findByProps({
      "aria-label": "删除研究会话：保留会话",
    });
    await act(async () => { deleteButton.props.onClick(); });
    expect(textOf(renderer.toJSON())).toContain("确认删除？");
    expect(postJson).not.toHaveBeenCalledWith("/api/research/threads/delete", expect.anything());
    expect(textOf(renderer.toJSON())).toContain("保留会话");
    await act(async () => { renderer.unmount(); });
  });

  it("sends an empty watchlist to screening instead of asking for a stock that is not there", async () => {
    getJson.mockImplementation((path: string) => {
      if (path.startsWith("/api/research/overview")) {
        return Promise.resolve({ schema_version: 2, document_count: 0, chunk_count: 0, unread_count: 0, retrieval: { vector: { ready: false } } });
      }
      if (path.startsWith("/api/research/messages")) return Promise.resolve({ items: [] });
      if (path === "/api/research/threads") return Promise.resolve({ items: [] });
      return Promise.resolve({});
    });
    const onGoToScreen = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<NewsRagPanel llmSettings={null} watchlist={[]} onGoToScreen={onGoToScreen} />);
    });
    await act(async () => { await Promise.resolve(); });
    const rendered = textOf(renderer.toJSON());
    expect(rendered).toContain("先去选股");
    expect(rendered).toContain("去选股收藏");
    expect(rendered).not.toContain("选择一只自选股并立即更新");
    const button = renderer.root.find((node) => node.type === "button" && textOf(node).includes("去选股收藏"));
    await act(async () => { button.props.onClick(); });
    expect(onGoToScreen).toHaveBeenCalled();
    await act(async () => { renderer.unmount(); });
  });

});

it("labels historical citations whose original evidence is unavailable", () => {
  const citation = {citation_id:"C1",document_id:"d1",chunk_id:"c1",title:"历史证据",excerpt:"旧内容",source_tier:"filing" as const,source_name:"公告",lexical_score:1,retrieval_score:1,unavailable:true};
  expect(renderToStaticMarkup(<EvidenceInspector citation={citation} />)).toContain("原证据不可用");
});
