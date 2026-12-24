import { ArrowUpRight, FileSearch, History, LoaderCircle, Menu, MessageSquareWarning, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, Send, Settings2, Square, ThumbsUp, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentResult, AgentStreamEvent, LlmSettings, StockRowView, WatchlistItem } from "../../types";
import { buildTauriAgentPayload, getTauriInvoke, getTauriListen, isTauriRuntime } from "../../lib/tauri";
import { activeLlmProvider, buildLlmConfig, normalizeAgentResult, normalizeAgentStreamEvent, parseSseBlock } from "../../lib/contracts";
import { boundedAgentRunId, buildAgentStreamPayload, MAX_AGENT_MESSAGE_CHARS } from "../../lib/agent";
import { awaitAgentHistory, hydrateAgentHistory, type AgentHistoryResultCache } from "../../lib/agentHistoryHydration";
import { deleteAgentConversationRuns, type AgentRunDetail } from "../../lib/agentRuns";
import { useWorkspaceState, useWorkspaceStore, useWorkspaceStatus, useWorkspaceCredentialsReady, WorkspaceSaveStatus } from "../../hooks/useWorkspace";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMobileComposer } from "../../hooks/useMobileComposer";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentResultView } from "./AgentResultView";
import { AgentRunDrawer } from "./AgentRunDrawer";
import { LlmSettingsPanel } from "./LlmSettingsPanel";
import { IconButton } from "../ui/IconButton";
import { createEvolutionReview, extractEvolutionEvidenceIds, recordPersonalLearningFeedback, type EvolutionReview } from "../../lib/evolution";
import { EvolutionReviewCard } from "./EvolutionReviewCard";

interface AgentPanelProps {
  llmSettings: LlmSettings | null;
  onLlmSettingsChange: import("../../lib/llmCredentialStore").LlmSettingsSetter;
  watchlist: WatchlistItem[];
  onWatchlistChange: (items: WatchlistItem[]) => void;
  draftPrompt?: string;
  draftRequestId?: number;
  market?: "cn" | "hk";
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  runId?: string;
  result?: AgentResult;
  steps?: AgentStep[];
  error?: boolean;
}

interface AgentStep {
  stage: string;
  label: string;
  percent: number;
}

interface AgentConversation {
  id: string;
  title: string;
  mode: AgentMode;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

const AGENT_MODES = [
  { id: "quick", label: "快速模式", hint: "选股 · 观察 · 消息" },
  { id: "expert", label: "专家模式", hint: "环境 · 主线 · 情绪" },
  { id: "research", label: "研报模式", hint: "质量 · 配置 · 估值" },
] as const;

type AgentMode = typeof AGENT_MODES[number]["id"];
const AGENT_EXAMPLES: Record<AgentMode, string[]> = {
  quick: ["帮我筛选今天值得看的趋势股", "看一下自选股里哪些偏离了原有逻辑", "查询 600519 最近的公告和新闻"],
  expert: ["当前市场情绪周期处在什么阶段，依据是什么", "哪条主线最强，什么证据会让它失效", "用游资早期框架看 600519，指出环境、主线和失效条件"],
  research: ["用价值复利框架评估 600519 的企业质量", "这家公司的资本配置有什么值得担心的地方", "当前估值假设是否经得起盈利下修"],
};
const HK_AGENT_EXAMPLES: Record<AgentMode, string[]> = {
  quick: ["观察 00700.HK 的行情和财务", "看一下港股自选的风险和数据缺项", "查询 00700.HK 最近的公告和新闻"],
  expert: ["结合港股行情和消息判断当前市场情绪", "港股当前主线有哪些证据和失效条件", "分析 00700.HK 的量价、消息与风险"],
  research: ["用价值复利框架评估 00700.HK 的企业质量", "根据港股公告评估公司的资本配置", "核对 00700.HK 的报表币种、盈利和估值假设"],
};
function agentModeLabel(mode: string | undefined) {
  return AGENT_MODES.find((item) => item.id === mode)?.label || "快速模式";
}

const AGENT_HISTORY_KEY = "stock-optimizer-agent-conversations";
const AGENT_RAIL_COLLAPSED_KEY = "stock-optimizer-agent-rail-collapsed";
const AGENT_FAILED_LEDGER_DELETION_PREFIX = "stock-optimizer-agent-failed-ledger-deletion:";
const AGENT_MOBILE_DRAWER_QUERY = "(max-width: 768px)";
const AGENT_LANDSCAPE_TOUCH_QUERY = "(orientation: landscape) and (max-height: 560px) and (max-width: 980px) and (pointer: coarse)";
const MAX_AGENT_CONVERSATIONS = 40;
const MAX_AGENT_RUN_ID_BYTES = 256;

type ConversationDeletionEvent = {
  conversationId: string;
  type: "started" | "deleted" | "settled";
  ledgerChanged?: boolean;
  storageError?: boolean;
};

const conversationDeletionInFlightIds = new Set<string>();
const conversationDeletionCompletedIds = new Set<string>();
const conversationDeletionListeners = new Set<(event: ConversationDeletionEvent) => void>();

export function resetAgentConversationDeletionCoordinatorForTests() {
  conversationDeletionInFlightIds.clear();
  conversationDeletionCompletedIds.clear();
}

function publishConversationDeletion(event: ConversationDeletionEvent) {
  if (event.type === "started") {
    conversationDeletionInFlightIds.add(event.conversationId);
    conversationDeletionCompletedIds.delete(event.conversationId);
  } else {
    conversationDeletionInFlightIds.delete(event.conversationId);
    if (event.type === "deleted") conversationDeletionCompletedIds.add(event.conversationId);
  }
  for (const listener of conversationDeletionListeners) listener(event);
}

export function AgentPanel({ llmSettings, onLlmSettingsChange, watchlist, onWatchlistChange, draftPrompt, draftRequestId, market = "cn" }: AgentPanelProps) {
  const statePrefix = market === "hk" ? "hk.agent" : "agent";
  const [failedLedgerDeletionIds, ledgerDeletionMarkerIds, syncLedgerDeletionIds] = usePersistentLedgerDeletionIds();
  const workspace = useWorkspaceStore();
  const workspaceStatus = useWorkspaceStatus();
  const credentialsReady = useWorkspaceCredentialsReady();
  const initialConversations = useMemo(() => [createConversation()], []);
  const [conversations, setConversations] = useWorkspaceState<AgentConversation[]>(`${statePrefix}.conversations`, initialConversations);
  const [activeConversationId, setActiveConversationId] = useWorkspaceState(`${statePrefix}.active`, "");
  const [railCollapsed, setRailCollapsed] = useLocalStorage<boolean>(AGENT_RAIL_COLLAPSED_KEY, false);
  const [settingsRequest, setSettingsRequest] = useState(0);
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [conversationSearch, setConversationSearch] = useState("");
  const [runningConversationIds, setRunningConversationIds] = useState<string[]>([]);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [replayOpen, setReplayOpen] = useState(false);
  const [evolutionReview, setEvolutionReview] = useState<EvolutionReview>();
  const [evolutionReviewLoading, setEvolutionReviewLoading] = useState(false);
  const [replayRunId, setReplayRunId] = useState<string>();
  const [finishedRunId, setFinishedRunId] = useState<string>();
  const [finishedRunConversationId, setFinishedRunConversationId] = useState<string>();
  const [conversationDeleteStorageError, setConversationDeleteStorageError] = useState<string>();
  const [ledgerDeletionInFlightIds, setLedgerDeletionInFlightIds] = useState<string[]>(
    () => Array.from(conversationDeletionInFlightIds),
  );
  const [retryingLedgerDeletions, setRetryingLedgerDeletions] = useState(false);
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const threadRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const replayTriggerRef = useRef<HTMLElement | null>(null);
  const activeRunsRef = useRef(new Map<string, { runId: string; controller: AbortController }>());
  const pendingDeleteRef = useRef<string | null>(null);
  const appliedDraftRef = useRef(0);
  const activeProvider = activeLlmProvider(llmSettings);
  const activeLlmConfig = useMemo(() => buildLlmConfig(llmSettings), [llmSettings]);

  useEffect(() => () => {
    for (const run of activeRunsRef.current.values()) run.controller.abort();
  }, []);

  const activeConversation = conversations.find((item) => item.id === activeConversationId) || conversations[0] || null;
  const [input, setDraft] = useWorkspaceState(`${statePrefix}.draft:${activeConversation?.id || "compose"}`, "");
  const setInput = useCallback((value: string) => {
    if (!workspaceStatus.ready && activeConversation) {
      setActiveConversationId(activeConversation.id);
      setConversations(current => current);
    }
    setDraft(value);
  }, [activeConversation, setActiveConversationId, setConversations, setDraft, workspaceStatus.ready]);
  const composer = useMobileComposer(input);

  const activeConversationDeleting = Boolean(
    activeConversation
      && (ledgerDeletionInFlightIds.includes(activeConversation.id)
        || ledgerDeletionMarkerIds.includes(activeConversation.id)),
  );
  const activeMode = AGENT_MODES.find((item) => item.id === activeConversation?.mode) || AGENT_MODES[0];
  const currentRunning = Boolean(activeConversation?.id && runningConversationIds.includes(activeConversation.id));
  const messages = activeConversation?.messages || [];
  const hydrationScope = useMemo(() => ({ conversationId: activeConversation?.id, market,
    controller: new AbortController(), cache: new Map() as AgentHistoryResultCache }), [activeConversation?.id, market]);
  const currentHydrationScope = useRef(hydrationScope);
  currentHydrationScope.current = hydrationScope;
  useEffect(() => () => hydrationScope.controller.abort(), [hydrationScope]);
  const modelRequired = activeMode.id !== "quick" && !activeLlmConfig;
  const modelLabel = activeLlmConfig?.model ? `模型连接：${activeLlmConfig.model}` : "配置模型";
  const sortedConversations = useMemo(
    () => [...conversations].sort((a, b) => b.updatedAt - a.updatedAt),
    [conversations],
  );
  const visibleConversations = useMemo(() => {
    const query = conversationSearch.trim().toLowerCase();
    if (!query) return sortedConversations;
    return sortedConversations.filter((conversation) => {
      const messageText = conversation.messages.map((message) => message.content).join(" ");
      return `${conversation.title} ${messageText}`.toLowerCase().includes(query);
    });
  }, [conversationSearch, sortedConversations]);
  const groupedConversations = useMemo(() => {
    const groups = [
      { label: "7 天内", items: [] as AgentConversation[] },
      { label: "30 天内", items: [] as AgentConversation[] },
      { label: "更早", items: [] as AgentConversation[] },
    ];
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    visibleConversations.forEach((conversation) => {
      const age = now - conversation.updatedAt;
      if (age <= 7 * day) {
        groups[0].items.push(conversation);
      } else if (age <= 30 * day) {
        groups[1].items.push(conversation);
      } else {
        groups[2].items.push(conversation);
      }
    });
    return groups.filter((group) => group.items.length);
  }, [visibleConversations]);

  useEffect(() => {
    if (!workspaceStatus.ready) return;
    if (!workspace.get<AgentConversation[]>(`${statePrefix}.conversations`, []).length) setConversations(conversations);
    if (!activeConversation && conversations[0]) {
      setActiveConversationId(conversations[0].id);
    } else if (activeConversation && activeConversation.id !== activeConversationId) {
      setActiveConversationId(activeConversation.id);
    }
  }, [activeConversation, activeConversationId, conversations, setActiveConversationId, setConversations, statePrefix, workspace, workspaceStatus.ready]);

  const handleThreadScroll = useCallback(() => {
    const node = threadRef.current;
    if (!node) return;
    stickToBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
  }, []);

  useEffect(() => {
    stickToBottomRef.current = true;
  }, [activeConversationId]);

  useEffect(() => {
    const node = threadRef.current;
    if (!node || !stickToBottomRef.current) return;
    node.scrollTo({ top: node.scrollHeight });
  }, [activeConversationId, messages, runningConversationIds]);

  useEffect(() => {
    setReplayOpen(false);
    setReplayRunId(undefined);
    replayTriggerRef.current = null;
  }, [activeConversationId]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;

    const mobileDrawerQuery = window.matchMedia(AGENT_MOBILE_DRAWER_QUERY);
    const syncRailForViewport = () => {
      if (mobileDrawerQuery.matches) {
        setRailCollapsed(true);
      }
    };

    syncRailForViewport();
    mobileDrawerQuery.addEventListener?.("change", syncRailForViewport);
    mobileDrawerQuery.addListener?.(syncRailForViewport);

    return () => {
      mobileDrawerQuery.removeEventListener?.("change", syncRailForViewport);
      mobileDrawerQuery.removeListener?.(syncRailForViewport);
    };
  }, [setRailCollapsed]);

  const updateConversation = useCallback((conversationId: string, updater: (conversation: AgentConversation) => AgentConversation) => {
    setConversations((prev) => prev.map((conversation) => (
      conversation.id === conversationId ? updater(conversation) : conversation
    )), !activeRunsRef.current.has(conversationId));
  }, [setConversations]);

  useEffect(() => {
    const conversationId = hydrationScope.conversationId;
    if (!workspaceStatus.ready || !conversationId || activeConversationDeleting || market !== "hk") return;
    const excluded = new Set(Array.from(activeRunsRef.current.values(), run => run.runId));
    void hydrateAgentHistory(messages, conversationId, market, hydrationScope.controller.signal, hydrationScope.cache, excluded)
      .then(hydrated => {
        if (hydrated === messages || hydrationScope.controller.signal.aborted || currentHydrationScope.current !== hydrationScope
          || conversationDeletionInFlightIds.has(conversationId) || persistedLedgerDeletionIds().has(conversationId)) return;
        const results = new Map(hydrated.filter(message => message.result).map(message => [message.runId, message.result]));
        // Patch only still-present successful rows; deletion and a newer live result always win.
        setConversations(current => current.map(conversation => conversation.id !== conversationId ? conversation : {
          ...conversation, messages: conversation.messages.map(message => !message.result && !message.error && message.role === "assistant"
            && results.has(message.runId) ? { ...message, result: results.get(message.runId) } : message),
        }), false);
      });
  }, [hydrationScope, messages, market, activeConversationDeleting, setConversations, workspaceStatus.ready]);

  const startNewChat = useCallback(() => {
    const next = createConversation("quick");
    setConversations((prev) => [next, ...prev].slice(0, MAX_AGENT_CONVERSATIONS));
    setActiveConversationId(next.id);
    workspace.set(`${statePrefix}.draft:${next.id}`, "");
    void workspace.flush();
    if (typeof window !== "undefined" && window.matchMedia?.(AGENT_MOBILE_DRAWER_QUERY).matches) {
      setRailCollapsed(true);
    }
  }, [setActiveConversationId, setConversations, setRailCollapsed, statePrefix, workspace]);

  const switchConversation = useCallback((conversationId: string) => {
    setActiveConversationId(conversationId);
    void workspace.flush();
    pendingDeleteRef.current = null;
    setPendingDeleteId(null);
    if (typeof window !== "undefined" && window.matchMedia?.(AGENT_MOBILE_DRAWER_QUERY).matches) {
      setRailCollapsed(true);
    }
  }, [setActiveConversationId, setRailCollapsed, workspace]);

  const removeLocalConversation = useCallback((conversationId: string) => {
    workspace.set(`${statePrefix}.draft:${conversationId}`, null);
    setConversations((prev) => {
      const remaining = prev.filter((conversation) => conversation.id !== conversationId);
      const next = remaining.length ? remaining : [createConversation()];
      setActiveConversationId((current) => current === conversationId ? next[0].id : current);
      return next;
    });
  }, [setActiveConversationId, setConversations, statePrefix, workspace]);

  useEffect(() => {
    if (!workspaceStatus.ready) return;
    for (const conversationId of ledgerDeletionMarkerIds) {
      removeLocalConversation(conversationId);
    }
  }, [ledgerDeletionMarkerIds, removeLocalConversation, workspaceStatus.ready]);

  useEffect(() => {
    const listener = (event: ConversationDeletionEvent) => {
      setLedgerDeletionInFlightIds(Array.from(conversationDeletionInFlightIds));
      syncLedgerDeletionIds();
      if (event.type === "deleted") {
        removeLocalConversation(event.conversationId);
        setLedgerRevision((revision) => revision + 1);
        setConversationDeleteStorageError(event.storageError
          ? "运行记录已清理，但对话历史未能持久删除。"
          : undefined);
      } else if (event.type === "settled" && event.ledgerChanged) {
        setLedgerRevision((revision) => revision + 1);
      }
    };
    conversationDeletionListeners.add(listener);
    setLedgerDeletionInFlightIds(Array.from(conversationDeletionInFlightIds));
    return () => {
      conversationDeletionListeners.delete(listener);
    };
  }, [removeLocalConversation, syncLedgerDeletionIds]);

  const removeConversation = useCallback((conversationId: string) => {
    if (activeRunsRef.current.has(conversationId) || conversationDeletionInFlightIds.has(conversationId)) return;
    publishConversationDeletion({ conversationId, type: "started" });
    setConversationDeleteStorageError(undefined);
    if (!prepareConversationDeletion(conversationId)) {
      setConversationDeleteStorageError("本地存储空间不足，对话未删除。");
      publishConversationDeletion({ conversationId, type: "settled" });
      return;
    }

    syncLedgerDeletionIds();
    persistConversationRemoval(conversationId);
    removeLocalConversation(conversationId);
    void deleteAgentConversationRuns(conversationId)
      .then(() => {
        const persisted = persistConversationRemoval(conversationId);
        if (persisted) persistLedgerDeletionCompletion(conversationId);
        publishConversationDeletion({
          conversationId,
          type: "deleted",
          ledgerChanged: true,
          storageError: !persisted,
        });
      })
      .catch(() => publishConversationDeletion({ conversationId, type: "settled" }));
  }, [removeLocalConversation, syncLedgerDeletionIds]);

  const retryFailedLedgerDeletions = useCallback(() => {
    if (retryingLedgerDeletions || failedLedgerDeletionIds.length === 0) return;
    const retryIds = [...failedLedgerDeletionIds];
    setRetryingLedgerDeletions(true);
    void Promise.allSettled(retryIds.map((conversationId) => deleteAgentConversationRuns(conversationId)))
      .then((results) => {
        const succeededIds = retryIds.filter((_, index) => results[index].status === "fulfilled");
        if (succeededIds.length === 0) return;
        for (const conversationId of succeededIds) {
          const persisted = persistConversationRemoval(conversationId);
          if (persisted) persistLedgerDeletionCompletion(conversationId);
          publishConversationDeletion({
            conversationId,
            type: "deleted",
            ledgerChanged: true,
            storageError: !persisted,
          });
        }
      })
      .finally(() => setRetryingLedgerDeletions(false));
  }, [failedLedgerDeletionIds, retryingLedgerDeletions]);

  const [feedbackNoticeByRun, setFeedbackNoticeByRun] = useState<Record<string, string>>({});
  const [positiveFeedbackRuns, setPositiveFeedbackRuns] = useState<Record<string, boolean>>({});
  const [feedbackSubmittingRun, setFeedbackSubmittingRun] = useState<string | null>(null);
  const [correctionDraft, setCorrectionDraft] = useState<{ runId: string; index: number; text: string } | null>(null);
  const [drawerTab, setDrawerTab] = useState<"runs" | "profile">("runs");
  const [learningBanner, setLearningBanner] = useState<{ enabled?: boolean; paused?: boolean; versionId?: string | null } | null>(null);

  useEffect(() => {
    const onLearningChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ enabled?: boolean; paused?: boolean; versionId?: string | null }>).detail;
      if (detail && typeof detail === "object") {
        setLearningBanner((prev) => ({ ...prev, ...detail }));
      }
    };
    window.addEventListener?.("gp:personal-learning-changed", onLearningChanged);
    return () => {
      window.removeEventListener?.("gp:personal-learning-changed", onLearningChanged);
    };
  }, []);

  const submitQuickFeedback = useCallback(async (
    message: ChatMessage,
    messageIndex: number,
    feedback: "positive" | "correction",
    correctionText?: string,
  ) => {
    if (!activeConversation || !message.runId || feedbackSubmittingRun === message.runId) return;
    setFeedbackSubmittingRun(message.runId);
    const previous = activeConversation.messages[messageIndex - 1];
    const evidenceRefs = message.result ? extractEvolutionEvidenceIds(message.result) : [];
    try {
      const res = await recordPersonalLearningFeedback({
        run_id: message.runId,
        conversation_id: activeConversation.id,
        mode: activeConversation.mode,
        profile_id: message.result?.harness?.profile_id || undefined,
        feedback,
        correction_text: correctionText,
        question: previous?.role === "user" ? previous.content : "",
        evidence_refs: evidenceRefs,
      });
      if (feedback === "positive") {
        setPositiveFeedbackRuns((prev) => ({ ...prev, [message.runId!]: true }));
      }
      const autoEval = res?.auto_evaluation as {
        auto_applied?: boolean;
        gate_passed?: boolean;
        version_id?: string;
        gate_reasons?: string[];
      } | null | undefined;
      let notice: string;
      if (autoEval?.auto_applied && autoEval.version_id) {
        notice = `${feedback === "correction" ? "已记录纠偏" : "已记录正向反馈"}，并自动生效新版本 ${autoEval.version_id}（下一次问答生效）。`;
        setLearningBanner({ enabled: true, paused: false, versionId: autoEval.version_id });
      } else if (autoEval && autoEval.gate_passed === false) {
        const reason = Array.isArray(autoEval.gate_reasons) && autoEval.gate_reasons[0] ? autoEval.gate_reasons[0] : "样本尚未满足切分与验证门槛";
        notice = `${feedback === "correction" ? "已记录纠偏" : "已记录正向反馈"}，暂未自动生效（${reason}）。`;
      } else if (autoEval === null) {
        notice = `${feedback === "correction" ? "已本地记录纠偏" : "已本地记录正向反馈"}；当前未开启或已暂停个人学习，点顶栏「个人学习」开启后生效。`;
      } else {
        notice = feedback === "correction" ? "已记录纠偏并纳入个人学习验证。" : "已记录正向反馈，将参与后续验证。";
      }
      setFeedbackNoticeByRun((prev) => ({
        ...prev,
        [message.runId!]: notice,
      }));
      if (feedback === "correction") setCorrectionDraft(null);
    } catch (cause) {
      setFeedbackNoticeByRun((prev) => ({
        ...prev,
        [message.runId!]: cause instanceof Error ? cause.message : String(cause),
      }));
    } finally {
      setFeedbackSubmittingRun(null);
    }
  }, [activeConversation, feedbackSubmittingRun]);

  const openEvolutionReview = useCallback(async (message: ChatMessage, messageIndex: number) => {
    if (!activeConversation || !message.runId || !message.result) return;
    setEvolutionReviewLoading(true);
    try {
      const previous = activeConversation.messages[messageIndex - 1];
      const citations = extractEvolutionEvidenceIds(message.result);
      setEvolutionReview(await createEvolutionReview({
        run_id: message.runId,
        conversation_id: activeConversation.id,
        question: previous?.role === "user" ? previous.content : "",
        answer: message.result.reply || message.content,
        evidence_ids: citations,
        tool_calls: message.result.tool_calls || [],
      }));
    } catch (cause) {
      setEvolutionReview({ review_id: `local-error-${Date.now()}`, run_id: message.runId, conversation_id: activeConversation.id, status: "error", review_mode: "deterministic", research_goal: "复盘失败", evidence_and_process: { evidence_ids: [], tool_calls: [] }, conclusion_quality: { answer: cause instanceof Error ? cause.message : String(cause), has_answer: true }, blind_spot_candidates: [], rule_candidates: [], model_feedback: null });
    } finally {
      setEvolutionReviewLoading(false);
    }
  }, [activeConversation]);

  const openEvolutionReviewDetail = useCallback(async (detail: AgentRunDetail) => {
    if (!detail.result) return;
    setEvolutionReviewLoading(true);
    try {
      const citations = extractEvolutionEvidenceIds(detail.result);
      setEvolutionReview(await createEvolutionReview({ run_id: detail.runId, conversation_id: detail.conversationId ?? undefined, question: detail.question, answer: detail.result.reply || "", evidence_ids: citations, tool_calls: detail.result.tool_calls || [] }));
    } catch (cause) {
      setEvolutionReview({ review_id: `local-error-${Date.now()}`, run_id: detail.runId, conversation_id: detail.conversationId ?? null, status: "error", review_mode: "deterministic", research_goal: "复盘失败", evidence_and_process: { evidence_ids: [], tool_calls: [] }, conclusion_quality: { answer: cause instanceof Error ? cause.message : String(cause), has_answer: true }, blind_spot_candidates: [], rule_candidates: [], model_feedback: null });
    } finally { setEvolutionReviewLoading(false); }
  }, []);

  const changeMode = useCallback((mode: AgentMode) => {
    if (!activeConversation) return;
    updateConversation(activeConversation.id, (conversation) => ({
      ...conversation,
      mode,
      updatedAt: Date.now(),
    }));
  }, [activeConversation, updateConversation]);

  const toggleWatchlist = useCallback((item: StockRowView) => {
    const exists = watchlist.some((w) => w.code === item.code);
    if (exists) {
      onWatchlistChange(watchlist.filter((w) => w.code !== item.code));
    } else {
      onWatchlistChange([
        { code: item.code, name: item.name, industry: item.industry, added_at: new Date().toISOString(), source: "agent" },
        ...watchlist,
      ]);
    }
  }, [onWatchlistChange, watchlist]);

  const effectiveLearningBanner = useMemo(() => {
    if (learningBanner) return learningBanner;
    for (let idx = messages.length - 1; idx >= 0; idx--) {
      const pl = messages[idx]?.result?.harness?.personal_learning;
      if (pl) {
        return {
          enabled: pl.enabled,
          paused: pl.paused,
          versionId: pl.applied ? (pl.version_id ?? null) : null,
        };
      }
    }
    return null;
  }, [learningBanner, messages]);
  const openRunHistory = useCallback((trigger: HTMLElement) => {
    replayTriggerRef.current = trigger;
    setDrawerTab("runs");
    setReplayRunId(undefined);
    setReplayOpen(true);
  }, []);

  const openPersonalLearning = useCallback((trigger: HTMLElement) => {
    replayTriggerRef.current = trigger;
    setDrawerTab("profile");
    setReplayRunId(undefined);
    setReplayOpen(true);
  }, []);

  const openRunReplay = useCallback((runId: string, trigger: HTMLElement) => {
    replayTriggerRef.current = trigger;
    setDrawerTab("runs");
    setReplayRunId(runId);
    setReplayOpen(true);
  }, []);

  const closeRunReplay = useCallback(() => setReplayOpen(false), []);


  const cancelActiveRun = useCallback(() => {
    const conversationId = activeConversation?.id;
    if (!conversationId) return;
    activeRunsRef.current.get(conversationId)?.controller.abort();
  }, [activeConversation?.id]);

  useEffect(() => {
    if (!draftRequestId || appliedDraftRef.current === draftRequestId) return;
    appliedDraftRef.current = draftRequestId;
    const next = createConversation("quick");
    setConversations((prev) => [next, ...prev].slice(0, MAX_AGENT_CONVERSATIONS));
    setActiveConversationId(next.id);
    const prompt = draftPrompt || "";
    workspace.set(`${statePrefix}.draft:${next.id}`, prompt);
    void workspace.flush();
  }, [draftPrompt, draftRequestId, setActiveConversationId, setConversations, statePrefix, workspace]);

  const send = useCallback(async () => {
    const text = input.trim();
    const conversationId = activeConversation?.id;
    const mode = activeConversation?.mode || "quick";
    if (
      !text
      || !credentialsReady
      || (mode !== "quick" && !activeLlmConfig)
      || activeRunsRef.current.has(conversationId || "")
      || !conversationId
      || conversationDeletionInFlightIds.has(conversationId)
      || persistedLedgerDeletionIds().has(conversationId)
    ) return;

    const runId = crypto.randomUUID?.() || `agent-${Date.now()}`;
    const now = Date.now();
    const userMessage: ChatMessage = { role: "user", content: text, timestamp: now };
    const assistantMessage: ChatMessage = { role: "assistant", content: "准备中...", timestamp: now, runId, steps: [] };
    const controller = new AbortController();
    activeRunsRef.current.set(conversationId, { runId, controller });
    setRunningConversationIds(Array.from(activeRunsRef.current.keys()));
    setInput("");

    updateConversation(conversationId, (conversation) => {
      const nextMessages = [...conversation.messages, userMessage, assistantMessage];
      return {
        ...conversation,
        title: conversation.messages.length ? conversation.title : titleFromMessage(text),
        messages: nextMessages,
        updatedAt: now,
      };
    });

    workspace.persist(`${statePrefix}.conversations`);
    void workspace.flush();

    const patchAssistant = (patch: Partial<ChatMessage>) => {
      updateConversation(conversationId, (conversation) => ({
        ...conversation,
        messages: conversation.messages.map((message, index) => (
          index === conversation.messages.length - 1 ? { ...message, ...patch } : message
        )),
        updatedAt: Date.now(),
      }));
    };

    const applyEvent = (event: AgentStreamEvent) => {
      if (controller.signal.aborted) return;
      if (event.run_id && event.run_id !== runId) return;
      if (event.type === "status") {
        const step = {
          stage: event.stage || `stage-${Date.now()}`,
          label: event.label || event.stage || "运行中",
          percent: Number(event.percent || 0),
        };
        updateAssistantProgress(conversationId, updateConversation, step, event.label || event.stage || "运行中...");
      } else if (event.type === "tool_start") {
        const payload = asRecord(event.payload);
        const tool = String(payload.tool || event.action || "tool");
        const step = {
          stage: String(payload.id || `tool-${tool}`),
          label: String(payload.label || payload.tool || tool || "执行工具"),
          percent: 45,
        };
        updateAssistantProgress(conversationId, updateConversation, step, step.label);
      } else if (event.type === "tool_result") {
        const payload = asRecord(event.payload);
        const tool = String(payload.tool || event.action || "tool");
        const step = {
          stage: String(payload.id || `tool-${tool}`),
          label: String(payload.output_summary || payload.status || "工具完成"),
          percent: 78,
        };
        updateAssistantProgress(conversationId, updateConversation, step, step.label);
      } else if (event.type === "evidence") {
        updateAssistantProgress(conversationId, updateConversation, {
          stage: "evidence",
          label: "汇总证据",
          percent: 86,
        }, "正在汇总证据...");
      } else if (event.type === "final") {
        updateAssistantProgress(conversationId, updateConversation, {
          stage: "final",
          label: "整理结果",
          percent: 96,
        }, "正在整理结果...");
      } else if (event.type === "result") {
        const result = normalizeAgentResult(event.response || {});
        patchAssistant({ content: String(result.reply || "已完成。"), result, steps: undefined });
      } else if (event.type === "error") {
        patchAssistant({ content: event.message || "智能体执行失败。", error: true, steps: undefined });
      }
    };

    try {
      const latestContextCandidate = [...messages].reverse().find(message => message.role === "assistant" && !message.error
        && (message.result?.research_context?.market === "hk" || (!message.result && boundedAgentRunId(message.runId))));
      const needsHydration = market === "hk" && Boolean(latestContextCandidate && !latestContextCandidate.result);
      const history = needsHydration
        ? await awaitAgentHistory(hydrateAgentHistory(messages, conversationId, market, hydrationScope.controller.signal, hydrationScope.cache),
          [controller.signal, hydrationScope.controller.signal])
        : messages;
      if (controller.signal.aborted || hydrationScope.controller.signal.aborted || currentHydrationScope.current !== hydrationScope
        || conversationDeletionInFlightIds.has(conversationId) || persistedLedgerDeletionIds().has(conversationId)) {
        const cancelled = new Error("已取消");
        cancelled.name = "AbortError";
        throw cancelled;
      }
      const payload = buildAgentStreamPayload({
        message: text,
        runId,
        conversationId,
        llm: activeLlmConfig,
        mode,
        market,
        watchlist,
        history: history.map((message) => ({ role: message.role, content: message.content, runId: message.runId, result: message.result, error: message.error })),
      });
      if (!payload) return;
      await requestAgentStream(payload, applyEvent, controller.signal);
      setFinishedRunConversationId(conversationId);
      setFinishedRunId(runId);
    } catch (err) {
      const error = err as Error;
      patchAssistant(controller.signal.aborted || error.name === "AbortError"
        ? { content: "已取消。", result: undefined, error: false, steps: undefined }
        : { content: `错误：${error.message}`, result: undefined, error: true, steps: undefined });
      setFinishedRunConversationId(conversationId);
      setFinishedRunId(runId);
    } finally {
      if (activeRunsRef.current.get(conversationId)?.controller === controller) {
        activeRunsRef.current.delete(conversationId);
      }
      workspace.persist(`${statePrefix}.conversations`);
      void workspace.flush();
      setRunningConversationIds(Array.from(activeRunsRef.current.keys()));
    }
  }, [activeConversation?.id, activeConversation?.mode, activeLlmConfig, hydrationScope, input, market, messages, updateConversation, watchlist, credentialsReady, setInput, statePrefix, workspace]);

  const composerCard = (
    <div className="agent-composer-card">
      <div className="agent-composer-alerts">
        {modelRequired && <p className="agent-model-required" role="status">{activeMode.label}请先配置模型。</p>}
        {conversationDeleteStorageError && (
          <div className="agent-quota-warning" role="alert">{conversationDeleteStorageError}</div>
        )}
        {failedLedgerDeletionIds.length > 0 && (
          <div className="agent-quota-warning agent-cleanup-warning" role="alert">
            <span>{failedLedgerDeletionIds.length} 个已删除对话的运行记录仍待清理。</span>
            <IconButton
              className="agent-cleanup-retry"
              onClick={retryFailedLedgerDeletions}
              disabled={retryingLedgerDeletions || ledgerDeletionInFlightIds.length > 0}
              label="重试清理运行记录"
              icon={retryingLedgerDeletions
                ? <LoaderCircle size={15} className="spin" aria-hidden="true" />
                : <RefreshCw size={15} aria-hidden="true" />}
            />
          </div>
        )}
      </div>
      {workspaceStatus.state === "error" && <WorkspaceSaveStatus />}
      <textarea
        ref={composer.textareaRef}
        className="agent-input"
        value={input}
        maxLength={MAX_AGENT_MESSAGE_CHARS}
        onChange={(event) => setInput(event.target.value)}
        onFocus={composer.onFocus}
        onBlur={composer.onBlur}
        onCompositionStart={composer.onCompositionStart}
        onCompositionEnd={composer.onCompositionEnd}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || composer.mobile || composer.isComposing(event)) return;
          if (window.matchMedia?.(AGENT_LANDSCAPE_TOUCH_QUERY).matches) return;
          event.preventDefault();
          send();
        }}
        placeholder="输入研究问题…"
        aria-label="输入研究问题"
        rows={1}
        disabled={currentRunning || activeConversationDeleting}
      />
      <div className="agent-composer-tools">
        <div className="agent-mode-tabs" role="group" aria-label="对话模式">
          {AGENT_MODES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={item.id === activeMode.id ? "active" : ""}
              aria-pressed={item.id === activeMode.id}
              aria-label={`${item.label}：${item.hint}`}
              title={item.hint}
              onClick={() => changeMode(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="agent-model-trigger"
          aria-haspopup="dialog"
          aria-label={modelLabel}
          title={modelLabel}
          disabled={!credentialsReady}
          onClick={event => {
            settingsTriggerRef.current = event.currentTarget;
            setSettingsRequest(value => value + 1);
          }}
        >
          <Settings2 size={16} aria-hidden="true" />
          <span>{activeLlmConfig?.model || "配置模型"}</span>
        </button>
      </div>
      <p className="workspace-boundary">仅供研究，不构成投资建议。</p>
      <div className="agent-composer-footer">
        <button
          type="button"
          className="send-btn"
          onClick={currentRunning ? cancelActiveRun : send}
          disabled={!currentRunning && (!credentialsReady || activeConversationDeleting || !input.trim() || modelRequired)}
          aria-label={currentRunning ? "停止" : "发送"}
          title={currentRunning ? "停止" : "发送"}
        >
          {currentRunning ? <Square size={17} aria-hidden="true" /> : <Send size={18} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );

  return (
    <div className={`panel-container agent-panel agent-workspace ${railCollapsed ? "rail-collapsed" : ""}`}>
      <aside className="agent-rail" aria-label="Agent 会话历史">
        <div className="agent-rail-header">
          <strong className="agent-rail-label">会话历史</strong>
          <IconButton
            className="agent-rail-toggle"
            onClick={() => setRailCollapsed((collapsed) => !collapsed)}
            aria-expanded={!railCollapsed}
            label={railCollapsed ? "展开会话历史" : "折叠会话历史"}
            icon={railCollapsed ? <PanelLeftOpen size={18} aria-hidden="true" /> : <PanelLeftClose size={18} aria-hidden="true" />}
          />
        </div>

        <label className="agent-rail-search">
          <Search size={15} aria-hidden="true" />
          <input
            aria-label="搜索对话内容"
            value={conversationSearch}
            onChange={(event) => setConversationSearch(event.target.value)}
            placeholder="搜索对话"
          />
        </label>

        <button type="button" className="agent-new-chat" aria-label="新建对话" title="新建对话" onClick={startNewChat}>
          <Plus size={16} aria-hidden="true" /><strong className="agent-new-chat-label">新建对话</strong>
        </button>

        <div className="agent-rail-section">
          <div className="agent-history-list">
            {groupedConversations.length ? groupedConversations.map((group) => (
              <div key={group.label} className="agent-history-group">
                <span className="agent-history-group-label">{group.label}</span>
                {group.items.map((conversation) => (
                  <article
                    key={conversation.id}
                    className={`agent-history-item ${conversation.id === activeConversation?.id ? "active" : ""}`}
                  >
                    <button
                      type="button"
                      className="agent-history-main"
                      aria-current={conversation.id === activeConversation?.id ? "true" : undefined}
                      aria-label={`${conversation.title || "新对话"}，${formatConversationTime(conversation.updatedAt)}，${agentModeLabel(conversation.mode)}，${conversation.messages.length ? `${conversation.messages.length} 条消息` : "未开始"}`}
                      title={`${conversation.title || "新对话"} · ${agentModeLabel(conversation.mode)} · ${formatConversationTime(conversation.updatedAt)}`}
                      onClick={() => switchConversation(conversation.id)}
                    >
                      <span>{conversation.title || "新对话"}</span>
                    </button>
                    <button
                      type="button"
                      className={`agent-history-remove${pendingDeleteId === conversation.id ? " is-confirming" : ""}`}
                      aria-label={pendingDeleteId === conversation.id ? "确认删除" : "删除对话"}
                      title={pendingDeleteId === conversation.id ? "确认删除" : "删除对话"}
                      disabled={runningConversationIds.includes(conversation.id) || ledgerDeletionInFlightIds.includes(conversation.id)}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (pendingDeleteRef.current !== conversation.id) {
                          pendingDeleteRef.current = conversation.id;
                          setPendingDeleteId(conversation.id);
                          return;
                        }
                        pendingDeleteRef.current = null;
                        setPendingDeleteId(null);
                        removeConversation(conversation.id);
                      }}
                    >
                      {pendingDeleteId === conversation.id ? "确认" : <Trash2 size={14} aria-hidden="true" />}
                    </button>
                  </article>
                ))}
              </div>
            )) : (
              <div className="agent-history-empty">没有匹配的对话</div>
            )}
          </div>
        </div>

        <div className="agent-rail-footer agent-rail-model-settings">
          <fieldset
            disabled={!credentialsReady}
            onClickCapture={event => {
              // Clicks inside the portalled dialog also bubble through this fieldset.
              if (event.currentTarget.contains(event.target as Node)) settingsTriggerRef.current = null;
            }}
          >
            <LlmSettingsPanel
              settings={llmSettings}
              onChange={onLlmSettingsChange}
              presentation="dialog"
              openRequest={settingsRequest}
              returnFocusRef={settingsTriggerRef}
            />
          </fieldset>
        </div>
      </aside>

      <section className="agent-chat-stage" aria-label={`Agent 对话：${activeConversation?.title || "新对话"}，${activeMode.label}${activeProvider?.model ? `，模型 ${activeProvider.model}` : ""}`}>
        <button
          type="button"
          className="agent-rail-scrim"
          onClick={() => setRailCollapsed(true)}
          aria-label="关闭对话栏"
        />
        <div className="agent-thread-toolbar">
          <div className="agent-mobile-actions" aria-label="Agent 移动端操作">
            <IconButton
              className="agent-mobile-menu"
              onClick={() => setRailCollapsed(false)}
              label="展开对话栏"
              icon={<Menu size={18} aria-hidden="true" />}
            />
            <IconButton
              className="agent-mobile-new"
              onClick={() => {
                startNewChat();
                setRailCollapsed(true);
              }}
              label="新建对话"
              icon={<Plus size={18} aria-hidden="true" />}
            />
            <IconButton
              className="agent-mobile-history"
              onClick={(event) => openRunHistory(event.currentTarget)}
              label="复盘"
              title="复盘"
              icon={<History size={18} aria-hidden="true" />}
            />
          </div>
          <strong>{activeConversation?.title || "新对话"}</strong>
          <button
            type="button"
            className="icon-button agent-thread-history"
            onClick={(event) => openRunHistory(event.currentTarget)}
            aria-label="复盘"
            title={effectiveLearningBanner?.versionId
              ? `复盘与研究方法（个人学习生效中：${effectiveLearningBanner.versionId}）`
              : effectiveLearningBanner?.paused
                ? "复盘与研究方法（个人学习已暂停）"
                : effectiveLearningBanner?.enabled
                  ? "复盘与研究方法（个人学习已开启，待生效）"
                  : "复盘"}
          >
            <History size={17} aria-hidden="true" />
            <span>
              {effectiveLearningBanner?.paused
                ? "复盘 · 学习已暂停"
                : effectiveLearningBanner?.versionId
                  ? "复盘 · 学习生效中"
                  : effectiveLearningBanner?.enabled
                    ? "复盘 · 学习已开启"
                    : "复盘"}
            </span>
          </button>
        </div>
        <div
          className={`agent-thread ${messages.length === 0 ? "empty" : ""}`}
          ref={threadRef}
          onScroll={handleThreadScroll}
        >
          {messages.length === 0 ? (
            <div className="agent-empty-layout">
              {!input.trim() && (
                <AgentEmptyState
                  mode={activeMode.id}
                  market={market}
                  activeModel={activeLlmConfig?.model}
                  onExample={example => {
                    setInput(example);
                    composer.textareaRef.current?.focus();
                  }}
                />
              )}
              {composerCard}
            </div>
          ) : messages.map((msg, i) => (
            <article key={`${msg.timestamp}-${i}`} className={`agent-message ${msg.role} ${msg.error ? "error" : ""}`}>
              <div className="agent-message-meta">
                <span>{msg.role === "user" ? "你" : "Agent"}</span>
                <time>{new Date(msg.timestamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
                {msg.role === "assistant" && msg.runId && (
                  <>
                    <IconButton className="agent-message-replay" onClick={(event) => openRunReplay(msg.runId!, event.currentTarget)} label="运行记录" title="运行记录" icon={<FileSearch size={15} aria-hidden="true" />} />
                    <IconButton className="agent-message-review" onClick={() => void openEvolutionReview(msg, i)} label="复盘本次研究" title="复盘本次研究" icon={<History size={15} aria-hidden="true" />} />
                    <IconButton className="agent-message-review" disabled={feedbackSubmittingRun === msg.runId || positiveFeedbackRuns[msg.runId]} aria-pressed={Boolean(positiveFeedbackRuns[msg.runId])} onClick={() => void submitQuickFeedback(msg, i, "positive")} label="标记回答有帮助" title={positiveFeedbackRuns[msg.runId] ? "已标记有帮助" : "标记回答有帮助（计入个人学习反馈）"} icon={<ThumbsUp size={15} aria-hidden="true" />} />
                    <IconButton className="agent-message-review" disabled={feedbackSubmittingRun === msg.runId} onClick={() => setCorrectionDraft({ runId: msg.runId!, index: i, text: "" })} label="记录对话纠偏" title="记录对话纠偏（用于个人学习候选）" icon={<MessageSquareWarning size={15} aria-hidden="true" />} />
                  </>
                )}
              </div>
              {msg.runId && feedbackNoticeByRun[msg.runId] && (
                <p className="evolution-note" role="status">{feedbackNoticeByRun[msg.runId]}</p>
              )}
              {msg.runId && correctionDraft?.runId === msg.runId && (
                <div className="evolution-rule">
                  <textarea
                    aria-label="输入个人学习纠偏说明"
                    placeholder="说明哪里需要改进（如：先对比现金流再看估值、注明口径日期）"
                    value={correctionDraft.text}
                    onChange={(event) => setCorrectionDraft({ ...correctionDraft, text: event.currentTarget.value })}
                  />
                  <div className="evolution-rule-actions">
                    <button type="button" disabled={feedbackSubmittingRun === msg.runId || !correctionDraft.text.trim()} onClick={() => void submitQuickFeedback(msg, i, "correction", correctionDraft.text)}>{feedbackSubmittingRun === msg.runId ? "提交中…" : "提交纠偏"}</button>
                    <button type="button" disabled={feedbackSubmittingRun === msg.runId} onClick={() => setCorrectionDraft(null)}>取消</button>
                  </div>
                </div>
              )}
              <div className="agent-message-body">
                {msg.result ? (
                  <AgentResultView
                    result={msg.result}
                    reply={msg.content}
                    watchlist={watchlist}
                    onToggleWatchlist={toggleWatchlist}
                    onOpenPersonalLearning={openPersonalLearning}
                    onSelectNextAction={(action) => {
                      setInput(action);
                      composer.textareaRef.current?.focus();
                    }}
                  />
                ) : msg.steps && currentRunning ? (
                  <AgentSteps steps={msg.steps} fallback={msg.content} />
                ) : msg.role === "assistant" && !msg.error ? (
                  <div className="agent-final-reply"><AgentMarkdown text={sanitizeLegacyAgentReply(msg.content)} /></div>
                ) : (
                  <p className="agent-final-reply">{msg.role === "assistant" ? sanitizeLegacyAgentReply(msg.content) : msg.content}</p>
                )}
              </div>
            </article>
          ))}
        </div>
        {messages.length > 0 && composerCard}
        <AgentRunDrawer
          open={replayOpen}
          activeConversationId={activeConversation?.id}
          initialRunId={replayRunId}
          initialTab={drawerTab}
          finishedRunId={finishedRunId}
          finishedRunConversationId={finishedRunConversationId}
          ledgerRevision={ledgerRevision}
          llm={activeLlmConfig}
          onReviewRun={openEvolutionReviewDetail}
          returnFocusElement={replayTriggerRef.current}
          watchlist={watchlist}
          onToggleWatchlist={toggleWatchlist}
          onClose={closeRunReplay}
        />
        {evolutionReviewLoading && <div className="evolution-review-loading" role="status">正在生成研究复盘…</div>}
        {evolutionReview && <EvolutionReviewCard review={evolutionReview} llm={activeLlmConfig} onClose={() => setEvolutionReview(undefined)} />}
      </section>
    </div>
  );
}

function AgentEmptyState({
  mode,
  market = "cn",
  activeModel,
  onExample,
}: {
  mode: AgentMode;
  market?: "cn" | "hk";
  activeModel?: string;
  onExample: (example: string) => void;
}) {
  const needsModel = mode !== "quick" && !activeModel;
  return (
    <div className="agent-empty-state">
      <div className="agent-empty-copy">
        <h2>有什么可以帮忙？</h2>
        {!activeModel && <p role="status">模型未配置；快速模式用本地数据。</p>}
      </div>
      <div className="agent-examples">
        {(market === "hk" ? HK_AGENT_EXAMPLES : AGENT_EXAMPLES)[mode].map((example) => (
          <button
            key={example}
            type="button"
            disabled={needsModel}
            onClick={() => { if (!needsModel) onExample(example); }}
          >
            {example}
            <ArrowUpRight size={16} aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
}
function AgentSteps({ steps, fallback }: { steps: AgentStep[]; fallback: string }) {
  const latest = steps.at(-1);
  const percent = latest?.percent;
  return (
    <p className="agent-stream-status" role="status" aria-atomic="true">
      <LoaderCircle className="spin" size={16} aria-hidden="true" />
      <span>{latest?.label || fallback}</span>
      {percent !== undefined && percent > 0 && percent <= 100 && <strong>{Math.round(percent)}%</strong>}
    </p>
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function mergeStep(steps: AgentStep[], step: AgentStep): AgentStep[] {
  // A stage can report progress again after a tool completes.
  return [...steps.filter(item => item.stage !== step.stage), step];
}
function updateAssistantProgress(
  conversationId: string,
  updateConversation: (conversationId: string, updater: (conversation: AgentConversation) => AgentConversation) => void,
  step: AgentStep,
  content: string,
) {
  updateConversation(conversationId, (conversation) => ({
    ...conversation,
    messages: conversation.messages.map((message, index) => {
      if (index !== conversation.messages.length - 1) return message;
      return {
        ...message,
        content,
        steps: mergeStep(message.steps || [], step),
      };
    }),
    updatedAt: Date.now(),
  }));
}

function sanitizeLegacyAgentReply(content: string): string {
  const original = String(content || "").trim();
  if (!original) return "";
  const kept = original.split(/\r?\n/).filter(line => !isAgentNoiseLine(line.trim()));
  return kept.join("\n").trim() || original;
}

function isAgentNoiseLine(line: string): boolean {
  return [
    /^Android short/i,
    /^Android .* returned \d+ items/i,
    /^RAG 只在/i,
    /^未接入模型/,
    /^当前范围没有供应链/,
    /^消息缓存:/,
    /^移动端已使用/,
    /^暂未找到相关股票/,
    /stocktopicer[\\/]+news[\\/]+news-cache\.json/i,
  ].some((pattern) => pattern.test(line));
}

function createConversation(mode: AgentMode = "quick"): AgentConversation {
  const now = Date.now();
  return {
    id: crypto.randomUUID?.() || `agent-conversation-${now}`,
    title: "新对话",
    mode,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
}

function usePersistentLedgerDeletionIds(): [string[], string[], () => void] {
  const [pendingIds, setPendingIds] = useState<string[]>(() => Array.from(persistedPendingLedgerDeletionIds()));
  const [markerIds, setMarkerIds] = useState<string[]>(() => Array.from(persistedLedgerDeletionIds()));
  const sync = useCallback(() => {
    setPendingIds(Array.from(persistedPendingLedgerDeletionIds()));
    setMarkerIds(Array.from(persistedLedgerDeletionIds()));
  }, []);
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(AGENT_FAILED_LEDGER_DELETION_PREFIX)) sync();
    };
    window.addEventListener?.("storage", handleStorage);
    return () => window.removeEventListener?.("storage", handleStorage);
  }, [sync]);
  return [pendingIds, markerIds, sync];
}

function ledgerDeletionTombstoneKey(conversationId: string): string {
  return `${AGENT_FAILED_LEDGER_DELETION_PREFIX}${encodeURIComponent(conversationId)}`;
}

function prepareConversationDeletion(conversationId: string): boolean {
  try {
    localStorage.setItem(ledgerDeletionTombstoneKey(conversationId), "pending");
    return true;
  } catch {
    return false;
  }
}

function persistLedgerDeletionCompletion(conversationId: string): boolean {
  try {
    localStorage.setItem(ledgerDeletionTombstoneKey(conversationId), "completed");
    return true;
  } catch {
    return false;
  }
}

function persistConversationRemoval(conversationId: string): boolean {
  try {
    const stored = localStorage.getItem(AGENT_HISTORY_KEY);
    const conversations = stored ? JSON.parse(stored) : [];
    if (!Array.isArray(conversations)) return false;
    const remaining = conversations.filter((conversation) => (
      String(conversation?.id || "").trim() !== conversationId
    ));
    localStorage.setItem(
      AGENT_HISTORY_KEY,
      JSON.stringify(remaining.length ? remaining : [createConversation()]),
    );
    return true;
  } catch {
    return false;
  }
}

function isBoundedAgentIdentity(value: string): boolean {
  return value.length > 0 && new TextEncoder().encode(value).byteLength <= MAX_AGENT_RUN_ID_BYTES;
}

export function sanitizeAgentConversations(value: AgentConversation[]): AgentConversation[] {
  if (!Array.isArray(value)) return [createConversation()];
  const pendingDeletionIds = persistedLedgerDeletionIds();
  const sanitized = value
    .filter((item) => {
      if (!item || typeof item !== "object") return false;
      const id = String(item.id || "").trim();
      return !conversationDeletionCompletedIds.has(id) && !pendingDeletionIds.has(id);
    })
    .map((item) => {
      const mode = AGENT_MODES.some((modeItem) => modeItem.id === item.mode) ? item.mode : "quick";
      const storedId = String(item.id || "").trim();
      const id = isBoundedAgentIdentity(storedId)
        ? storedId
        : crypto.randomUUID?.() || `agent-conversation-${Date.now()}`;
      // Persist only a lightweight transcript: drop the heavy `result` payload and the
      // transient `steps` progress list. Screen/backtest/news results can be large and
      // would otherwise blow past the localStorage quota; the reply text in `content`
      // is enough to reconstruct the conversation on reload.
      const messages: ChatMessage[] = Array.isArray(item.messages)
        ? item.messages
            .filter((message) => message?.role === "user" || message?.role === "assistant")
            .map((message) => ({
              role: message.role,
              content: String(message.content || ""),
              timestamp: Number(message.timestamp || Date.now()),
              ...(typeof message.runId === "string" && isBoundedAgentIdentity(message.runId.trim())
                ? { runId: message.runId.trim() }
                : {}),
              error: Boolean(message.error),
            }))
        : [];
      return {
        id,
        title: String(item.title || titleFromMessages(messages) || "新对话"),
        mode,
        messages,
        createdAt: Number(item.createdAt || Date.now()),
        updatedAt: Number(item.updatedAt || item.createdAt || Date.now()),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_AGENT_CONVERSATIONS);
  return sanitized.length ? sanitized : [createConversation()];
}

function persistedLedgerDeletionIds(status?: "pending" | "completed"): Set<string> {
  const ids = new Set<string>();
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(AGENT_FAILED_LEDGER_DELETION_PREFIX)) continue;
      if (status && localStorage.getItem(key) !== status) continue;
      const encodedId = key.slice(AGENT_FAILED_LEDGER_DELETION_PREFIX.length);
      let id: string;
      try {
        id = decodeURIComponent(encodedId).trim();
      } catch {
        continue;
      }
      if (isBoundedAgentIdentity(id) && !conversationDeletionCompletedIds.has(id)) ids.add(id);
    }
  } catch {
    return ids;
  }
  return ids;
}

function persistedPendingLedgerDeletionIds(): Set<string> {
  return persistedLedgerDeletionIds("pending");
}

function titleFromMessages(messages: ChatMessage[]): string {
  return titleFromMessage(messages.find((message) => message.role === "user")?.content || "");
}

function titleFromMessage(message: string): string {
  const compact = message.replace(/\s+/g, " ").trim();
  if (!compact) return "新对话";
  return compact.length > 24 ? `${compact.slice(0, 24)}...` : compact;
}

function formatConversationTime(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

async function requestAgentStream(
  payload: Record<string, unknown>,
  onEvent: (event: AgentStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  if (isTauriRuntime()) return requestTauriAgentStream(payload, onEvent, signal);
  return requestDesktopAgentStream(payload, onEvent, signal);
}

async function requestDesktopAgentStream(
  payload: Record<string, unknown>,
  onEvent: (event: AgentStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch("/api/agent/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
  if (!response.body?.getReader) throw new Error("当前浏览器无法读取流式响应。");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() || "";
    for (const block of blocks) {
      const event = parseSseBlock(block);
      if (event) onEvent(event);
    }
  }
  const trailing = parseSseBlock(buffer);
  if (trailing) onEvent(trailing);
}

async function requestTauriAgentStream(
  payload: Record<string, unknown>,
  onEvent: (event: AgentStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const invoke = getTauriInvoke();
  const listen = getTauriListen();
  if (!invoke || !listen) throw new Error("Tauri 事件桥不可用。");
  const runId = String(payload.run_id || "");
  let sawResult = false;
  let unlisten: (() => void) | undefined;
  let removeAbortListener: (() => void) | undefined;
  try {
    unlisten = await listen("agent-stream-event", (event) => {
      const normalized = normalizeAgentStreamEvent(event);
      if (!normalized || normalized.run_id !== runId) return;
      if (normalized.type === "result") sawResult = true;
      onEvent(normalized);
    });
    const invocation = invoke<AgentResult>("api_agent_stream", {
      payload: buildTauriAgentPayload({ ...payload, run_id: runId }),
    });
    const aborted = new Promise<never>((_, reject) => {
      const abort = () => {
        void Promise.resolve(invoke("api_agent_cancel", { payload: { run_id: runId } })).catch(() => undefined);
        const error = new Error("已取消");
        error.name = "AbortError";
        reject(error);
      };
      if (signal.aborted) abort();
      else {
        signal.addEventListener("abort", abort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", abort);
      }
    });
    const response = await Promise.race([invocation, aborted]);
    if (!sawResult && response) onEvent({ run_id: runId, type: "result", response: normalizeAgentResult(response) });
  } finally {
    removeAbortListener?.();
    unlisten?.();
  }
}
