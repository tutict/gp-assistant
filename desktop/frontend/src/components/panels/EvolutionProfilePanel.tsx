import { useEffect, useState } from "react";
import {
  deleteEvolutionRule, editEvolutionRule, getEvolutionProfile, resetEvolutionProfile,
  setEvolutionRuleStatus, suppressEvolutionKind, unsuppressEvolutionKind, updateEvolutionSettings,
  type EvolutionProfile, type EvolutionRule,
} from "../../lib/evolution";

const STATUS_LABELS = { active: "已启用", paused: "已暂停", never_suggested: "不再建议", deleted: "已删除" };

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
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [error, setError] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [confirmReset, setConfirmReset] = useState(false);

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
    return () => { current = false; };
  }, [visible, reload, onProfileChange, busy]);

  async function change(operation: () => Promise<EvolutionProfile>, after?: () => void) {
    setBusy(true);
    setError(undefined);
    try {
      const next = await operation();
      setProfile(next);
      onProfileChange(next);
      after?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function toggle(enabled: boolean) {
    if (!profile) return;
    void change(async () => ({
      ...profile,
      settings: await updateEvolutionSettings({ enabled, coach_mode: enabled }),
    }));
  }

  function stopSuggesting(rule: EvolutionRule) {
    void change(async () => {
      await suppressEvolutionKind({
        kind: rule.kind, statement: rule.statement, source_review_id: rule.source_review_id,
      });
      return setEvolutionRuleStatus(rule.rule_id, "never_suggested");
    });
  }

  return <section className="evolution-profile-section" aria-label="研究规则">
    <div className="research-method-section-heading">
      <h4>研究画像与规则</h4>
      <div className="research-method-profile-tools">
        {profile && <small>画像版本 {profile.profile_version}</small>}
        <button type="button" className="btn" disabled={busy} onClick={() => setReload((value) => value + 1)}>刷新规则</button>
      </div>
    </div>
    <label className="research-method-check">
      <input type="checkbox" disabled={busy || !profile} checked={profile?.settings.enabled === true}
        onChange={(event) => toggle(event.currentTarget.checked)} />
      开启研究教练
    </label>
    <p className="evolution-note">规则保存在本机。每次实验可勾选本次要使用的已启用规则。</p>
    {error && <p className="evolution-error" role="alert">{error}</p>}
    {readError && <p className="evolution-error" role="alert">读取画像失败：{readError}</p>}
    {!profile && !readError && <p className="evolution-note" role="status">正在读取研究画像…</p>}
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
    </div> : <p className="evolution-note">还没有已确认的研究规则。可从运行记录复盘中确认规则，也可直接实验。</p>)}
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
        <p>清空本机规则和建议偏好？已有实验报告会保留。</p>
        <div className="agent-gepa-actions">
          <button type="button" className="danger-btn" disabled={busy}
            onClick={() => void change(resetEvolutionProfile, () => { setConfirmReset(false); setEditing(undefined); })}>确认清空</button>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirmReset(false)}>取消清空</button>
        </div>
      </div> : <div><button type="button" className="danger-btn" disabled={busy}
        onClick={() => setConfirmReset(true)}>清空画像</button></div>)}
  </section>;
}
