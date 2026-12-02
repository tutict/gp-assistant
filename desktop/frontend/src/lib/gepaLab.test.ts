import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  getJson: vi.fn(),
  postJson: vi.fn(),
  getTauriListen: vi.fn(),
  isTauriRuntime: vi.fn(),
}));

vi.mock("./tauri", () => tauri);

import { gepaLabAvailable, getGepaReport, startGepaRun } from "./gepaLab";

describe("GEPA frontend adapter", () => {
  beforeEach(() => {
    tauri.getJson.mockReset();
    tauri.postJson.mockReset();
    tauri.getTauriListen.mockReset();
    tauri.isTauriRuntime.mockReset();
  });

  it("is unavailable outside a Tauri desktop runtime", () => {
    tauri.isTauriRuntime.mockReturnValue(false);
    expect(gepaLabAvailable()).toBe(false);
  });

  it("is available on Tauri mobile runtimes", () => {
    tauri.isTauriRuntime.mockReturnValue(true);
    expect(gepaLabAvailable()).toBe(true);
  });

  it("starts a profile-scoped run with version-pinned research rules", async () => {
    tauri.isTauriRuntime.mockReturnValue(true);
    tauri.postJson.mockResolvedValue({ run_id: "run-1", status: "running" });
    const llm = { model: "mock-model", base_url: "http://127.0.0.1:11434/v1" };
    await startGepaRun(llm, "value_compounder_v1", 60, [
      { rule_id: "rule-a", version: 3 },
      { rule_id: "rule-b", version: 4 },
    ]);
    expect(tauri.postJson).toHaveBeenCalledWith("/api/agent/gepa/start", {
      llm,
      profile_id: "value_compounder_v1",
      max_metric_calls: 60,
      selected_rules: [
        { rule_id: "rule-a", version: 3 },
        { rule_id: "rule-b", version: 4 },
      ],
    });
  });

  it("starts a method-only run with an empty selected-rule list", async () => {
    tauri.postJson.mockResolvedValue({ run_id: "run-2", status: "running" });

    await startGepaRun({ model: "mock-model" }, "value_compounder_v1", 60, []);

    expect(tauri.postJson).toHaveBeenCalledWith("/api/agent/gepa/start", {
      llm: { model: "mock-model" },
      profile_id: "value_compounder_v1",
      max_metric_calls: 60,
      selected_rules: [],
    });
  });

  it("normalizes old reports that do not include selected-rule metadata", async () => {
    tauri.postJson.mockResolvedValue({
      run_id: "legacy-run",
      status: "completed",
      profile_id: "value_compounder_v1",
      base_prompt_version: "base-v1",
      eval_suite_version: "agent-gepa-eval-v1",
      dataset_sha256: "dataset-hash",
      engine_version: "engine-v1",
      seed: 42,
      max_metric_calls: 60,
      baseline_validation: [],
      baseline_holdout: [],
      candidate_validation: [],
      candidate_holdout: [],
      candidate_body: "candidate method",
    });

    const report = await getGepaReport("legacy-run");

    expect(report).toMatchObject({ selected_rules: [] });
  });

  it("accepts an explicit running status while the report has yet to be saved", async () => {
    tauri.postJson.mockResolvedValue({ run_id: "active-run", status: "running" });

    await expect(getGepaReport("active-run")).resolves.toEqual({ run_id: "active-run", status: "running" });
  });
});
