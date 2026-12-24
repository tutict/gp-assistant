import type { ScreenCriteria } from "../types";
import type { SentimentStage } from "../types/sentiment";

export type EvolutionSentimentStage = SentimentStage;
export interface SentimentBacktestMetrics {
  returned: number;
  maxDrawdown: number | null;
  concentration: number | null;
  totalReturn?: number | null;
  excessReturn?: number | null;
  transactionCostBps?: number;
  benchmark?: string;
  [key: string]: unknown;
}
export interface SentimentBacktestSummary {
  period: string;
  baseline: SentimentBacktestMetrics;
  candidate: SentimentBacktestMetrics;
  validationId?: string;
  serverPassed?: boolean;
  gateReasons?: string[];
  validationTier?: string;
  formalScoringEligible?: boolean;
  pitNotice?: string;
}
export interface SentimentProposalInput { stage: EvolutionSentimentStage; marketRegime?: string | null; currentCriteria: ScreenCriteria; evidenceIds: string[]; evidenceSummary: string; backtest: SentimentBacktestSummary }
export interface SentimentParameterChange { field: keyof ScreenCriteria; before: number | string | boolean | undefined; after: number | string | boolean | undefined; relativeChange: number; reason: string }
export interface SentimentParameterProposal {
  templateId: string;
  stage: EvolutionSentimentStage;
  marketRegime: string | null;
  changes: SentimentParameterChange[];
  protectedFields: Array<keyof ScreenCriteria | "data_source" | "tool_permissions">;
  evidenceIds: string[];
  evidenceSummary: string;
  backtest: SentimentBacktestSummary;
  requiresConfirmation: true;
  canSaveStrategy: boolean;
  formalScoringEligible: false;
  pitNotice: string;
}

const PROTECTED_FIELDS: SentimentParameterProposal["protectedFields"] = ["include_st", "market_scope", "industry", "data_source", "tool_permissions"];
const DEFAULT_PIT_NOTICE = "当前本地缺少真实 PIT 历史情绪数据，仅作为可回测研究候选并可临时应用到筛选条件，不改写正式评分权重。";
const FIELD_LABELS: Record<string, string> = {
  max_pe: "市盈率上限 (PE)",
  max_pb: "市净率上限 (PB)",
  min_roe: "ROE 下限",
  min_market_cap_billion: "最小市值",
  min_deducted_net_profit_billion: "扣非净利润下限",
  min_deducted_net_profit_margin: "扣非净利率下限",
  min_deducted_net_profit_growth_rate: "扣非净利增速下限",
  limit: "候选数量上限",
  primary_limit: "主候选数量上限",
  exploration_limit: "探索候选上限",
  score_profile: "评分风格",
};

export function sentimentFieldLabel(field: string): string {
  return FIELD_LABELS[field] || field;
}

export function formatSentimentFieldValue(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "未设置";
  if (typeof value === "number" && Number.isFinite(value)) {
    if (field === "min_roe") {
      const pct = Math.abs(value) <= 1 ? value * 100 : value;
      return `${Number(pct.toFixed(2))}%`;
    }
    if (field === "min_deducted_net_profit_margin" || field === "min_deducted_net_profit_growth_rate") {
      return `${Number(value.toFixed(2))}%`;
    }
    if (field === "min_market_cap_billion" || field === "min_deducted_net_profit_billion") {
      return `${Number(value.toFixed(2))} 亿`;
    }
    if (field === "limit" || field === "primary_limit" || field === "exploration_limit") return `${Math.round(value)} 只`;
    return String(Number(value.toFixed(2)));
  }
  if (field === "score_profile") {
    return ({ balanced: "综合平衡", quality: "稳健质量", trend: "趋势轮动", rotation: "趋势轮动" } as Record<string, string>)[String(value)] || String(value);
  }
  return String(value);
}
const INTEGER_FIELDS = new Set<string>(["limit", "primary_limit", "exploration_limit"]);
const round = (value: number) => Math.round(value * 100) / 100;
function boundedNumericChange(field: keyof ScreenCriteria, before: number | undefined, ratio: number, reason: string): SentimentParameterChange | null {
  if (before == null || !Number.isFinite(before)) return null;
  const after = INTEGER_FIELDS.has(field)
    ? Math.max(1, Math.round(before * (1 + ratio)))
    : round(before * (1 + ratio));
  return { field, before, after, relativeChange: ratio, reason };
}
function proposalChanges(input: SentimentProposalInput): SentimentParameterChange[] {
  const { currentCriteria: criteria, stage } = input;
  if (stage === "证据不足") return [];
  const changes: Array<SentimentParameterChange | null> = [];
  if (stage === "过热") changes.push(boundedNumericChange("max_pe", criteria.max_pe, -0.1, "情绪过热时收紧估值上限"), boundedNumericChange("max_pb", criteria.max_pb, -0.1, "情绪过热时收紧估值上限"), boundedNumericChange("limit", criteria.limit, -0.1, "情绪过热时减少候选噪声"));
  else if (stage === "降温") changes.push(boundedNumericChange("max_pe", criteria.max_pe, -0.2, "降温阶段收紧估值上限"), boundedNumericChange("max_pb", criteria.max_pb, -0.15, "降温阶段收紧估值上限"), boundedNumericChange("min_roe", criteria.min_roe, 0.1, "降温阶段提高质量门槛"), boundedNumericChange("min_deducted_net_profit_growth_rate", criteria.min_deducted_net_profit_growth_rate, 0.1, "降温阶段提高盈利增长门槛"));
  else if (stage === "低迷") changes.push(boundedNumericChange("min_market_cap_billion", criteria.min_market_cap_billion, 0.2, "低迷阶段优先保留流动性与规模"), boundedNumericChange("min_roe", criteria.min_roe, 0.1, "低迷阶段提高质量门槛"));
  else if (stage === "修复") changes.push(boundedNumericChange("min_deducted_net_profit_growth_rate", criteria.min_deducted_net_profit_growth_rate, 0.1, "修复阶段提高盈利修复门槛"), boundedNumericChange("limit", criteria.limit, 0.1, "修复阶段保留适度探索空间"));
  else if (stage === "中性／分歧") changes.push(boundedNumericChange("min_roe", criteria.min_roe, 0.05, "分歧阶段轻微提高质量门槛"));
  return changes.filter((change): change is SentimentParameterChange => Boolean(change));
}
export function buildSentimentParameterProposal(input: SentimentProposalInput): SentimentParameterProposal {
  const changes = proposalChanges(input).map((change) => ({ ...change, relativeChange: Math.max(-0.2, Math.min(0.2, change.relativeChange)) }));
  const backtestPassed = input.backtest.serverPassed === true && Boolean(input.backtest.validationId);
  return {
    templateId: input.stage === "证据不足" ? "insufficient-evidence-v1" : `sentiment-${input.stage}-v1`,
    stage: input.stage,
    marketRegime: input.marketRegime ?? null,
    changes,
    protectedFields: [...PROTECTED_FIELDS],
    evidenceIds: [...input.evidenceIds],
    evidenceSummary: input.evidenceSummary,
    backtest: input.backtest,
    requiresConfirmation: true,
    canSaveStrategy: input.stage !== "证据不足" && input.evidenceIds.length > 0 && changes.length > 0 && backtestPassed,
    formalScoringEligible: false,
    pitNotice: input.backtest.pitNotice || DEFAULT_PIT_NOTICE,
  };
}
