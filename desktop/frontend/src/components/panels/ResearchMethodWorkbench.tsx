import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { LlmClientConfig } from "../../types";
import type { EvolutionProfile } from "../../lib/evolution";
import {
  applyGepaRun, cancelGepaRun, gepaLabAvailable, getGepaReport, getGepaStatus,
  listenGepaEvents, startGepaRun, type GepaRunReport,
} from "../../lib/gepaLab";
import { EvolutionProfileContent } from "./EvolutionProfilePanel";

const METHODS = [
  { id: "value_compounder_v1", label: "价值复利研究" },
  { id: "hot_money_early_v1", label: "游资早期研究" },
];
const BUDGETS = [30, 60, 120];
const methodLabel = (id: string) => METHODS.find((method) => method.id === id)?.label ?? id;
const formatScore = (score?: number | null) => typeof score === "number" ? Math.round(score * 100) + "%" : "—";
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

type Availability = "loading" | "enabled" | "disabled" | "unsupported" | "error";
type RunState =
  | { status: "idle" | "starting" | "failed" }
  | { status: "running"; id: string }
  | { status: "finished"; report: GepaRunReport };

export function ResearchMethodWorkbench({ llm, visible = true }: { llm?: LlmClientConfig; visible?: boolean }) {
  const headingId = useId();
  const [availability, setAvailability] = useState<Availability>("loading");
  const [statusRequest, setStatusRequest] = useState(0);
  const [method, setMethod] = useState(METHODS[0].id);
  const [budget, setBudget] = useState(60);
  const [profile, setProfile] = useState<EvolutionProfile>();
  const [selection, setSelection] = useState<ReadonlyMap<string, number>>(new Map());
  const [consent, setConsent] = useState<{ llm: LlmClientConfig; key: string }>();
  const [run, setRun] = useState<RunState>({ status: "idle" });
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string>();
  const [cancelling, setCancelling] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);
  const startingRef = useRef(false);
  const applyingRef = useRef(false);
  const experimentRef = useRef<HTMLElement>(null);
  const experimentActionsRef = useRef<HTMLDivElement>(null);
  const reportRef = useRef<HTMLElement>(null);

  const activeSelection = (profile?.rules ?? []).filter((rule) =>
    rule.status === "active" && selection.get(rule.rule_id) === rule.version);
  const selectionKey = JSON.stringify(activeSelection.map((rule) => [rule.rule_id, rule.version]));
  const consentGranted = consent?.llm === llm && consent?.key === selectionKey;
  const hasModel = Boolean(llm?.model && (llm.credential_ref || llm.api_key || llm.base_url));
  const running = run.status === "starting" || run.status === "running";
  const runId = run.status === "running" ? run.id : undefined;
  const report = run.status === "finished" ? run.report : undefined;
  const canStart = availability === "enabled" && hasModel && !running && !report
    && (!activeSelection.length || consentGranted);

  useEffect(() => {
    if (!gepaLabAvailable()) {
      setAvailability("unsupported");
      return;
    }
    let request = 0;
    const refresh = () => {
      const current = ++request;
      void getGepaStatus().then((status) => {
        if (current === request) {
          setAvailability(status.enabled ? "enabled" : status.compiled === false ? "unsupported" : "disabled");
        }
      }).catch(() => {
        if (current === request) setAvailability("error");
      });
    };
    refresh();
    globalThis.window?.addEventListener?.("gp:reliability-settings", refresh);
    return () => {
      request++;
      globalThis.window?.removeEventListener?.("gp:reliability-settings", refresh);
    };
  }, [statusRequest]);

  useEffect(() => {
    if (!runId) return;
    let stopped = false;
    let pollFailures = 0;
    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      unlisten?.();
      unlisten = undefined;
    };
    const finish = (next: GepaRunReport) => {
      stop();
      if (experimentActionsRef.current?.contains(document.activeElement)) experimentRef.current?.focus();
      setRun({ status: "finished", report: next });
      setCancelling(false);
      setProgress("");
      setError(next.status === "cancelled" ? undefined : next.error ?? undefined);
    };
    const fail = (message: string) => {
      stop();
      if (experimentActionsRef.current?.contains(document.activeElement)) experimentRef.current?.focus();
      setRun({ status: "failed" });
      setCancelling(false);
      setProgress("");
      setError(message);
    };
    const poll = async () => {
      try {
        const next = await getGepaReport(runId);
        pollFailures = 0;
        if (!stopped && next.status !== "running") finish(next);
      } catch (cause) {
        if (!stopped && ++pollFailures >= 3) {
          fail("无法读取 GEPA 实验状态或报告：" + errorText(cause));
        }
      }
      if (!stopped) timer = setTimeout(() => void poll(), 1_500);
    };
    void listenGepaEvents((event) => {
      if (stopped || event.run_id !== runId) return;
      if (event.type === "complete" && event.report) {
        finish(event.report);
      } else if (event.type === "failed") {
        fail(event.message || "无法保存 GEPA 实验报告。");
      } else if (event.message) {
        setProgress(event.message);
      }
    }).then((cleanup) => {
      if (stopped) cleanup?.();
      else unlisten = cleanup;
    }).catch(() => {
      // Polling also recovers terminal reports if event subscription fails.
    });
    timer = setTimeout(() => void poll(), 1_500);
    return stop;
  }, [runId]);

  function selectRule(id: string, checked: boolean) {
    const rule = profile?.rules.find((item) => item.rule_id === id && item.status === "active");
    if (!rule) return;
    setSelection((previous) => {
      const next = new Map(previous);
      if (checked) next.set(id, rule.version);
      else next.delete(id);
      return next;
    });
    setConsent(undefined);
  }

  const updateProfile = useCallback((next: EvolutionProfile) => {
    setProfile(next);
    setSelection((previous) => {
      const activeVersions = new Map(next.rules.filter((rule) => rule.status === "active")
        .map((rule) => [rule.rule_id, rule.version]));
      return new Map([...previous].filter(([id, version]) => activeVersions.get(id) === version));
    });
  }, []);

  async function start() {
    if (!canStart || !llm || startingRef.current) return;
    startingRef.current = true;
    experimentRef.current?.focus();
    setRun({ status: "starting" });
    setError(undefined);
    setProgress("正在启动 GEPA…");
    try {
      const next = await startGepaRun(llm, method, budget, activeSelection.map((rule) => ({
        rule_id: rule.rule_id,
        version: rule.version,
      })));
      setRun({ status: "running", id: next.run_id });
    } catch (cause) {
      setRun({ status: "failed" });
      setProgress("");
      setError(errorText(cause));
    } finally {
      startingRef.current = false;
      setSelection(new Map());
      setConsent(undefined);
    }
  }

  async function cancel() {
    if (!runId || cancelling) return;
    experimentRef.current?.focus();
    setCancelling(true);
    setError(undefined);
    try {
      const next = await cancelGepaRun(runId);
      if (!next.cancelled) setCancelling(false);
    } catch (cause) {
      setCancelling(false);
      setError(errorText(cause));
    }
  }

  async function apply() {
    if (!report || report.apply_gate?.passed !== true || !report.candidate_body
        || report.status !== "completed" || availability !== "enabled"
        || !confirming || applied || applyingRef.current) return;
    applyingRef.current = true;
    reportRef.current?.focus();
    setApplying(true);
    setError(undefined);
    try {
      await applyGepaRun(report.run_id, report.base_prompt_version);
      setApplied(true);
      setConfirming(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  }

  function newExperiment() {
    experimentRef.current?.focus();
    setRun({ status: "idle" });
    setSelection(new Map());
    setConsent(undefined);
    setConfirming(false);
    setApplied(false);
    setError(undefined);
  }

  return <section className="research-method-workbench" aria-labelledby={headingId}>
    <h3 id={headingId}>研究方法工作台</h3>
    <section className="agent-gepa-controls" aria-label="GEPA 实验设置">
      <label>基础研究方法
        <select value={method} disabled={running || Boolean(report)} onChange={(event) => setMethod(event.target.value)}>
          {METHODS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <label>评测调用预算
        <select value={budget} disabled={running || Boolean(report)} onChange={(event) => setBudget(Number(event.target.value))}>
          {BUDGETS.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
    </section>

    <EvolutionProfileContent
      visible={visible}
      onProfileChange={updateProfile}
      selection={selection}
      selectionDisabled={availability !== "enabled" || running || Boolean(report)}
      onSelectRule={selectRule}
    />

    <section ref={experimentRef} tabIndex={-1} className="research-method-experiment" aria-label="GEPA 实验">
      <p className="agent-gepa-hint">GEPA 引擎状态与上方「开启个人学习」相互独立：个人学习控制真实对话自动学习；GEPA 实验使用内置固定合成测试集做回归对比，不能单独作为真实对话效果证明。</p>
      <p className="agent-gepa-hint">进行反思时，勾选的规则正文会发送给当前 Agent 模型。使用远程模型时，正文会离开设备。实验报告保存在本机，候选可能包含规则内容，清空规则后报告仍会保留。</p>
      {activeSelection.length > 0 && <label className="research-method-check">
        <input type="checkbox" checked={consentGranted} disabled={running}
          onChange={(event) => setConsent(event.currentTarget.checked && llm ? { llm, key: selectionKey } : undefined)} />
        确认发送本次选中的 {activeSelection.length} 条规则
      </label>}
      <div ref={experimentActionsRef} className="agent-gepa-actions">
        {running ? <button type="button" className="btn" disabled={!runId || cancelling} onClick={() => void cancel()}>
          {cancelling ? "正在取消…" : "取消实验"}
        </button> : report ? <button type="button" className="btn" disabled={applying} onClick={newExperiment}>新建实验</button>
          : <button type="button" className="action-btn" disabled={!canStart} onClick={() => void start()}>开始 GEPA 实验</button>}
        {running && !cancelling && progress && <span className="agent-gepa-status" role="status">{progress}</span>}
      </div>
      {availability === "loading" && <p className="agent-gepa-hint" role="status">正在检查 GEPA 引擎状态…</p>}
      {availability === "unsupported" && <p className="agent-gepa-hint">GEPA 引擎状态：当前构建未编译 GEPA 引擎。上方的个人学习与规则管理仍可正常使用。</p>}
      {availability === "disabled" && <p className="agent-gepa-hint">GEPA 引擎状态：未启用。请检查「设置 → 本地诊断」中的 GEPA 引擎开关和安全启动状态（与个人学习开关独立）。</p>}
      {availability === "error" && <div className="agent-gepa-actions">
        <p className="agent-gepa-error" role="alert">读取 GEPA 状态失败。</p>
        <button type="button" className="btn" onClick={() => {
          setAvailability("loading");
          setStatusRequest((value) => value + 1);
        }}>重试</button>
      </div>}
      {availability === "enabled" && !hasModel && <p className="agent-gepa-hint">请先配置当前 Agent 模型连接。</p>}
      {!report && error && <p className="agent-gepa-error" role="alert">{error}</p>}
    </section>

    <section ref={reportRef} tabIndex={-1} className="agent-gepa-report" aria-label="评测与候选">
      <h4>评测与候选</h4>
      {report ? <>
        <p className="agent-gepa-meta">{methodLabel(report.profile_id)} · 基线版本 {report.base_prompt_version} · 预算 {report.max_metric_calls}</p>
        {report.status === "cancelled" ? <p role="status">实验已取消。</p> : <>
          <table className="research-method-scores">
            <thead><tr><th scope="col">固定评测</th><th scope="col">当前方法</th><th scope="col">候选方法</th></tr></thead>
            <tbody>
              <tr><th scope="row">验证集</th><td>{formatScore(report.baseline_validation_score)}</td><td>{formatScore(report.candidate_validation_score)}</td></tr>
              <tr><th scope="row">留出集</th><td>{formatScore(report.baseline_holdout_score)}</td><td>{formatScore(report.candidate_holdout_score)}</td></tr>
            </tbody>
          </table>
          <p className="agent-gepa-meta">{report.apply_gate?.passed === true ? "已通过应用评测。" : "未通过应用评测。"}
            {report.apply_gate?.validation_non_regression === false && " 验证集分数下降。"}
            {report.apply_gate?.holdout_non_regression === false && " 留出集分数下降。"}
            {!!report.apply_gate?.hard_failures && (" 存在 " + report.apply_gate.hard_failures + " 个硬门失败样例。")}
          </p>
        </>}
        {!!report.selected_rules?.length && <details>
          <summary>本次选中的规则（{report.selected_rules.length} 条）</summary>
          <ul>{report.selected_rules.map((reference) => {
            const current = profile?.rules.find((rule) => rule.rule_id === reference.rule_id);
            return <li key={reference.rule_id}>
              {current?.version === reference.version ? current.statement + " · " : ""}
              {reference.rule_id} · v{reference.version}
              {profile && (!current || current.version !== reference.version) && " · 本机规则已变更"}
            </li>;
          })}</ul>
        </details>}
        {report.candidate_body && <details open>
          <summary>候选方法正文</summary>
          <p className="research-method-candidate">{report.candidate_body}</p>
        </details>}
        {report.status === "completed" && <details>
          <summary>评测样例与轨迹</summary>
          <p className="agent-gepa-meta">评测集 {report.eval_suite_version} · 数据摘要 {report.dataset_sha256.slice(0, 12)} · {report.engine_version}</p>
          <p className="agent-gepa-meta">候选验证集有 {(report.candidate_validation ?? []).reduce((total, item) => total + (item.trajectory?.length ?? 0), 0)} 步只读工具轨迹。</p>
          {[["验证集", report.candidate_validation], ["留出集", report.candidate_holdout]].map(([label, items]) =>
            typeof label === "string" && Array.isArray(items) && <div className="agent-gepa-samples" key={label}>
              <strong>{label}</strong>
              {items.map((item) => <div key={item.id}><span>{item.id}</span><b>{formatScore(item.score)}</b>
                {(item.hard_failure || item.feedback?.[0]) && <small>{item.hard_failure || item.feedback?.[0]}</small>}
              </div>)}
            </div>)}
        </details>}
        {applied ? <p role="status">候选已应用到本机方法卡。</p>
          : report.status === "completed" && report.apply_gate?.passed === true && report.candidate_body &&
            (confirming ? <div className="research-method-apply">
              <p>候选将保存为本机方法卡。后续 Agent 请求可能将该方法卡发送给当前配置的模型。</p>
              <div className="agent-gepa-actions">
                <button type="button" className="action-btn" disabled={applying || availability !== "enabled"} onClick={() => void apply()}>确认应用</button>
                <button type="button" className="btn" disabled={applying} onClick={() => {
                  reportRef.current?.focus();
                  setConfirming(false);
                  setError(undefined);
                }}>返回检查</button>
              </div>
            </div> : <button type="button" className="action-btn" disabled={availability !== "enabled"} onClick={() => {
              reportRef.current?.focus();
              setConfirming(true);
            }}>应用候选到本机方法卡</button>)}
        {error && <p className="agent-gepa-error" role="alert">{error}</p>}
      </> : <p className="agent-gepa-hint">{running ? "实验完成后将在这里显示评测结果。" : "开始实验后，可在这里比较当前方法与候选。"}</p>}
    </section>
  </section>;
}
