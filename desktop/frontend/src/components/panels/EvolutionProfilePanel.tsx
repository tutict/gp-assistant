import { useEffect, useState } from "react";
import {
  actOnPersonalLearningVersion,
  deleteEvolutionRule,
  editEvolutionRule,
  evaluatePersonalLearning,
  getEvolutionProfile,
  getPersonalLearningState,
  resetEvolutionProfile,
  setEvolutionRuleStatus,
  suppressEvolutionKind,
  unsuppressEvolutionKind,
  updateEvolutionSettings,
  type EvolutionProfile,
  type EvolutionRule,
  type PersonalLearningState,
} from "../../lib/evolution";

const STATUS_LABELS = { active: "已启用", paused: "已暂停", never_suggested: "不再建议", deleted: "已删除" };
const LEARNING_VERSION_STATUS_LABELS: Record<string, string> = {
  active: "当前生效",
  paused: "已暂停",
  rejected: "未通过门禁",
  superseded: "已被替换",
  rolled_back: "已回滚",
  deleted: "已删除",
};
const LEARNING_SOURCE_LABELS: Record<string, string> = {
  real_conversations: "真实对话",
  migrated_rules: "已迁移规则",
};
const LEARNING_SPLIT_LABELS: Record<string, string> = {
  session_time_split: "按会话与时间切分",
};

function notifyPersonalLearningChanged(detail: { enabled?: boolean; paused?: boolean; versionId?: string | null } = {}) {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    window.dispatchEvent(new CustomEvent("gp:personal-learning-changed", { detail }));
  } catch {
    window.dispatchEvent(new Event("gp:personal-learning-changed"));
  }
}

interface EvolutionProfileContentProps {
  visible: boolean;
  selection: ReadonlyMap<string, number>;
  selectionDisabled: boolean;
  onSelectRule: (id: string, checked: boolean) => void;
  onProfileChange: (profile: EvolutionProfile) => void;
}

export function EvolutionProfileContent({
  visible, selection, selectionDisabled, onSelectRule, onProfileChange,
}: EvolutionProfileContentProps) {
  const [profile, setProfile] = useState<EvolutionProfile>();
  const [learningState, setLearningState] = useState<PersonalLearningState>();
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [error, setError] = useState<string>();
  const [actionNotice, setActionNotice] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDeleteVersionId, setConfirmDeleteVersionId] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || busy) return;
    let current = true;
    void getEvolutionProfile().then((value) => {
      if (!current) return;
      setProfile(value);
      onProfileChange(value);
      setReadError(undefined);
    }).catch((cause) => {
      if (current) setReadError(cause instanceof Error ? cause.message : String(cause));
    });
    void getPersonalLearningState().then((state) => {
      if (current && state && typeof state === "object" && "samples_summary" in state) {
        setLearningState(state);
        notifyPersonalLearningChanged({
          enabled: state.active_version.enabled,
          paused: state.active_version.paused,
          versionId: state.active_version.version_id,
        });
      }
    }).catch(() => {
      /* Older test harnesses may only mock /api/evolution/profile. */
    });
    return () => { current = false; };
  }, [visible, reload, onProfileChange, busy]);

  async function change(operation: () => Promise<EvolutionProfile>, after?: () => void) {
    setBusy(true);
    setError(undefined);
    try {
      const next = await operation();
      setProfile(next);
      onProfileChange(next);
      setReload((value) => value + 1);
      after?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function togglePersonalLearning(enabled: boolean) {
    if (!profile) return;
    void change(async () => ({
      ...profile,
      settings: await updateEvolutionSettings({
        enabled,
        coach_mode: enabled,
        personal_learning_enabled: enabled,
      }),
    }), () => {
      setActionNotice(enabled ? "已开启个人学习，后续真实对话与反馈将自动参与评估。" : "已关闭个人学习，历史版本与已迁移规则仍保留在本机。");
      notifyPersonalLearningChanged({ enabled });
    });
  }

  function toggleLearningPaused(paused: boolean) {
    if (!profile) return;
    void change(async () => ({
      ...profile,
      settings: await updateEvolutionSettings({ learning_paused: paused }),
    }), () => {
      setActionNotice(paused ? "已暂停个人学习自动应用，后续普通问答暂不注入个人版本。" : "已恢复个人学习自动应用；若单个版本曾被单独暂停，请在下方版本列表点击「恢复生效」。");
      notifyPersonalLearningChanged({ paused });
    });
  }

  function toggleRemoteLearning(allowRemote: boolean) {
    if (!profile) return;
    void change(async () => ({
      ...profile,
      settings: await updateEvolutionSettings({ allow_remote_learning_llm: allowRemote }),
    }), () => {
      setActionNotice(allowRemote ? "已允许将脱敏后的个人学习方法随远程模型请求发送。" : "已切换为仅本地存储与使用，不会发送给远程模型。");
    });
  }

  async function runEvaluate() {
    setBusy(true);
    setError(undefined);
    setActionNotice(undefined);
    try {
      const res = await evaluatePersonalLearning({});
      const versionId = typeof res?.version_id === "string" ? res.version_id : "";
      const gatePassed = res?.gate_passed === true;
      const autoApplied = res?.auto_applied === true;
      const reasons = Array.isArray(res?.gate_reasons) ? res.gate_reasons.filter((item): item is string => typeof item === "string") : [];
      if (autoApplied) {
        setActionNotice(`评估通过并已自动生效：${versionId}（下一次普通 Agent 问答生效）。`);
        notifyPersonalLearningChanged({ enabled: true, paused: false, versionId });
      } else if (gatePassed) {
        setActionNotice(`候选 ${versionId} 已通过评测门禁（当前未自动应用，可在下方版本列表手动恢复生效）。`);
      } else {
        setActionNotice(`本次评估未通过门禁：${reasons.join("；") || "样本或验证门槛尚未满足"}。`);
      }
      setReload((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function versionAction(versionId: string, action: "pause" | "resume" | "rollback" | "delete") {
    setBusy(true);
    setError(undefined);
    setActionNotice(undefined);
    try {
      await actOnPersonalLearningVersion(versionId, action);
      setConfirmDeleteVersionId(null);
      const messages: Record<typeof action, string> = {
        pause: `已暂停版本 ${versionId}，下一次 Agent 问答将不再应用。`,
        resume: `已恢复版本 ${versionId} 为当前生效版本（下一次 Agent 问答生效）。`,
        rollback: `已回滚至版本 ${versionId}（下一次 Agent 问答生效）。`,
        delete: `已删除版本 ${versionId}。`,
      };
      setActionNotice(messages[action]);
      notifyPersonalLearningChanged({
        paused: action === "pause" ? true : false,
        versionId: action === "resume" || action === "rollback" ? versionId : null,
      });
      setReload((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function stopSuggesting(rule: EvolutionRule) {
    void change(async () => {
      await suppressEvolutionKind({
        kind: rule.kind, statement: rule.statement, source_review_id: rule.source_review_id,
      });
      return setEvolutionRuleStatus(rule.rule_id, "never_suggested");
    });
  }

  const personalLearningEnabled = profile?.settings.personal_learning_enabled ?? profile?.settings.enabled ?? false;
  const learningPaused = profile?.settings.learning_paused === true;
  const allowRemoteLearning = profile?.settings.allow_remote_learning_llm === true;

  return <section className="evolution-profile-section" aria-label="个人学习与研究规则">
    <div className="research-method-section-heading">
      <h4>个人学习与已迁移规则</h4>
      <div className="research-method-profile-tools">
        {profile && <small>规则版本 {profile.profile_version}</small>}
        <button type="button" className="btn" disabled={busy} onClick={() => setReload((value) => value + 1)}>刷新规则</button>
      </div>
    </div>
    <label className="research-method-check">
      <input type="checkbox" disabled={busy || !profile} checked={personalLearningEnabled}
        onChange={(event) => togglePersonalLearning(event.currentTarget.checked)} />
      开启个人学习（从真实对话自动构造候选，通过评测门禁后自动应用到当前用户普通 Agent）
    </label>
    {personalLearningEnabled && (
      <label className="research-method-check">
        <input type="checkbox" disabled={busy || !profile} checked={learningPaused}
          onChange={(event) => toggleLearningPaused(event.currentTarget.checked)} />
        暂停个人学习自动应用（保留历史版本与已迁移规则）
      </label>
    )}
    <label className="research-method-check">
      <input type="checkbox" disabled={busy || !profile} checked={allowRemoteLearning}
        onChange={(event) => toggleRemoteLearning(event.currentTarget.checked)} />
      允许将脱敏后的个人学习方法发送给远程模型（默认关闭，仅本地存储与使用）
    </label>
    <p className="evolution-note">
      数据范围：仅限当前用户本机对话、工具轨迹、证据引用、明确反馈与已迁移规则；不会影响其他用户。发送给远程模型前自动过滤密钥、凭据、私有地址与非必要原文。
    </p>
    {actionNotice && <p className="evolution-note" role="status">{actionNotice}</p>}
    {learningState && (
      <div className="evolution-rule">
        <p>
          当前生效个人学习版本：<strong>{learningState.active_version.version_id || "尚未生效（等待满足会话切分与带标签验证门槛）"}</strong>
        </p>
        <small>
          真实对话样本 {learningState.samples_summary.total} 条（带标签 {learningState.samples_summary.labeled_count}：纠偏 {learningState.samples_summary.correction_count} · 反馈 {learningState.samples_summary.feedback_count} · 工具核验 {learningState.samples_summary.verified_tool_count}；无标签 {learningState.samples_summary.unlabeled_count} 条不单独作为质量证明）
        </small>
        <div className="evolution-rule-actions">
          <button type="button" disabled={busy} onClick={() => void runEvaluate()}>{busy ? "评估中…" : "立即评估个人学习候选"}</button>
        </div>
      </div>
    )}
    {learningState && learningState.versions.length > 0 && (
      <div className="evolution-rule-list" aria-label="个人学习版本历史">
        {learningState.versions.map((ver) => (
          <article className="evolution-rule" key={ver.version_id}>
            <p><strong>{ver.version_id}</strong> · {LEARNING_VERSION_STATUS_LABELS[ver.status] || ver.status} · 来源：{LEARNING_SOURCE_LABELS[ver.source_kind] || ver.source_kind}</p>
            <small>
              切分：{LEARNING_SPLIT_LABELS[ver.split_strategy] || ver.split_strategy}（训练 {ver.train_sample_ids.length} / 验证 {ver.val_sample_ids.length}）· 门禁：{ver.gate_passed ? "通过" : "未通过"}
              {ver.gate_reasons.length > 0 ? ` · 原因：${ver.gate_reasons.join("；")}` : ""}
            </small>
            {ver.method_body && (
              <details>
                <summary>查看学习约束正文</summary>
                <p className="research-method-candidate">{ver.method_body}</p>
              </details>
            )}
            <div className="evolution-rule-actions">
              {ver.status === "active" && <button type="button" disabled={busy} onClick={() => void versionAction(ver.version_id, "pause")}>暂停此版本</button>}
              {ver.status === "paused" && ver.gate_passed && <button type="button" disabled={busy} onClick={() => void versionAction(ver.version_id, "resume")}>恢复生效</button>}
              {ver.status !== "active" && ver.gate_passed && <button type="button" disabled={busy} onClick={() => void versionAction(ver.version_id, "rollback")}>回滚到此版本</button>}
              {confirmDeleteVersionId === ver.version_id ? <>
                <button type="button" className="danger-btn" disabled={busy} onClick={() => void versionAction(ver.version_id, "delete")}>确认删除</button>
                <button type="button" disabled={busy} onClick={() => setConfirmDeleteVersionId(null)}>取消</button>
              </> : <button type="button" disabled={busy} onClick={() => setConfirmDeleteVersionId(ver.version_id)}>删除版本</button>}
            </div>
          </article>
        ))}
      </div>
    )}
    <p className="evolution-note">旧研究规则已自动迁移保留在本机。每次 GEPA 实验仍可按需勾选要参与反思的已启用规则。</p>
    {error && <p className="evolution-error" role="alert">{error}</p>}
    {readError && <p className="evolution-error" role="alert">读取个人学习规则失败：{readError}</p>}
    {!profile && !readError && <p className="evolution-note" role="status">正在读取个人学习规则…</p>}
    {profile && (profile.rules.length ? <div className="evolution-rule-list">
      {profile.rules.map((rule, index) => {
        const isEditing = editing?.id === rule.rule_id;
        return <article className="evolution-rule" key={rule.rule_id}>
          {isEditing ? <textarea aria-label={"编辑规则 " + (index + 1)} value={editing.text}
            onChange={(event) => setEditing({ id: rule.rule_id, text: event.target.value })} />
            : rule.status === "active" ? <label className="research-method-check">
              <input type="checkbox" aria-label={"本次实验选用规则：" + rule.statement}
                checked={selection.get(rule.rule_id) === rule.version}
                disabled={selectionDisabled || busy}
                onChange={(event) => onSelectRule(rule.rule_id, event.currentTarget.checked)} />
              {rule.statement}
            </label> : <p>{rule.statement}</p>}
          <small>{STATUS_LABELS[rule.status]} · {rule.evidence_refs.length} 条证据</small>
          <div className="evolution-rule-actions">
            {isEditing ? <>
              <button type="button" disabled={busy || !editing.text.trim()} onClick={() => void change(
                () => editEvolutionRule({
                  rule_id: rule.rule_id, statement: editing.text, evidence_refs: rule.evidence_refs,
                }), () => setEditing(undefined),
              )}>保存编辑</button>
              <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>取消编辑</button>
            </> : <>
              <button type="button" disabled={busy} onClick={() => setEditing({ id: rule.rule_id, text: rule.statement })}>编辑</button>
              {rule.status === "active" && <button type="button" disabled={busy}
                onClick={() => void change(() => setEvolutionRuleStatus(rule.rule_id, "paused"))}>暂停</button>}
              {rule.status === "paused" && <button type="button" disabled={busy}
                onClick={() => void change(() => setEvolutionRuleStatus(rule.rule_id, "active"))}>恢复</button>}
              {rule.status !== "never_suggested" && <button type="button" disabled={busy}
                onClick={() => stopSuggesting(rule)}>以后不再建议此类</button>}
              <button type="button" disabled={busy} onClick={() => void change(() => deleteEvolutionRule(rule.rule_id))}>删除</button>
            </>}
          </div>
        </article>;
      })}
    </div> : <p className="evolution-note">还没有已确认的研究规则。可从运行记录复盘或对话纠偏中沉淀规则，也可直接实验。</p>)}
    {!!profile?.suppressed_kinds.length && <section className="evolution-suppressed">
      <h5>已禁用的建议类型</h5>
      {profile.suppressed_kinds.map((kind) => <div key={kind}>
        <span>{kind}</span>
        <button type="button" className="btn" disabled={busy}
          onClick={() => void change(() => unsuppressEvolutionKind(kind))}>恢复建议</button>
      </div>)}
    </section>}
    {profile && (profile.rules.length > 0 || profile.suppressed_kinds.length > 0) &&
      (confirmReset ? <div className="research-method-apply">
        <p>清空本机已迁移规则和建议偏好？已有实验报告与学习历史会保留。</p>
        <div className="agent-gepa-actions">
          <button type="button" className="danger-btn" disabled={busy}
            onClick={() => void change(resetEvolutionProfile, () => { setConfirmReset(false); setEditing(undefined); })}>确认清空</button>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirmReset(false)}>取消清空</button>
        </div>
      </div> : <div><button type="button" className="danger-btn" disabled={busy}
        onClick={() => setConfirmReset(true)}>清空已迁移规则</button></div>)}
  </section>;
}
