import type { ReactElement } from "react";
import { WorkspaceProvider, WorkspaceCredentialsReady } from "../../hooks/useWorkspace";
import { workspaceTestHarness } from "../../test/workspace";
let workspaceTest = workspaceTestHarness();
function create(element: ReactElement, options?: Parameters<typeof createRenderer>[1]) { return createRenderer(<WorkspaceProvider store={workspaceTest.store}>{element}</WorkspaceProvider>, options); }
import { act, create as createRenderer, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmSettings } from "../../types";
import type { AgentRunDrawerProps } from "./AgentRunDrawer";

const tauriMocks = vi.hoisted(() => ({
  buildTauriAgentPayload: vi.fn(),
  getTauriInvoke: vi.fn(),
  getTauriListen: vi.fn(),
  isTauriRuntime: vi.fn(),
  postJson: vi.fn(),
  getJson: vi.fn(),
}));

const drawerMock = vi.hoisted(() => ({
  failure: false,
  props: undefined as AgentRunDrawerProps | undefined,
}));
vi.mock("../../lib/tauri", () => tauriMocks);
vi.mock("react-dom", () => ({ createPortal: (children: unknown) => children }));

vi.mock("./AgentRunDrawer", () => ({
  AgentRunDrawer: (props: AgentRunDrawerProps) => {
    drawerMock.props = props;
    if (!props.open) return null;
    return (
      <div className="agent-run-drawer-mock">
        {drawerMock.failure && <div role="alert">ledger replay failed</div>}
      </div>
    );
  },
}));

import { AgentPanel, resetAgentConversationDeletionCoordinatorForTests } from "./AgentPanel";

interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  runId?: string;
}

interface StoredConversation {
  id: string;
  title: string;
  mode: "quick" | "expert" | "research";
  messages: StoredMessage[];
  createdAt: number;
  updatedAt: number;
}

const storage = new Map<string, string>();
const ledgerDeletionPrefix = "stock-optimizer-agent-failed-ledger-deletion:";
const renderers = new Set<ReactTestRenderer>();
const onLlmSettingsChange = vi.fn();
const onWatchlistChange = vi.fn();
const watchlist = [{ code: "000001.SZ", name: "平安银行" }];
const unlistenMock = vi.fn();
const invokeMock = vi.fn();
const storageHandlers = new Set<(event: { key: string | null }) => void>();
let streamHandler: ((event: unknown) => void) | undefined;

const baseProps = {
  llmSettings: {
    active_provider_id: "test",
    providers: [{ id: "test", name: "Test", provider: "openai-compatible", model: "test-model", api_key: "test-key" }],
  },
  onLlmSettingsChange,
  watchlist,
  onWatchlistChange,
};

function conversation(
  id: string,
  title: string,
  messages: StoredMessage[] = [],
  updatedAt = 1,
): StoredConversation {
  return { id, title, mode: "quick", messages, createdAt: 1, updatedAt };
}

function seedConversations(conversations: StoredConversation[], activeConversationId = conversations[0]?.id || "") {
  storage.set("stock-optimizer-agent-conversations", JSON.stringify(conversations));
  storage.set("stock-optimizer-agent-active-conversation", activeConversationId);
}

async function renderPanel(llmSettings: LlmSettings | null = baseProps.llmSettings, options?: Parameters<typeof createRenderer>[1]) {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(<AgentPanel {...baseProps} llmSettings={llmSettings} />, options);
  });
  renderers.add(renderer!);
  return renderer!;
}

function hasClass(node: ReactTestInstance, className: string) {
  return typeof node.props.className === "string" && node.props.className.split(" ").includes(className);
}

function buttonWithClass(renderer: ReactTestRenderer, className: string) {
  return renderer.root.find((node) => node.type === "button" && hasClass(node, className));
}

function buttonsWithClass(renderer: ReactTestRenderer, className: string) {
  return renderer.root.findAll((node) => node.type === "button" && hasClass(node, className));
}

function nodeText(node: ReactTestInstance): string {
  return node.children.map((child) => typeof child === "string" ? child : nodeText(child)).join("");
}

function deferred<T>() {
  let resolve: (value: T) => void;
  let reject: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject: reject!, resolve: resolve! };
}

function localStorageDouble(shouldThrow?: (key: string) => boolean) {
  return {
    get length() {
      return storage.size;
    },
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (shouldThrow?.(key)) throw new Error("quota exceeded");
      storage.set(key, value);
    },
    removeItem: (key: string) => storage.delete(key),
  };
}

function storedLedgerDeletionIds() {
  return Array.from(storage.keys())
    .filter((key) => key.startsWith(ledgerDeletionPrefix) && storage.get(key) === "pending")
    .map((key) => decodeURIComponent(key.slice(ledgerDeletionPrefix.length)))
    .sort();
}

async function beginDeferredSend(renderer: ReactTestRenderer, request: Promise<unknown>) {
  invokeMock.mockReturnValueOnce(request);
  const textarea = renderer.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: "run agent" } });
  });

  let sendPromise: Promise<void> | undefined;
  act(() => {
    sendPromise = buttonWithClass(renderer, "send-btn").props.onClick();
  });
  await Promise.resolve();
  expect(streamHandler).toBeTypeOf("function");
  expect(invokeMock).toHaveBeenCalledTimes(1);
  return { sendPromise: sendPromise! };
}

beforeEach(() => {
  workspaceTest = workspaceTestHarness({ getItem: key => typeof localStorage === "undefined" ? null : localStorage.getItem(key) });
  resetAgentConversationDeletionCoordinatorForTests();
  storage.clear();
  storageHandlers.clear();
  streamHandler = undefined;
  drawerMock.failure = false;
  drawerMock.props = undefined;
  unlistenMock.mockReset();
  invokeMock.mockReset();
  onLlmSettingsChange.mockReset();
  onWatchlistChange.mockReset();
  tauriMocks.buildTauriAgentPayload.mockReset().mockImplementation((payload) => payload);
  tauriMocks.getTauriInvoke.mockReset().mockReturnValue(invokeMock);
  tauriMocks.getTauriListen.mockReset().mockReturnValue(vi.fn(async (
    _event: string,
    handler: (event: unknown) => void,
  ) => {
    streamHandler = handler;
    return unlistenMock;
  }));
  tauriMocks.isTauriRuntime.mockReset().mockReturnValue(true);
  tauriMocks.postJson.mockReset().mockResolvedValue({ deleted: 0 });
  tauriMocks.getJson.mockReset().mockResolvedValue({ run: null });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("crypto", { randomUUID: () => "run-generated" });
  vi.stubGlobal("localStorage", localStorageDouble());
  vi.stubGlobal("window", {
    location: { href: "http://localhost/" },
    addEventListener: (type: string, handler: (event: { key: string | null }) => void) => {
      if (type === "storage") storageHandlers.add(handler);
    },
    removeEventListener: (type: string, handler: (event: { key: string | null }) => void) => {
      if (type === "storage") storageHandlers.delete(handler);
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }),
  });
});

afterEach(async () => {
  try {
    await act(async () => {
      for (const renderer of renderers) renderer.unmount();
    });
  } finally {
    renderers.clear();
    workspaceTest.store.dispose();
    vi.unstubAllGlobals();
  }
});

describe("AgentPanel run replay interactions", () => {
  const hkResult = { reply: "冻结的腾讯研究 [E1]", evidence_summary: [{ id: "E1", document_id: "filing", title: "冻结公告", stock_codes: ["00700.HK"] }],
    research_context: { market: "hk", stock_code: "00700.HK", snapshot_at_epoch_ms: 1794238200000, source_run_id: "origin",
      evidence: [{ id: "E1", document_id: "filing", title: "冻结公告", stock_codes: ["00700.HK"], remote_export_allowed: false }], data_gaps: [] } };
  async function restoredHkPanel(messages: StoredMessage[] = [{ role: "assistant", content: "历史回答 [E1]", timestamp: 1, runId: "restored-run" }]) {
    await workspaceTest.store.initialize();
    workspaceTest.store.set("hk.agent.conversations", [conversation("hk-chat", "港股历史", messages), conversation("other-chat", "另一聊天")]);
    workspaceTest.store.set("hk.agent.active", "hk-chat");
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<AgentPanel {...baseProps} market="hk" />); });
    renderers.add(renderer);
    return renderer;
  }

  it("hydrates restored completed HK results before a follow-up and keeps workspace rows lightweight", async () => {
    const request = deferred<unknown>();
    tauriMocks.getJson.mockReturnValue(request.promise);
    const renderer = await restoredHkPanel();
    invokeMock.mockResolvedValue({ reply: "继续回答" });
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "它的风险是什么" } }));
    let sendPromise!: Promise<void>;
    await act(async () => { sendPromise = buttonWithClass(renderer, "send-btn").props.onClick(); await Promise.resolve(); });
    expect(invokeMock).not.toHaveBeenCalled();
    await act(async () => {
      request.resolve({ run: { run_id: "restored-run", conversation_id: "hk-chat", status: "completed", result: hkResult } });
      await sendPromise;
    });
    expect(invokeMock).toHaveBeenCalledWith("api_agent_stream", { payload: expect.objectContaining({
      conversation_id: "hk-chat", research_context: expect.objectContaining({ source_run_id: "restored-run", stock_code: "00700.HK",
        evidence: [expect.objectContaining({ document_id: "filing", remote_export_allowed: false })] }) }) });
    expect(nodeText(renderer.root)).toContain("冻结公告");
    const replyCitation = renderer.root.findAllByType("a").find(node => node.props["aria-label"] === "查看证据 E1");
    expect(replyCitation?.props.href).toMatch(/^#agent-evidence-.+-E1$/);
    await act(async () => workspaceTest.store.flush());
    const rows = workspaceTest.snapshot().values["hk.agent.conversations"] as Array<{ messages: Array<Record<string, unknown>> }>;
    expect(rows[0].messages.every(message => !("result" in message))).toBe(true);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "继续比较" } }));
    expect(tauriMocks.getJson).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["failed", "hk-chat", false], ["running", "hk-chat", false], ["unknown", "hk-chat", false],
    ["completed", "other-chat", false], ["completed", undefined, false], ["completed", "hk-chat", true],
  ])("rejects unowned or unavailable ledger results (%s, %s, unavailable=%s)", async (status, owner, unavailable) => {
    tauriMocks.getJson.mockResolvedValue({ run: { run_id: "restored-run", conversation_id: owner, status,
      ...(unavailable ? { result: null } : { result: hkResult }) } });
    const renderer = await restoredHkPanel();
    expect(nodeText(renderer.root)).not.toContain("冻结公告");
    invokeMock.mockResolvedValue({ reply: "fresh" });
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "继续研究" } }));
    await act(async () => { await buttonWithClass(renderer, "send-btn").props.onClick(); });
    const payload = invokeMock.mock.calls.at(-1)?.[1]?.payload;
    expect(payload).not.toHaveProperty("research_context");
  });

  it("discards hydration after switching chats and aborts the old request", async () => {
    const request = deferred<unknown>();
    tauriMocks.getJson.mockReturnValue(request.promise);
    const renderer = await restoredHkPanel();
    await act(async () => workspaceTest.store.set("hk.agent.active", "other-chat"));
    expect(tauriMocks.getJson.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => { request.resolve({ run: { run_id: "restored-run", conversation_id: "hk-chat", status: "completed", result: hkResult } }); await request.promise; });
    expect(nodeText(renderer.root)).not.toContain("冻结公告");
    const rows = workspaceTest.store.get<Array<{ id: string; messages: Array<Record<string, unknown>> }>>("hk.agent.conversations", []);
    expect(rows.find(row => row.id === "hk-chat")?.messages[0]).not.toHaveProperty("result");
  });

  it("cancels a follow-up waiting for hydration without starting a native run", async () => {
    const request = deferred<unknown>();
    tauriMocks.getJson.mockReturnValue(request.promise);
    const renderer = await restoredHkPanel();
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "继续研究" } }));
    let sendPromise!: Promise<void>;
    await act(async () => { sendPromise = buttonWithClass(renderer, "send-btn").props.onClick(); await Promise.resolve(); });
    await act(async () => buttonWithClass(renderer, "send-btn").props.onClick());
    expect(nodeText(renderer.root)).toContain("已取消。");
    expect(buttonWithClass(renderer, "send-btn").props["aria-label"]).toBe("发送");
    await act(async () => { request.resolve({ run: { run_id: "restored-run", conversation_id: "hk-chat", status: "completed", result: hkResult } }); await sendPromise; });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(nodeText(renderer.root)).toContain("已取消。");
  });

  it("discards hydration after switching markets", async () => {
    const request = deferred<unknown>();
    tauriMocks.getJson.mockReturnValue(request.promise);
    const renderer = await restoredHkPanel();
    await act(async () => renderer.update(<WorkspaceProvider store={workspaceTest.store}><AgentPanel {...baseProps} market="cn" /></WorkspaceProvider>));
    expect(tauriMocks.getJson.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => { request.resolve({ run: { run_id: "restored-run", conversation_id: "hk-chat", status: "completed", result: hkResult } }); await request.promise; });
    const rows = workspaceTest.store.get<Array<{ id: string; messages: Array<Record<string, unknown>> }>>("hk.agent.conversations", []);
    expect(rows.find(row => row.id === "hk-chat")?.messages[0]).not.toHaveProperty("result");
    expect(nodeText(renderer.root)).not.toContain("冻结公告");
  });

  it("keeps available in-memory snapshots immediate and skips failed and unbounded run references", async () => {
    const renderer = await restoredHkPanel([
      { role: "assistant", content: "取消回答", timestamp: 1, runId: "cancelled", error: true } as StoredMessage,
      { role: "assistant", content: "过长标识", timestamp: 2, runId: "中".repeat(100) },
      { role: "assistant", content: "已有回答 [E1]", timestamp: 3, runId: "in-memory", result: hkResult } as StoredMessage,
    ]);
    invokeMock.mockResolvedValue({ reply: "follow-up" });
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "继续" } }));
    await act(async () => { await buttonWithClass(renderer, "send-btn").props.onClick(); });
    expect(tauriMocks.getJson).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.at(-1)?.[1]?.payload.research_context).toMatchObject({ source_run_id: "in-memory" });
  });

  it("uses the latest live snapshot without waiting for older unresolved ledger history", async () => {
    const request = deferred<unknown>();
    tauriMocks.getJson.mockReturnValue(request.promise);
    const renderer = await restoredHkPanel([
      { role: "assistant", content: "更早的历史", timestamp: 1, runId: "old-run" },
      { role: "assistant", content: "已有回答 [E1]", timestamp: 3, runId: "in-memory", result: hkResult } as StoredMessage,
    ]);
    invokeMock.mockResolvedValue({ reply: "follow-up" });
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "继续" } }));
    let sendPromise!: Promise<void>;
    await act(async () => { sendPromise = buttonWithClass(renderer, "send-btn").props.onClick(); await Promise.resolve(); });
    expect(invokeMock.mock.calls.at(-1)?.[1]?.payload.research_context).toMatchObject({ source_run_id: "in-memory" });
    await act(async () => { request.resolve({ run: null }); await sendPromise; });
  });
  it("keeps the Hong Kong assistant conversations and drafts separate and uses HK starter questions", async () => {
    await workspaceTest.store.initialize();
    workspaceTest.store.set("agent.conversations", [conversation("cn-history", "A股历史", [{role:"user",content:"看600519",timestamp:1}])]);
    workspaceTest.store.set("agent.active", "cn-history");
    workspaceTest.store.set("agent.draft:cn-history", "A股未发送草稿");
    await workspaceTest.store.flush();
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<AgentPanel {...baseProps} llmSettings={null} market="hk" watchlist={[{code:"00700.HK",name:"腾讯控股"}]} />); });
    renderers.add(renderer);
    expect(nodeText(renderer.root)).not.toContain("A股历史");
    expect(renderer.root.findByType("textarea").props.value).toBe("");
    expect(nodeText(renderer.root)).toContain("00700");
    expect(nodeText(renderer.root)).not.toContain("600519");
    await act(async () => renderer.root.findByType("textarea").props.onChange({target:{value:"研究腾讯控股"}}));
    await act(async () => workspaceTest.store.flush());
    expect(workspaceTest.snapshot().values["agent.draft:cn-history"]).toBe("A股未发送草稿");
    expect(Object.keys(workspaceTest.snapshot().values).some(key => key.startsWith("hk.agent.draft:"))).toBe(true);
  });

  it("places starter questions in the chat canvas and fills a draft without sending", async () => {
    const focus = vi.fn();
    const renderer = await renderPanel(baseProps.llmSettings, {
      createNodeMock: node => node.type === "textarea" ? { focus } : null,
    });
    const thread = renderer.root.find((node) => hasClass(node, "agent-thread"));
    const emptyState = renderer.root.find(node => node.type === "div" && hasClass(node, "agent-empty-state"));
    const emptyLayout = renderer.root.find(node => node.type === "div" && hasClass(node, "agent-empty-layout"));
    expect(emptyState.parent?.parent).toBe(emptyLayout);
    expect(emptyLayout.parent).toBe(thread);
    const composer = renderer.root.find(node => node.type === "div" && hasClass(node, "agent-composer-card"));
    expect(composer.parent).toBe(emptyLayout);
    expect(nodeText(emptyState)).toContain("有什么可以帮忙？");
    expect(nodeText(emptyState)).not.toContain("示例仅填入");
    const example = renderer.root.find(node => node.type === "button" && node.children.includes("帮我筛选今天值得看的趋势股"));
    await act(async () => example.props.onClick());
    expect(renderer.root.findByType("textarea").props.value).toBe("帮我筛选今天值得看的趋势股");
    expect(focus).toHaveBeenCalledOnce();
    expect(renderer.root.find(node => node.type === "div" && hasClass(node, "agent-composer-card")).parent).toBe(emptyLayout);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("keeps model configuration reachable for a blocked draft with history collapsed", async () => {
    vi.stubGlobal("document", {
      visibilityState: "visible", body: { style: { overflow: "" } },
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", { ...window, requestAnimationFrame: (callback: () => void) => callback() });
    const renderer = await renderPanel(null);
    await act(async () => buttonWithClass(renderer, "agent-rail-toggle").props.onClick());
    const input = renderer.root.findByType("textarea");
    await act(async () => input.props.onChange({ target: { value: "整理近三年财务指标" } }));
    const modes = renderer.root.findByProps({ "aria-label": "对话模式" }).findAllByType("button");
    await act(async () => modes[2].props.onClick());
    expect(buttonWithClass(renderer, "send-btn").props.disabled).toBe(true);
    const trigger = buttonWithClass(renderer, "agent-model-trigger");
    expect(trigger.props["aria-haspopup"]).toBe("dialog");
    expect(nodeText(trigger)).toContain("配置模型");
    expect(nodeText(renderer.root)).toContain("研报模式请先配置模型");
    const currentTarget = { focus: vi.fn() };
    await act(async () => trigger.props.onClick({ currentTarget }));
    expect(renderer.root.findByProps({ "aria-label": "模型连接配置" })).toBeDefined();
    await act(async () => renderer.root.findByProps({ "aria-label": "关闭模型配置" }).props.onClick());
    expect(currentTarget.focus).toHaveBeenCalledOnce();
    await act(async () => modes[0].props.onClick());
    expect(buttonWithClass(renderer, "send-btn").props.disabled).toBe(false);
    expect(input.props.value).toBe("整理近三年财务指标");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each(["portrait", "landscape"])("resizes the %s phone draft and keeps Enter for editing", async orientation => {
    vi.stubGlobal("window", {
      ...window,
      innerHeight: 400,
      matchMedia: (query: string) => ({
        matches: orientation === "portrait" ? query.includes("768px") : query.includes("landscape"),
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      }),
    });
    const textarea = { scrollHeight: 24, style: {} as Record<string, string> };
    const renderer = await renderPanel(baseProps.llmSettings, {
      createNodeMock: node => node.type === "textarea" ? textarea : null,
    });
    const input = renderer.root.findByType("textarea");
    expect(textarea.style.height).toBe("48px");
    textarea.scrollHeight = 200;
    await act(async () => input.props.onChange({ target: { value: "多行问题\n".repeat(8) } }));
    expect(textarea.style).toMatchObject({ height: "120px", overflowY: "auto" });
    const preventDefault = vi.fn();
    await act(async () => input.props.onKeyDown({ key: "Enter", preventDefault }));
    expect(preventDefault).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
    textarea.scrollHeight = 24;
    await act(async () => input.props.onChange({ target: { value: "简短问题" } }));
    expect(textarea.style).toMatchObject({ height: "48px", overflowY: "hidden" });
  });

  it("formats restored answers while leaving questions and unhydrated evidence references literal", async () => {
    seedConversations([conversation("restored", "估值", [
      { role: "user", content: "**原始问题**", timestamp: 1 },
      { role: "assistant", content: "## 估值\n\n**数据不足** [E1]", timestamp: 2 },
    ])]);
    const renderer = await renderPanel();
    expect(nodeText(renderer.root)).toContain("**原始问题**");
    expect(renderer.root.findAllByType("strong").some(node => nodeText(node) === "数据不足")).toBe(true);
    expect(renderer.root.findAllByType("a")).toHaveLength(0);
    expect(nodeText(renderer.root)).toContain("[E1]");
  });

  it.each(["quick", "expert", "research"] as const)(
    "runs the local backend path and shows its risk boundary in %s mode without a model",
    async (mode) => {
    seedConversations([{ ...conversation("conversation-no-api", "New conversation"), mode }]);
    invokeMock.mockResolvedValue({
      reply: "本地工具结果",
      warnings: ["仅供选股研究，不构成投资建议。"],
      harness: {
        profile_id: "deterministic_v1",
        model_used: false,
        model_outcome: "not_requested",
      },
    });
    const renderer = await renderPanel(null);
    expect(nodeText(renderer.root)).toContain("模型未配置；快速模式用本地数据。");
    expect(nodeText(renderer.root)).toContain("配置模型");
    const textarea = renderer.root.findByType("textarea");

    await act(async () => {
      textarea.props.onChange({ target: { value: "hi" } });
    });
    const send = buttonWithClass(renderer, "send-btn");
    if (mode !== "quick") {
      expect(send.props.disabled).toBe(true);
      expect(renderer.root.findAll((node) => node.type === "button" && Boolean(node.parent && hasClass(node.parent, "agent-examples"))).every((button) => button.props.disabled)).toBe(true);
      expect(nodeText(renderer.root)).not.toContain("需要模型");
      await act(async () => {
        await send.props.onClick();
      });
      expect(invokeMock).not.toHaveBeenCalled();
      return;
    }
    await act(async () => {
      await send.props.onClick();
    });

    expect(invokeMock).toHaveBeenCalledWith("api_agent_stream", {
      payload: expect.objectContaining({
        message: "hi",
        mode,
      }),
    });
    expect(invokeMock.mock.calls[0]?.[1]?.payload.llm).toBeUndefined();
    expect(nodeText(renderer.root)).toContain("本地工具结果");
    expect(nodeText(renderer.root)).toContain("仅供选股研究，不构成投资建议。");
    expect(nodeText(renderer.root)).not.toContain("请先配置 API 和模型，再开始 Agent 对话。");
    expect(nodeText(renderer.root)).not.toContain("需要模型");
    },
  );

  it("announces the current task and clears it when the reply arrives", async () => {
    seedConversations([conversation("progress", "观察")]);
    const renderer = await renderPanel();
    const request = deferred<unknown>();
    const { sendPromise } = await beginDeferredSend(renderer, request.promise);
    const status = () => renderer.root.find(node => hasClass(node, "agent-stream-status"));
    expect(status().props.role).toBe("status");
    expect(nodeText(status())).toContain("准备中");
    await act(async () => streamHandler?.({ payload: { run_id: "run-generated", type: "status", stage: "data", label: "核对数据", percent: 36 } }));
    expect(nodeText(status())).toContain("核对数据");
    expect(nodeText(status())).toContain("36%");
    await act(async () => streamHandler?.({ payload: { run_id: "run-generated", type: "tool_start", action: "query" } }));
    await act(async () => streamHandler?.({ payload: { run_id: "run-generated", type: "status", stage: "data", label: "整理数据", percent: 60 } }));
    expect(nodeText(status())).toContain("整理数据");
    expect(nodeText(status())).toContain("60%");
    expect(buttonWithClass(renderer, "send-btn").props["aria-label"]).toBe("停止");
    await act(async () => { request.resolve({ reply: "核对完毕" }); await sendPromise; });
    expect(renderer.root.findAll(node => hasClass(node, "agent-stream-status"))).toHaveLength(0);
    expect(nodeText(renderer.root)).toContain("核对完毕");
  });

  it("sends native cancellation when the user stops an active run", async () => {
    seedConversations([conversation("conversation-running", "Running")]);
    const request = deferred<unknown>();
    const renderer = await renderPanel();
    const { sendPromise } = await beginDeferredSend(renderer, request.promise);

    await act(async () => streamHandler?.({ payload: { run_id: "run-generated", type: "result", response: hkResult } }));

    const stopButton = buttonWithClass(renderer, "send-btn");
    expect(stopButton.props["aria-label"]).toBe("停止");
    await act(async () => {
      stopButton.props.onClick();
      await sendPromise;
    });

    expect(invokeMock).toHaveBeenNthCalledWith(2, "api_agent_cancel", {
      payload: { run_id: "run-generated" },
    });
    expect(nodeText(renderer.root)).toContain("已取消");
    const rows = workspaceTest.store.get<Array<{ messages: Array<{ result?: unknown }> }>>("agent.conversations", []);
    expect(rows[0].messages.at(-1)?.result).toBeUndefined();
  });

  it("opens run history without an initial run and passes the drawer contract", async () => {
    seedConversations([conversation("conversation-1", "Current conversation")]);
    const renderer = await renderPanel();
    const trigger = { focus: vi.fn() } as unknown as HTMLElement;

    const desktopHistory = buttonWithClass(renderer, "agent-thread-history");
    const mobileHistory = buttonWithClass(renderer, "agent-mobile-history");
    expect(desktopHistory.props).toMatchObject({ "aria-label": "复盘", title: "复盘" });
    expect(nodeText(desktopHistory)).toBe("复盘");
    expect(mobileHistory.props).toMatchObject({ "aria-label": "复盘", title: "复盘" });
    await act(async () => {
      desktopHistory.props.onClick({ currentTarget: trigger });
    });

    expect(drawerMock.props).toMatchObject({
      open: true,
      activeConversationId: "conversation-1",
      initialRunId: undefined,
      initialTab: "runs",
      returnFocusElement: trigger,
      watchlist,
    });
    expect(drawerMock.props?.finishedRunId).toBeUndefined();
    expect(drawerMock.props?.onClose).toBeTypeOf("function");
    expect(drawerMock.props?.onToggleWatchlist).toBeTypeOf("function");
    const stage = renderer.root.find((node) => hasClass(node, "agent-chat-stage"));
    expect(stage.findAll((node) => hasClass(node, "agent-run-drawer-mock"))).toHaveLength(1);
  });

  it("provides the current Agent model to the research method workbench in the drawer", async () => {
    seedConversations([conversation("conversation-1", "Current conversation")]);
    const renderer = await renderPanel();
    const trigger = { focus: vi.fn() } as unknown as HTMLElement;
    await act(async () => {
      buttonWithClass(renderer, "agent-thread-history").props.onClick({ currentTarget: trigger });
    });
    expect(drawerMock.props).toMatchObject({ open: true, llm: expect.objectContaining({ model: expect.any(String) }) });
  });

  it("uses one unified review entry for run history and research profile", async () => {
    seedConversations([conversation("conversation-1", "Current conversation")]);
    const renderer = await renderPanel();
    const profileButtons = renderer.root.findAll((node) => hasClass(node, "agent-thread-profile"));
    const review = buttonWithClass(renderer, "agent-thread-history");
    await act(async () => review.props.onClick({ currentTarget: { focus: vi.fn() } }));

    expect(profileButtons).toHaveLength(0);
    expect(drawerMock.props).toMatchObject({
      open: true,
      initialTab: "runs",
      activeConversationId: "conversation-1",
    });
  });
  it("opens the exact run from an assistant message", async () => {
    seedConversations([conversation("conversation-1", "Replay", [
      { role: "assistant", content: "completed", timestamp: 1, runId: "run-message-1" },
    ])]);
    const renderer = await renderPanel();
    const trigger = { focus: vi.fn() } as unknown as HTMLElement;
    const replayButton = buttonWithClass(renderer, "agent-message-replay");

    expect(replayButton.props).toMatchObject({
      "aria-label": "运行记录",
      title: "运行记录",
    });

    await act(async () => {
      replayButton.props.onClick({ currentTarget: trigger });
    });

    expect(drawerMock.props).toMatchObject({
      open: true,
      activeConversationId: "conversation-1",
      initialRunId: "run-message-1",
      initialTab: "runs",
      returnFocusElement: trigger,
    });
  });

  it("does not render replay controls for legacy assistant messages", async () => {
    seedConversations([conversation("conversation-1", "Legacy", [
      { role: "assistant", content: "legacy answer", timestamp: 1 },
    ])]);
    const renderer = await renderPanel();

    expect(buttonsWithClass(renderer, "agent-message-replay")).toHaveLength(0);
  });

  it("closes the drawer and clears direct replay when the conversation changes", async () => {
    seedConversations([
      conversation("conversation-1", "First", [
        { role: "assistant", content: "completed", timestamp: 1, runId: "run-message-1" },
      ], 2),
      conversation("conversation-2", "Second", [], 1),
    ], "conversation-1");
    const renderer = await renderPanel();

    await act(async () => {
      buttonWithClass(renderer, "agent-message-replay").props.onClick({ currentTarget: {} });
    });
    expect(drawerMock.props?.initialRunId).toBe("run-message-1");

    const secondConversation = renderer.root.findAll((node) => node.type === "button" && hasClass(node, "agent-history-main"))
      .find((node) => nodeText(node).includes("Second"));
    expect(secondConversation).toBeDefined();
    await act(async () => {
      secondConversation!.props.onClick();
      await Promise.resolve();
    });

    expect(drawerMock.props).toMatchObject({
      open: false,
      activeConversationId: "conversation-2",
      initialRunId: undefined,
      returnFocusElement: null,
    });
  });

  it("removes local history immediately and invalidates replay after ledger cleanup", async () => {
    seedConversations([
      conversation("conversation-delete", "Delete me", [], 2),
      conversation("conversation-keep", "Keep me", [], 1),
    ]);
    const cleanup = deferred<unknown>();
    tauriMocks.postJson.mockReturnValueOnce(cleanup.promise);
    const renderer = await renderPanel();
    const removeButton = buttonsWithClass(renderer, "agent-history-remove")
      .find((button) => nodeText(button.parent as ReactTestInstance).includes("Delete me"));
    expect(removeButton).toBeDefined();

    act(() => {
      removeButton!.props.onClick({ stopPropagation: vi.fn() });
      removeButton!.props.onClick({ stopPropagation: vi.fn() });
    });

    expect(tauriMocks.postJson).toHaveBeenCalledWith("/api/agent/runs/delete-conversation", {
      conversation_id: "conversation-delete",
    }, { timeoutMs: 10_000 });
    expect(drawerMock.props?.ledgerRevision).toBe(0);
    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-keep" })]);
    expect(storedLedgerDeletionIds()).toEqual(["conversation-delete"]);

    await act(async () => {
      cleanup.resolve({ deleted: 1 });
      await cleanup.promise;
    });
    expect(drawerMock.props?.ledgerRevision).toBe(1);
    expect(storedLedgerDeletionIds()).toEqual([]);
    expect(storage.get(`${ledgerDeletionPrefix}${encodeURIComponent("conversation-delete")}`))
      .toBe("completed");
  });

  it("keeps normal deletion terminal state across unmount and remount", async () => {
    seedConversations([
      conversation("conversation-delete", "Delete me", [], 2),
      conversation("conversation-keep", "Keep me", [], 1),
    ]);
    const cleanup = deferred<unknown>();
    tauriMocks.postJson.mockReturnValueOnce(cleanup.promise);
    const renderer = await renderPanel();

    act(() => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      renderer.unmount();
      renderers.delete(renderer);
    });
    const remounted = await renderPanel();
    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-keep" })]);
    expect(storedLedgerDeletionIds()).toEqual(["conversation-delete"]);

    await act(async () => {
      cleanup.resolve({ deleted: 1 });
      await cleanup.promise;
    });

    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-keep" })]);
    expect(storedLedgerDeletionIds()).toEqual([]);
    expect(nodeText(remounted.root)).not.toContain("Delete me");
  });

  it("does not touch the ledger when a durable deletion marker cannot be stored", async () => {
    seedConversations([conversation("conversation-delete", "Delete me")]);
    const renderer = await renderPanel();
    vi.stubGlobal("localStorage", localStorageDouble((key) => key.startsWith(ledgerDeletionPrefix)));

    act(() => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
    });

    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-delete" })]);
    expect(nodeText(renderer.root.findByProps({ role: "alert" }))).toContain("对话未删除");
    expect(buttonsWithClass(renderer, "agent-history-remove")[0].props.disabled).toBe(false);

    act(() => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
    });
    expect(tauriMocks.postJson).not.toHaveBeenCalled();
  });

  it("recovers on retry after a one-time tombstone quota failure", async () => {
    seedConversations([conversation("conversation-delete", "Delete me")]);
    const cleanup = deferred<unknown>();
    tauriMocks.postJson.mockReturnValueOnce(cleanup.promise);
    const renderer = await renderPanel();
    let tombstoneWrites = 0;
    vi.stubGlobal("localStorage", localStorageDouble((key) => (
      key.startsWith(ledgerDeletionPrefix) && tombstoneWrites++ === 0
    )));

    await act(async () => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      await Promise.resolve();
    });
    expect(tauriMocks.postJson).not.toHaveBeenCalled();
    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-delete" })]);

    act(() => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      renderer.unmount();
      renderers.delete(renderer);
    });
    const remounted = await renderPanel();
    expect(nodeText(remounted.root)).not.toContain("Delete me");
    expect(tauriMocks.postJson).toHaveBeenCalledTimes(1);

    await act(async () => {
      cleanup.resolve({ deleted: 1 });
      await cleanup.promise;
    });

    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .not.toEqual([expect.objectContaining({ id: "conversation-delete" })]);
    expect(remounted.root.findByType("textarea").props.disabled).toBe(false);
  });

  it("keeps the conversation when deletion preparation fails", async () => {
    seedConversations([conversation("conversation-delete", "Delete me")]);
    const renderer = await renderPanel();
    vi.stubGlobal("localStorage", localStorageDouble((key) => key.startsWith(ledgerDeletionPrefix)));

    await act(async () => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      await Promise.resolve();
    });

    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-delete" })]);
    expect(nodeText(renderer.root.findByProps({ role: "alert" }))).toContain("对话未删除");
    expect(drawerMock.props?.ledgerRevision).toBe(0);
    expect(tauriMocks.postJson).not.toHaveBeenCalled();
  });

  it("does not start concurrent ledger cleanup without durable tombstones", async () => {
    seedConversations([
      conversation("conversation-a", "Conversation A", [], 2),
      conversation("conversation-b", "Conversation B", [], 1),
    ]);
    const renderer = await renderPanel();
    vi.stubGlobal("localStorage", localStorageDouble((key) => key.startsWith(ledgerDeletionPrefix)));
    const removeButtons = buttonsWithClass(renderer, "agent-history-remove");
    const removeA = removeButtons.find((button) => nodeText(button.parent as ReactTestInstance).includes("Conversation A"));
    const removeB = removeButtons.find((button) => nodeText(button.parent as ReactTestInstance).includes("Conversation B"));

    act(() => {
      removeA!.props.onClick({ stopPropagation: vi.fn() });
      removeA!.props.onClick({ stopPropagation: vi.fn() });
      removeB!.props.onClick({ stopPropagation: vi.fn() });
      removeB!.props.onClick({ stopPropagation: vi.fn() });
    });

    expect(nodeText(renderer.root.findByProps({ role: "alert" }))).toContain("对话未删除");
    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([
        expect.objectContaining({ id: "conversation-a" }),
        expect.objectContaining({ id: "conversation-b" }),
      ]);
    expect(tauriMocks.postJson).not.toHaveBeenCalled();
  });

  it("keeps concurrent deletion tombstones independent", async () => {
    seedConversations([
      conversation("conversation-a", "Conversation A", [], 2),
      conversation("conversation-b", "Conversation B", [], 1),
    ]);
    const cleanupA = deferred<unknown>();
    const cleanupB = deferred<unknown>();
    tauriMocks.postJson
      .mockReturnValueOnce(cleanupA.promise)
      .mockReturnValueOnce(cleanupB.promise);
    const renderer = await renderPanel();
    const removeButtons = buttonsWithClass(renderer, "agent-history-remove");
    const removeA = removeButtons.find((button) => nodeText(button.parent as ReactTestInstance).includes("Conversation A"));
    const removeB = removeButtons.find((button) => nodeText(button.parent as ReactTestInstance).includes("Conversation B"));

    act(() => {
      removeA!.props.onClick({ stopPropagation: vi.fn() });
      removeA!.props.onClick({ stopPropagation: vi.fn() });
      removeB!.props.onClick({ stopPropagation: vi.fn() });
      removeB!.props.onClick({ stopPropagation: vi.fn() });
    });
    expect(storedLedgerDeletionIds()).toEqual(["conversation-a", "conversation-b"]);

    await act(async () => {
      cleanupA.reject(new Error("ledger unavailable"));
      await Promise.resolve();
    });
    await act(async () => {
      cleanupB.resolve({ deleted: 1 });
      await cleanupB.promise;
    });

    expect(storedLedgerDeletionIds()).toEqual(["conversation-a"]);
    expect(nodeText(renderer.root.findByProps({ role: "alert" }))).toContain("1 个已删除对话");
  });

  it("applies a completed deletion marker from another browser context", async () => {
    seedConversations([
      conversation("conversation-a", "Conversation A", [], 2),
      conversation("conversation-b", "Conversation B", [], 1),
    ]);
    const renderer = await renderPanel();
    const tombstoneKey = `${ledgerDeletionPrefix}${encodeURIComponent("conversation-a")}`;
    storage.set(tombstoneKey, "completed");
    const textarea = renderer.root.findByType("textarea");
    await act(async () => {
      textarea.props.onChange({ target: { value: "must not run" } });
    });
    await act(async () => {
      buttonWithClass(renderer, "send-btn").props.onClick();
      await Promise.resolve();
    });
    expect(invokeMock).not.toHaveBeenCalled();

    await act(async () => {
      for (const handler of storageHandlers) handler({ key: tombstoneKey });
      await Promise.resolve();
    });

    expect(nodeText(renderer.root)).not.toContain("Conversation A");
    await act(async () => workspaceTest.store.flush());
    expect(workspaceTest.snapshot().values["agent.conversations"])
      .toEqual([expect.objectContaining({ id: "conversation-b" })]);
  });

  it("keeps failed ledger cleanup retryable without blocking local conversation deletion", async () => {
    seedConversations([conversation("conversation-delete", "Delete me")]);
    tauriMocks.postJson
      .mockRejectedValueOnce(new Error("ledger unavailable"))
      .mockResolvedValueOnce({ deleted: 1 });
    const renderer = await renderPanel();

    await act(async () => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      await Promise.resolve();
    });

    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .not.toEqual([expect.objectContaining({ id: "conversation-delete" })]);
    expect(storedLedgerDeletionIds()).toEqual(["conversation-delete"]);
    expect(nodeText(renderer.root.findByProps({ role: "alert" }))).toContain("运行记录仍待清理");
    expect(drawerMock.props?.ledgerRevision).toBe(0);

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "重试清理运行记录" }).props.onClick();
      await Promise.resolve();
    });

    expect(tauriMocks.postJson).toHaveBeenCalledTimes(2);
    expect(storedLedgerDeletionIds()).toEqual([]);
    expect(drawerMock.props?.ledgerRevision).toBe(1);
  });

  it("uses the same best-effort ledger cleanup in browser mode", async () => {
    tauriMocks.isTauriRuntime.mockReturnValue(false);
    seedConversations([
      conversation("conversation-delete", "Delete me", [], 2),
      conversation("conversation-keep", "Keep me", [], 1),
    ]);
    const renderer = await renderPanel();

    await act(async () => {
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      buttonsWithClass(renderer, "agent-history-remove")[0].props.onClick({ stopPropagation: vi.fn() });
      await Promise.resolve();
    });

    expect(tauriMocks.postJson).toHaveBeenCalledWith("/api/agent/runs/delete-conversation", {
      conversation_id: "conversation-delete",
    }, { timeoutMs: 10_000 });
    expect(JSON.parse(storage.get("stock-optimizer-agent-conversations") || "[]"))
      .toEqual([expect.objectContaining({ id: "conversation-keep" })]);
  });

  it("disables conversation deletion while an Agent run is active", async () => {
    seedConversations([conversation("conversation-running", "Running")]);
    const request = deferred<unknown>();
    const renderer = await renderPanel();
    const { sendPromise } = await beginDeferredSend(renderer, request.promise);

    expect(buttonsWithClass(renderer, "agent-history-remove")[0].props.disabled).toBe(true);
    expect(tauriMocks.postJson).not.toHaveBeenCalled();

    await act(async () => {
      request.resolve(undefined);
      await sendPromise;
    });
  });

  it("waits for the stream invoke to resolve before publishing a result completion", async () => {
    seedConversations([conversation("conversation-1", "Terminal")]);
    const request = deferred<unknown>();
    const renderer = await renderPanel();
    const { sendPromise } = await beginDeferredSend(renderer, request.promise);

    await act(async () => {
      streamHandler!({ payload: { run_id: "run-generated", type: "result", response: { reply: "done" } } });
    });

    expect(drawerMock.props?.finishedRunId).toBeUndefined();
    const repliesBeforePersistence = renderer.root.findAll((node) => hasClass(node, "agent-final-reply")).map(nodeText);
    expect(repliesBeforePersistence).toContain("done");
    await act(async () => {
      request.resolve(undefined);
      await sendPromise;
    });
    expect(drawerMock.props?.finishedRunId).toBe("run-generated");
  });

  it("publishes completion only after an early error event reaches the catch path", async () => {
    seedConversations([conversation("conversation-1", "Terminal error")]);
    const request = deferred<unknown>();
    const renderer = await renderPanel();
    const { sendPromise } = await beginDeferredSend(renderer, request.promise);

    await act(async () => {
      streamHandler!({ payload: { run_id: "run-generated", type: "error", message: "stream failed" } });
    });

    expect(drawerMock.props?.finishedRunId).toBeUndefined();
    const repliesBeforePersistence = renderer.root.findAll((node) => hasClass(node, "agent-final-reply")).map(nodeText);
    expect(repliesBeforePersistence).toContain("stream failed");
    await act(async () => {
      request.reject(new Error("invoke failed"));
      await sendPromise;
    });

    expect(drawerMock.props?.finishedRunId).toBe("run-generated");
    const replies = renderer.root.findAll((node) => hasClass(node, "agent-final-reply")).map(nodeText);
    expect(replies).toContain("错误：invoke failed");
    expect(renderer.root.findByType("textarea").props.disabled).toBe(false);
  });

  it("keeps composer and messages independent from a drawer ledger failure", async () => {
    seedConversations([conversation("conversation-1", "Isolation", [
      { role: "assistant", content: "stable answer", timestamp: 1, runId: "run-stable" },
    ])]);
    drawerMock.failure = true;
    const renderer = await renderPanel();
    const textarea = renderer.root.findByType("textarea");
    await act(async () => {
      textarea.props.onChange({ target: { value: "draft question" } });
    });

    await act(async () => {
      buttonWithClass(renderer, "agent-thread-history").props.onClick({ currentTarget: {} });
    });

    expect(nodeText(renderer.root.findByProps({ role: "alert" }))).toContain("ledger replay failed");
    expect(renderer.root.findByType("textarea").props).toMatchObject({
      disabled: false,
      value: "draft question",
    });
    expect(buttonWithClass(renderer, "send-btn").props.disabled).toBe(false);
    expect(nodeText(renderer.root.find((node) => hasClass(node, "agent-final-reply")))).toBe("stable answer");
  });

  it("prefills a new quick conversation from a handoff without sending", async () => {
    seedConversations([conversation("conversation-1", "Existing", [
      { role: "user", content: "old question", timestamp: 1 },
    ])]);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <AgentPanel
          {...baseProps}
          draftPrompt="请研究 贵州茅台（600519.SH）。"
          draftRequestId={3}
        />,
      );
    });
    renderers.add(renderer);

    expect(renderer.root.findByType("textarea").props.value).toBe("请研究 贵州茅台（600519.SH）。");
    expect(renderer.root.findAll((node) => node.type === "article" && hasClass(node, "user"))).toHaveLength(0);
    expect(invokeMock).not.toHaveBeenCalled();
    const quick = renderer.root.find((node) => node.type === "button" && node.children.includes("快速模式"));
    expect(quick.props["aria-pressed"]).toBe(true);
  });
});


describe("Agent durable drafts", () => {
  it("restores an unsent first-conversation draft after restart without auto-send", async () => {
    const first = await renderPanel();
    await act(async () => first.root.findByType("textarea").props.onChange({ target: { value: "keep my unsent research" } }));
    await act(async () => workspaceTest.store.flush());
    const saved = workspaceTest.snapshot().values;
    await act(async () => { first.unmount(); renderers.delete(first); });
    workspaceTest.store.dispose(); workspaceTest = workspaceTestHarness(undefined, saved);
    vi.stubGlobal("crypto", { randomUUID: () => "different-after-restart" });
    const second = await renderPanel();
    expect(second.root.findByType("textarea").props.value).toBe("keep my unsent research");
    expect(invokeMock).not.toHaveBeenCalled();
  });
  it("restores separate conversation drafts and the active conversation", async () => {
    seedConversations([conversation("conversation-a", "A"), conversation("conversation-b", "B")]);
    const first = await renderPanel();
    await act(async () => first.root.findByType("textarea").props.onChange({ target: { value: "draft A" } }));
    await act(async () => buttonsWithClass(first, "agent-history-main")[1].props.onClick());
    await act(async () => first.root.findByType("textarea").props.onChange({ target: { value: "draft B" } }));
    await act(async () => workspaceTest.store.flush());
    const saved = workspaceTest.snapshot().values;
    await act(async () => { first.unmount(); renderers.delete(first); });
    workspaceTest.store.dispose(); workspaceTest = workspaceTestHarness(undefined, saved);
    const second = await renderPanel();
    expect(second.root.findByType("textarea").props.value).toBe("draft B");
    expect(workspaceTest.store.get("agent.active", "")).toBe("conversation-b");
    expect(invokeMock).not.toHaveBeenCalled();
  });
  it("keeps typing usable but blocks sends while credentials initialize", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<WorkspaceCredentialsReady.Provider value={false}><AgentPanel {...baseProps} /></WorkspaceCredentialsReady.Provider>); });
    renderers.add(renderer);
    await act(async () => renderer.root.findByType("textarea").props.onChange({ target: { value: "local draft" } }));
    expect(renderer.root.findByType("textarea").props.disabled).toBe(false);
    expect(buttonWithClass(renderer, "send-btn").props.disabled).toBe(true);
    await act(async () => buttonWithClass(renderer, "send-btn").props.onClick());
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
