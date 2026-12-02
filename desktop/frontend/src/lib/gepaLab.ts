import type { LlmClientConfig } from "../types";
import { getJson, getTauriListen, isTauriRuntime, postJson } from "./tauri";

export interface GepaRunReport {
  run_id: string;
  status: string;
  profile_id: string;
  base_prompt_version: string;
  candidate_prompt_version?: string | null;
  eval_suite_version: string;
  replay_profile?: string;
  dataset_sha256: string;
  engine_version: string;
  seed: number;
  max_metric_calls: number;
  baseline_validation_score?: number | null;
  baseline_holdout_score?: number | null;
  candidate_validation_score?: number | null;
  candidate_holdout_score?: number | null;
  baseline_holdout?: Array<GepaCaseSummary>;
  baseline_validation?: Array<GepaCaseSummary>;
  candidate_validation?: Array<GepaCaseSummary>;
  candidate_holdout?: Array<GepaCaseSummary>;
  candidate_body?: string | null;
  apply_gate?: {
    passed?: boolean;
    validation_non_regression?: boolean;
    holdout_non_regression?: boolean;
    hard_failures?: number;
  } | null;
  selected_rules?: GepaRuleReference[];
  error?: string | null;
}

export interface GepaRuleReference {
  rule_id: string;
  version: number;
}

export interface NormalizedGepaRunReport extends GepaRunReport {
  selected_rules: GepaRuleReference[];
}

export interface GepaCaseSummary {
  id: string;
  score: number;
  hard_failure?: string | null;
  feedback?: string[];
  response?: unknown;
  trajectory?: Array<{
    tool_name?: string;
    normalized_arguments?: unknown;
    sequence_index?: number;
    status?: string;
    side_effect_class?: string;
    evidence_document_ids?: string[];
  }>;
}

export interface GepaEvent {
  run_id?: string;
  type?: string;
  stage?: string;
  percent?: number;
  message?: string;
  report?: GepaRunReport;
}

export function gepaLabAvailable(): boolean {
  return isTauriRuntime();
}

export async function getGepaStatus(): Promise<{ enabled: boolean; compiled?: boolean; engine_version?: string }> {
  return getJson("/api/agent/gepa/status");
}

export async function startGepaRun(
  llm: LlmClientConfig,
  profileId: string,
  maxMetricCalls: number,
  selectedRules: readonly GepaRuleReference[],
): Promise<{ run_id: string; status: string; profile_id: string; base_prompt_version: string; dataset_sha256: string }> {
  return postJson("/api/agent/gepa/start", {
    llm,
    profile_id: profileId,
    max_metric_calls: maxMetricCalls,
    selected_rules: selectedRules,
  });
}

export async function cancelGepaRun(runId: string): Promise<{ run_id: string; cancelled: boolean }> {
  return postJson("/api/agent/gepa/cancel", { run_id: runId });
}

type GepaReportState =
  | { run_id: string; status: "running" }
  | (GepaRunReport & { status: "completed" | "cancelled" | "failed" });

export async function getGepaReport(runId: string) {
  const report = await postJson<GepaReportState>("/api/agent/gepa/report", { run_id: runId });
  return report.status === "running" ? report : normalizeGepaRunReport(report);
}

export async function applyGepaRun(runId: string, expectedBasePromptVersion: string): Promise<Record<string, unknown>> {
  return postJson("/api/agent/gepa/apply", { run_id: runId, expected_base_prompt_version: expectedBasePromptVersion });
}

export async function listenGepaEvents(handler: (event: GepaEvent) => void): Promise<(() => void) | undefined> {
  const listen = getTauriListen();
  if (!listen) return undefined;
  return listen("agent-gepa-event", (event) => {
    const payload = event && typeof event === "object" && "payload" in event ? (event as { payload?: unknown }).payload : event;
    if (payload && typeof payload === "object") {
      const gepaEvent = payload as GepaEvent;
      handler(gepaEvent.report
        ? { ...gepaEvent, report: normalizeGepaRunReport(gepaEvent.report) }
        : gepaEvent);
    }
  });
}

function normalizeGepaRunReport<Report extends GepaRunReport>(report: Report): Report & NormalizedGepaRunReport {
  return {
    ...report,
    selected_rules: report.selected_rules || [],
  };
}
