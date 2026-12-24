import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const evolutionApi = vi.hoisted(() => ({
  actOnPersonalLearningVersion: vi.fn(),
  deleteEvolutionRule: vi.fn(),
  editEvolutionRule: vi.fn(),
  evaluatePersonalLearning: vi.fn(),
  getEvolutionProfile: vi.fn(),
  getPersonalLearningState: vi.fn(() => Promise.resolve(null)),
  resetEvolutionProfile: vi.fn(),
  setEvolutionRuleStatus: vi.fn(),
  suppressEvolutionKind: vi.fn(),
  unsuppressEvolutionKind: vi.fn(),
  updateEvolutionSettings: vi.fn(),
}));
const gepaApi = vi.hoisted(() => ({
  gepaLabAvailable: vi.fn(() => true),
  getGepaStatus: vi.fn(),
  startGepaRun: vi.fn(),
  applyGepaRun: vi.fn(),
  cancelGepaRun: vi.fn(),
  getGepaReport: vi.fn(),
  listenGepaEvents: vi.fn(),
}));

vi.mock("../../lib/evolution", () => evolutionApi);
vi.mock("../../lib/gepaLab", () => gepaApi);

import { ResearchMethodWorkbench } from "./ResearchMethodWorkbench";
import type { GepaEvent, GepaRunReport } from "../../lib/gepaLab";
import type { EvolutionProfile } from "../../lib/evolution";

let renderer: ReactTestRenderer;
let emitGepaEvent: ((event: GepaEvent) => void) | undefined;

function sampleProfile(): EvolutionProfile {
  return {
    settings: {
      enabled: true,
      coach_mode: true,
      local_only: true,
      review_trigger: "explicit",
      retain_raw_conversation: false,
      profile_version: 4,
    },
    profile_version: 4,
    rules: [
      {
        rule_id: "rule-source-date",
        kind: "evidence_coverage",
        statement: "先核对公告原文和披露日期，再形成结论。",
        source_review_id: "review-1",
        evidence_refs: ["filing-1"],
        status: "active",
        version: 3,
        confirmed_at: 1,
      },
      {
        rule_id: "rule-paused",
        kind: "invalidation",
        statement: "结论需要写清失效条件。",
        source_review_id: "review-2",
        evidence_refs: ["filing-2"],
        status: "paused",
        version: 2,
        confirmed_at: 2,
      },
    ],
    suppressed_kinds: [],
  };
}

function report(runId: string, selectedRules: GepaRunReport["selected_rules"] = []): GepaRunReport {
  return {
    run_id: runId,
    status: "completed",
    profile_id: "value_compounder_v1",
    base_prompt_version: "base-v1",
    candidate_prompt_version: "candidate-v1",
    eval_suite_version: "agent-gepa-eval-v1",
    replay_profile: "model-backed_v1_shared_runtime",
    dataset_sha256: "dataset-hash",
    engine_version: "engine-v1",
    seed: 42,
    max_metric_calls: 60,
    baseline_validation_score: 0.7,
    baseline_holdout_score: 0.65,
    candidate_validation_score: 0.8,
    candidate_holdout_score: 0.7,
    baseline_validation: [],
    baseline_holdout: [],
    candidate_validation: [],
    candidate_holdout: [],
    candidate_body: "候选研究方法",
    selected_rules: selectedRules,
    apply_gate: { passed: true },
  };
}

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => typeof child === "string" ? child : textOf(child)).join("");
}

function buttonByText(text: string): ReactTestInstance {
  return renderer.root.findAllByType("button").find((button) => textOf(button).includes(text))!;
}

function selectionCheckbox(statement = "先核对公告原文和披露日期，再形成结论。"): ReactTestInstance {
  return renderer.root.findByProps({ "aria-label": "本次实验选用规则：" + statement });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  emitGepaEvent = undefined;
  evolutionApi.getEvolutionProfile.mockResolvedValue(sampleProfile());
  evolutionApi.updateEvolutionSettings.mockResolvedValue(sampleProfile().settings);
  evolutionApi.editEvolutionRule.mockResolvedValue(sampleProfile());
  evolutionApi.setEvolutionRuleStatus.mockResolvedValue(sampleProfile());
  evolutionApi.deleteEvolutionRule.mockResolvedValue(sampleProfile());
  evolutionApi.resetEvolutionProfile.mockResolvedValue({ ...sampleProfile(), rules: [] });
  evolutionApi.suppressEvolutionKind.mockResolvedValue(sampleProfile());
  evolutionApi.unsuppressEvolutionKind.mockResolvedValue(sampleProfile());
  gepaApi.getGepaStatus.mockResolvedValue({ enabled: true, engine_version: "engine-v1" });
  gepaApi.startGepaRun.mockResolvedValue({
    run_id: "run-1",
    status: "running",
    profile_id: "value_compounder_v1",
    base_prompt_version: "base-v1",
    dataset_sha256: "dataset-hash",
  });
  gepaApi.listenGepaEvents.mockImplementation(async (handler: (event: GepaEvent) => void) => {
    emitGepaEvent = handler;
    return () => undefined;
  });
});

afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
});

describe("ResearchMethodWorkbench", () => {
  it("combines profile management and method experiments with clear data handling", async () => {
    await act(async () => {
      renderer = create(
        <ResearchMethodWorkbench llm={{ model: "test-model", credential_ref: "provider-ref" }} />,
      );
    });
    await flush();

    expect(textOf(renderer.root)).toContain("个人学习与已迁移规则");
    expect(textOf(renderer.root)).not.toContain("研究画像");
    expect(textOf(renderer.root)).toContain("开启个人学习");
    expect(textOf(renderer.root)).toContain("允许将脱敏后的个人学习方法发送给远程模型");
    expect(textOf(renderer.root)).toContain("基础研究方法");
    expect(textOf(renderer.root)).toContain("游资早期研究");
    expect(textOf(renderer.root)).toContain("价值复利研究");
    expect(textOf(renderer.root)).toContain("30");
    expect(textOf(renderer.root)).toContain("60");
    expect(textOf(renderer.root)).toContain("120");
    expect(textOf(renderer.root)).toContain("发送给当前 Agent 模型");
    expect(textOf(renderer.root)).toContain("内置固定合成测试集");
    expect(textOf(renderer.root)).toContain("实验报告保存在本机");
    expect(selectionCheckbox().props.disabled).toBe(false);
    expect(renderer.root.findAllByProps({
      "aria-label": "本次实验选用规则：结论需要写清失效条件。",
    })).toHaveLength(0);
  });

  it("sends only selected active rules and clears selection for the next run", async () => {
    await act(async () => {
      renderer = create(
        <ResearchMethodWorkbench llm={{ model: "test-model", credential_ref: "provider-ref" }} />,
      );
    });
    await flush();

    await act(async () => {
      selectionCheckbox().props.onChange({ currentTarget: { checked: true } });
    });
    expect(buttonByText("开始 GEPA 实验").props.disabled).toBe(true);
    const consent = renderer.root.findAllByType("label").find((node) => textOf(node).includes("确认发送本次选中的"))!;
    await act(async () => {
      consent.findByType("input").props.onChange({ currentTarget: { checked: true } });
    });
    await act(async () => {
      buttonByText("开始 GEPA 实验").props.onClick();
    });

    expect(gepaApi.startGepaRun).toHaveBeenCalledWith(
      { model: "test-model", credential_ref: "provider-ref" },
      "value_compounder_v1",
      60,
      [{ rule_id: "rule-source-date", version: 3 }],
    );

    await act(async () => {
      emitGepaEvent?.({
        run_id: "run-1",
        type: "complete",
        report: report("run-1", [{ rule_id: "rule-source-date", version: 3 }]),
      });
    });
    expect(textOf(renderer.root)).toContain("rule-source-date");

    await act(async () => {
      buttonByText("新建实验").props.onClick();
    });
    expect(selectionCheckbox().props.checked).toBe(false);

    await act(async () => {
      buttonByText("开始 GEPA 实验").props.onClick();
    });
    expect(gepaApi.startGepaRun).toHaveBeenLastCalledWith(
      { model: "test-model", credential_ref: "provider-ref" },
      "value_compounder_v1",
      60,
      [],
    );
  });

  it("requires reselection and fresh consent when a selected rule version changes", async () => {
    await act(async () => {
      renderer = create(
        <ResearchMethodWorkbench llm={{ model: "test-model", credential_ref: "provider-ref" }} />,
      );
    });
    await flush();

    await act(async () => {
      selectionCheckbox().props.onChange({ currentTarget: { checked: true } });
    });
    const consent = renderer.root.findAllByType("label").find((node) => textOf(node).includes("确认发送本次选中的"))!;
    await act(async () => {
      consent.findByType("input").props.onChange({ currentTarget: { checked: true } });
    });
    expect(buttonByText("开始 GEPA 实验").props.disabled).toBe(false);

    const updatedProfile = sampleProfile();
    updatedProfile.rules[0] = { ...updatedProfile.rules[0], statement: "其他窗口编辑了规则。", version: 4 };
    evolutionApi.getEvolutionProfile.mockResolvedValueOnce(updatedProfile);
    await act(async () => {
      buttonByText("刷新规则").props.onClick();
    });

    expect(selectionCheckbox("其他窗口编辑了规则。").props.checked).toBe(false);
    expect(buttonByText("开始 GEPA 实验").props.disabled).toBe(false);
    expect(gepaApi.startGepaRun).not.toHaveBeenCalled();
    const selected = selectionCheckbox("其他窗口编辑了规则。");
    await act(async () => {
      selected.props.onChange({ currentTarget: { checked: true } });
    });
    expect(buttonByText("开始 GEPA 实验").props.disabled).toBe(true);
  });

  it("keeps a rejected edit visible after refreshing rules", async () => {
    evolutionApi.editEvolutionRule.mockRejectedValueOnce(new Error("规则正文太长"));
    await act(async () => {
      renderer = create(<ResearchMethodWorkbench />);
    });
    await act(async () => buttonByText("编辑").props.onClick());
    await act(async () => buttonByText("保存编辑").props.onClick());

    expect(textOf(renderer.root)).toContain("规则正文太长");
    expect(renderer.root.findAllByType("textarea")).toHaveLength(1);
  });

  it("stops showing a run as active when report polling repeatedly fails", async () => {
    vi.useFakeTimers();
    try {
      gepaApi.getGepaReport.mockRejectedValue(new Error("报告未保存"));
      await act(async () => {
        renderer = create(<ResearchMethodWorkbench llm={{ model: "test-model", credential_ref: "provider-ref" }} />);
      });
      await act(async () => buttonByText("开始 GEPA 实验").props.onClick());
      await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });

      expect(buttonByText("开始 GEPA 实验")).toBeDefined();
      expect(textOf(renderer.root)).toContain("报告未保存");
    } finally {
      gepaApi.getGepaReport.mockReset();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("uses the report gate before allowing a confirmed apply (%s)", async (passed) => {
    const llm = { model: "test-model", credential_ref: "provider-ref" };
    await act(async () => {
      renderer = create(<ResearchMethodWorkbench llm={llm} />);
    });
    await act(async () => buttonByText("开始 GEPA 实验").props.onClick());
    await act(async () => {
      emitGepaEvent?.({
        run_id: "run-1", type: "complete", report: { ...report("run-1"), apply_gate: { passed } },
      });
    });
    expect(gepaApi.applyGepaRun).not.toHaveBeenCalled();
    if (!passed) {
      expect(buttonByText("应用候选到本机方法卡")).toBeUndefined();
      return;
    }
    await act(async () => buttonByText("应用候选到本机方法卡").props.onClick());
    expect(gepaApi.applyGepaRun).not.toHaveBeenCalled();
    await act(async () => buttonByText("确认应用").props.onClick());
    expect(gepaApi.applyGepaRun).toHaveBeenCalledWith("run-1", "base-v1");
  });

  it("shows Chinese personal learning metadata, method preview, evaluate feedback and two-step version deletion", async () => {
    evolutionApi.getPersonalLearningState.mockResolvedValue({
      user_scope_id: "local-default",
      settings: sampleProfile().settings,
      active_version: {
        enabled: true,
        paused: false,
        allow_remote_learning_llm: false,
        user_scope_id: "local-default",
        version_id: "plv-100",
        source_kind: "real_conversations",
        method_body: "先核验现金流再看估值。",
      },
      migrated_rules: [],
      suppressed_kinds: [],
      samples_summary: { total: 3, labeled_count: 2, correction_count: 1, feedback_count: 1, verified_tool_count: 0, unlabeled_count: 1 },
      versions: [{
        version_id: "plv-100",
        user_scope_id: "local-default",
        profile_id: "value_compounder_v1",
        base_prompt_version: "rig-agent-runtime-v1",
        status: "active",
        source_kind: "real_conversations",
        method_body: "先核验现金流再看估值。",
        rule_ids: [],
        train_sample_ids: ["s1"],
        val_sample_ids: ["s2"],
        split_strategy: "session_time_split",
        eval_summary: {},
        gate_passed: true,
        gate_reasons: [],
        remote_llm_used: false,
        created_at: 1,
      }],
      gepa_engine_status: { compiled: true, allowed: true, synthetic_benchmark_disclosure: "固定合成测试集" },
    } as never);
    evolutionApi.evaluatePersonalLearning.mockResolvedValue({
      version_id: "plv-101",
      gate_passed: false,
      auto_applied: false,
      gate_reasons: ["验证集缺少带质量标签的样本"],
    });
    evolutionApi.actOnPersonalLearningVersion.mockResolvedValue({ ok: true });

    await act(async () => {
      renderer = create(<ResearchMethodWorkbench llm={{ model: "test-model", credential_ref: "provider-ref" }} />);
    });
    await flush();

    const fullText = textOf(renderer.root);
    expect(fullText).toContain("来源：真实对话");
    expect(fullText).toContain("切分：按会话与时间切分");
    expect(fullText).toContain("查看学习约束正文");
    expect(fullText).toContain("先核验现金流再看估值。");

    await act(async () => buttonByText("立即评估个人学习候选").props.onClick());
    await flush();
    expect(textOf(renderer.root)).toContain("本次评估未通过门禁：验证集缺少带质量标签的样本");

    // Deleting a version requires two-step confirmation.
    await act(async () => buttonByText("删除版本").props.onClick());
    expect(evolutionApi.actOnPersonalLearningVersion).not.toHaveBeenCalled();
    await act(async () => buttonByText("确认删除").props.onClick());
    await flush();
    expect(evolutionApi.actOnPersonalLearningVersion).toHaveBeenCalledWith("plv-100", "delete");
    expect(textOf(renderer.root)).toContain("已删除版本 plv-100");
  });
});
