use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tauri::AppHandle;

use super::{
    agent_ledger, is_loopback_host, with_store, ActivePersonalLearning, EvolutionStore,
    DEFAULT_USER_SCOPE_ID, MAX_PERSONAL_LEARNING_SAMPLES, MAX_PERSONAL_LEARNING_VERSIONS,
    MAX_PERSONAL_METHOD_CHARS, MAX_PROFILE_RULES,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PersonalLearningSample {
    sample_id: String,
    user_scope_id: String,
    run_id: String,
    conversation_id: String,
    mode: String,
    profile_id: String,
    question_redacted: String,
    tool_trajectory: Value,
    evidence_refs: Vec<String>,
    quality_signal_kind: String,
    correction_text: Option<String>,
    feedback_label: Option<String>,
    created_at: i64,
}

fn normalize_user_scope_id(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .map(str::to_string)
        .unwrap_or_else(|| DEFAULT_USER_SCOPE_ID.to_string())
}

fn is_labeled_quality_signal(kind: &str) -> bool {
    matches!(
        kind,
        "user_correction" | "explicit_positive" | "explicit_negative" | "verified_tool_evidence"
    )
}

pub(super) fn now_ms() -> i64 {
    agent_ledger::current_epoch_millis()
}

pub(crate) fn is_loopback_url(raw: &str) -> bool {
    reqwest::Url::parse(raw)
        .ok()
        .is_some_and(|url| is_loopback_host(url.host_str()))
}

fn token_targets_private_endpoint(token: &str) -> bool {
    let trimmed = token.trim_matches(|ch: char| {
        matches!(
            ch,
            '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | '。' | '，' | '：'
        )
    });
    if let Ok(url) = reqwest::Url::parse(trimmed) {
        if is_private_or_local_hostname(url.host_str()) {
            return true;
        }
    }
    let after_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, host)| host)
        .unwrap_or(authority);
    let host_without_port = if host_port.starts_with('[') {
        host_port
            .split_once(']')
            .map(|(inside, _)| &inside[1..])
            .unwrap_or(host_port)
    } else if host_port.matches(':').count() == 1 {
        host_port
            .split_once(':')
            .map(|(host, _)| host)
            .unwrap_or(host_port)
    } else {
        host_port
    };
    is_private_or_local_hostname(Some(host_without_port))
}

fn is_private_or_local_hostname(host: Option<&str>) -> bool {
    let Some(host) = host else {
        return false;
    };
    let lower = host
        .trim()
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host.trim())
        .trim_end_matches('.')
        .to_ascii_lowercase();
    lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".lan")
        || crate::agent_harness::is_loopback_or_private_network_host(Some(lower.as_str()))
}

fn contains_secret_pattern(token: &str) -> bool {
    let trimmed = token.trim_matches(|ch: char| {
        matches!(
            ch,
            '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | '。' | '，'
        )
    });
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["sk-", "pk-", "ghp_", "xoxb-", "akia"] {
        if let Some(pos) = lower.find(prefix) {
            let suffix_len = trimmed[pos..]
                .chars()
                .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
                .count();
            if suffix_len >= 10 {
                return true;
            }
        }
    }
    false
}

fn redact_secret_kv_token(token: &str) -> Option<String> {
    let lower = token.to_ascii_lowercase();
    for key_hint in [
        "api_key=",
        "apikey=",
        "token=",
        "secret=",
        "password=",
        "api_key:",
        "apikey:",
        "token:",
        "secret:",
        "password:",
        "\"api_key\":",
        "\"token\":",
        "\"secret\":",
        "\"password\":",
    ] {
        if let Some(pos) = lower.find(key_hint) {
            let split_at = pos + key_hint.len();
            if token.is_char_boundary(split_at) {
                return Some(format!("{}[REDACTED]", &token[..split_at]));
            }
            return Some("[REDACTED]".to_string());
        }
    }
    None
}

fn redact_learning_text(raw: &str, max_chars: usize) -> String {
    let mut text = crate::agent_harness::redact_persisted_question(raw, None);
    // Strip common API key / bearer token / secret assignment patterns even when no current llm_value is supplied.
    let mut cleaned_tokens = Vec::new();
    let mut redact_next = false;
    for token in text.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if redact_next {
            cleaned_tokens.push("[REDACTED]".to_string());
            redact_next = false;
            continue;
        }
        if lower == "bearer" {
            cleaned_tokens.push("Bearer".to_string());
            redact_next = true;
            continue;
        }
        if let Some(redacted_kv) = redact_secret_kv_token(token) {
            cleaned_tokens.push(redacted_kv);
        } else if contains_secret_pattern(token) {
            cleaned_tokens.push("[REDACTED]".to_string());
        } else if token_targets_private_endpoint(token) {
            cleaned_tokens.push("[PRIVATE_ENDPOINT]".to_string());
        } else {
            cleaned_tokens.push(token.to_string());
        }
    }
    text = cleaned_tokens.join(" ");
    text.trim().chars().take(max_chars).collect()
}

fn build_session_time_split(
    samples: &[PersonalLearningSample],
) -> (Vec<PersonalLearningSample>, Vec<PersonalLearningSample>) {
    let mut sessions: HashMap<String, (i64, Vec<PersonalLearningSample>)> = HashMap::new();
    for sample in samples {
        let key = if sample.conversation_id.trim().is_empty() {
            format!("run:{}", sample.run_id)
        } else {
            sample.conversation_id.clone()
        };
        let entry = sessions
            .entry(key)
            .or_insert_with(|| (sample.created_at, Vec::new()));
        if sample.created_at < entry.0 {
            entry.0 = sample.created_at;
        }
        entry.1.push(sample.clone());
    }
    let mut ordered: Vec<(String, i64, Vec<PersonalLearningSample>)> = sessions
        .into_iter()
        .map(|(key, (earliest, items))| (key, earliest, items))
        .collect();
    ordered.sort_by(|left, right| left.1.cmp(&right.1).then_with(|| left.0.cmp(&right.0)));
    if ordered.len() < 2 {
        let train = ordered
            .into_iter()
            .flat_map(|(_, _, items)| items)
            .collect();
        return (train, Vec::new());
    }
    let train_sessions = ((ordered.len() * 7) / 10).max(1).min(ordered.len() - 1);
    let mut train = Vec::new();
    let mut val = Vec::new();
    for (index, (_, _, items)) in ordered.into_iter().enumerate() {
        if index < train_sessions {
            train.extend(items);
        } else {
            val.extend(items);
        }
    }
    (train, val)
}

impl EvolutionStore {
    fn list_learning_samples(
        &self,
        user_scope_id: &str,
    ) -> Result<Vec<PersonalLearningSample>, String> {
        let mut stmt = self
            .connection
            .prepare(
                "SELECT sample_id,user_scope_id,run_id,conversation_id,mode,profile_id,
                        question_redacted,tool_trajectory_json,evidence_refs_json,
                        quality_signal_kind,correction_text,feedback_label,created_at
                 FROM personal_learning_samples
                 WHERE user_scope_id=?1
                 ORDER BY created_at ASC, sample_id ASC
                 LIMIT ?2",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(
                params![user_scope_id, MAX_PERSONAL_LEARNING_SAMPLES as i64],
                |row| {
                    let traj_raw: String = row.get(7)?;
                    let refs_raw: String = row.get(8)?;
                    Ok(PersonalLearningSample {
                        sample_id: row.get(0)?,
                        user_scope_id: row.get(1)?,
                        run_id: row.get(2)?,
                        conversation_id: row.get(3)?,
                        mode: row.get(4)?,
                        profile_id: row.get(5)?,
                        question_redacted: row.get(6)?,
                        tool_trajectory: serde_json::from_str(&traj_raw)
                            .unwrap_or_else(|_| json!([])),
                        evidence_refs: serde_json::from_str(&refs_raw).unwrap_or_default(),
                        quality_signal_kind: row.get(9)?,
                        correction_text: row.get(10)?,
                        feedback_label: row.get(11)?,
                        created_at: row.get(12)?,
                    })
                },
            )
            .map_err(|error| error.to_string())?;
        rows.map(|row| row.map_err(|error| error.to_string()))
            .collect()
    }

    fn record_conversation_sample(
        &self,
        user_scope_id: &str,
        run_id: &str,
        conversation_id: &str,
        mode: &str,
        profile_id: &str,
        question: &str,
        response: &Value,
        events: &[Value],
        created_at: i64,
    ) -> Result<Option<Value>, String> {
        let settings = self.settings()?;
        if !settings.personal_learning_enabled {
            return Ok(None);
        }
        let tool_calls = response
            .get("tool_calls")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let evidence_items = response
            .get("evidence_summary")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let evidence_refs: Vec<String> = evidence_items
            .iter()
            .enumerate()
            .filter_map(|(idx, item)| {
                item.get("citation_id")
                    .and_then(Value::as_str)
                    .or_else(|| item.get("id").and_then(Value::as_str))
                    .map(str::to_string)
                    .or_else(|| Some(format!("E{}", idx + 1)))
            })
            .take(16)
            .collect();
        let has_verified_tool = !tool_calls.is_empty()
            && tool_calls
                .iter()
                .all(|call| call.get("status").and_then(Value::as_str) == Some("ok"))
            && !evidence_refs.is_empty()
            && response.get("community_only").and_then(Value::as_bool) != Some(true);
        let quality_signal_kind = if has_verified_tool {
            "verified_tool_evidence"
        } else {
            "unlabeled_context"
        };
        let trajectory: Vec<Value> = if !tool_calls.is_empty() {
            tool_calls
                .iter()
                .map(|call| {
                    json!({
                        "tool": call.get("tool").and_then(Value::as_str).unwrap_or("unknown"),
                        "status": call.get("status").and_then(Value::as_str).unwrap_or("unknown"),
                    })
                })
                .collect()
        } else {
            events
                .iter()
                .filter(|event| event.get("type").and_then(Value::as_str) == Some("tool_result"))
                .map(|event| {
                    json!({
                        "tool": event.get("tool").and_then(Value::as_str).unwrap_or("unknown"),
                        "status": event.get("status").and_then(Value::as_str).unwrap_or("unknown"),
                    })
                })
                .collect()
        };
        let sample_id = format!("pls-{run_id}");
        let conv_id = if conversation_id.trim().is_empty() {
            format!("conv-{run_id}")
        } else {
            conversation_id.trim().to_string()
        };
        let question_redacted = redact_learning_text(question, 500);
        self.connection
            .execute(
                "INSERT OR REPLACE INTO personal_learning_samples(
                    sample_id,user_scope_id,run_id,conversation_id,mode,profile_id,
                    question_redacted,tool_trajectory_json,evidence_refs_json,
                    quality_signal_kind,correction_text,feedback_label,created_at
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,NULL,NULL,?11)",
                params![
                    sample_id,
                    user_scope_id,
                    run_id,
                    conv_id,
                    mode,
                    profile_id,
                    question_redacted,
                    json!(trajectory).to_string(),
                    json!(evidence_refs).to_string(),
                    quality_signal_kind,
                    created_at
                ],
            )
            .map_err(|error| error.to_string())?;
        let auto_result = if has_verified_tool && !settings.learning_paused {
            self.evaluate_and_maybe_apply_personal_learning(
                user_scope_id,
                profile_id,
                false,
                created_at,
            )
            .ok()
        } else {
            None
        };
        Ok(Some(json!({
            "sample_id": sample_id,
            "quality_signal_kind": quality_signal_kind,
            "auto_evaluation": auto_result
        })))
    }

    fn record_user_feedback(&self, payload: &Value) -> Result<Value, String> {
        let settings = self.settings()?;
        let user_scope_id = normalize_user_scope_id(
            payload
                .get("user_scope_id")
                .and_then(Value::as_str)
                .or(Some(settings.user_scope_id.as_str())),
        );
        let run_id = payload
            .get("run_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("run_id is required")?;
        let feedback = payload
            .get("feedback")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("positive");
        if !matches!(feedback, "positive" | "negative" | "correction") {
            return Err("feedback must be positive, negative, or correction".to_string());
        }
        let correction_text = payload
            .get("correction_text")
            .and_then(Value::as_str)
            .map(|value| redact_learning_text(value, 600))
            .filter(|value| !value.is_empty());
        if feedback == "correction" && correction_text.is_none() {
            return Err("correction_text is required for correction feedback".to_string());
        }
        let quality_signal_kind = if correction_text.is_some() {
            "user_correction"
        } else if feedback == "positive" {
            "explicit_positive"
        } else {
            "explicit_negative"
        };
        let conversation_id = payload
            .get("conversation_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("conv-{run_id}"));
        let mode = payload
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("quick");
        let profile_id = payload
            .get("profile_id")
            .and_then(Value::as_str)
            .unwrap_or("value_compounder_v1");
        let question_redacted = redact_learning_text(
            payload
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or(""),
            500,
        );
        let evidence_refs: Vec<String> = payload
            .get("evidence_refs")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .take(16)
                    .collect()
            })
            .unwrap_or_default();
        let created_at = payload
            .get("created_at")
            .and_then(Value::as_i64)
            .unwrap_or_else(now_ms);
        let sample_id = format!("plf-{run_id}-{created_at}");
        self.connection
            .execute(
                "INSERT OR REPLACE INTO personal_learning_samples(
                    sample_id,user_scope_id,run_id,conversation_id,mode,profile_id,
                    question_redacted,tool_trajectory_json,evidence_refs_json,
                    quality_signal_kind,correction_text,feedback_label,created_at
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,'[]',?8,?9,?10,?11,?12)",
                params![
                    sample_id,
                    user_scope_id,
                    run_id,
                    conversation_id,
                    mode,
                    profile_id,
                    question_redacted,
                    json!(evidence_refs).to_string(),
                    quality_signal_kind,
                    correction_text,
                    feedback,
                    created_at
                ],
            )
            .map_err(|error| error.to_string())?;
        let auto_eval = if settings.personal_learning_enabled && !settings.learning_paused {
            Some(self.evaluate_and_maybe_apply_personal_learning(
                &user_scope_id,
                profile_id,
                false,
                created_at,
            )?)
        } else {
            None
        };
        Ok(json!({
            "sample_id": sample_id,
            "user_scope_id": user_scope_id,
            "quality_signal_kind": quality_signal_kind,
            "auto_evaluation": auto_eval
        }))
    }

    fn evaluate_and_maybe_apply_personal_learning(
        &self,
        user_scope_id: &str,
        profile_id: &str,
        remote_llm_used: bool,
        now: i64,
    ) -> Result<Value, String> {
        let settings = self.settings()?;
        if remote_llm_used && !settings.allow_remote_learning_llm {
            return Err("远程模型学习开关未开启，禁止将个人对话或规则发送给远程模型。".to_string());
        }
        let samples = self.list_learning_samples(user_scope_id)?;
        let (train, val) = build_session_time_split(&samples);
        let train_convs: HashSet<&str> = train.iter().map(|s| s.conversation_id.as_str()).collect();
        let val_convs: HashSet<&str> = val.iter().map(|s| s.conversation_id.as_str()).collect();
        let leakage_free = train_convs.is_disjoint(&val_convs);

        let mut stmt = self
            .connection
            .prepare(
                "SELECT rule_id,statement FROM evolution_rules
                 WHERE status='active' AND user_scope_id=?1
                 ORDER BY confirmed_at DESC LIMIT ?2",
            )
            .map_err(|error| error.to_string())?;
        let migrated_rules: Vec<(String, String)> = stmt
            .query_map(params![user_scope_id, MAX_PROFILE_RULES as i64], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        let rule_ids: Vec<String> = migrated_rules.iter().map(|(id, _)| id.clone()).collect();

        let train_corrections: Vec<String> = train
            .iter()
            .filter_map(|sample| sample.correction_text.clone())
            .collect();
        let val_labeled: Vec<&PersonalLearningSample> = val
            .iter()
            .filter(|sample| is_labeled_quality_signal(&sample.quality_signal_kind))
            .collect();
        let train_labeled_count = train
            .iter()
            .filter(|sample| is_labeled_quality_signal(&sample.quality_signal_kind))
            .count();
        let has_explicit_user_signal = samples.iter().any(|s| {
            matches!(
                s.quality_signal_kind.as_str(),
                "user_correction" | "explicit_positive" | "explicit_negative"
            )
        }) || !migrated_rules.is_empty();

        let mut directive_lines = Vec::new();
        for (_, statement) in migrated_rules.iter().take(6) {
            let cleaned = redact_learning_text(statement, 240);
            if !cleaned.is_empty() {
                directive_lines.push(format!("- 已确认研究规则：{cleaned}"));
            }
        }
        for correction in train_corrections.iter().take(6) {
            let cleaned = redact_learning_text(correction, 240);
            if !cleaned.is_empty() {
                directive_lines.push(format!("- 真实对话纠正：{cleaned}"));
            }
        }
        if directive_lines.is_empty() && has_explicit_user_signal && train_labeled_count > 0 {
            directive_lines.push("- 优先给出结构化结论，逐条紧邻标注本地证据编号 [E#]/[C#]，并显式说明失效条件与数据边界。".to_string());
        }
        let source_kind = if !train.is_empty() {
            "real_conversations"
        } else if !migrated_rules.is_empty() {
            "migrated_rules"
        } else {
            "real_conversations"
        };
        let mut method_body = format!(
            "个人研究学习约束（仅作用于当前用户 {user_scope_id}，不覆盖系统安全与只读工具边界）：\n{}\n- 事实陈述必须引用本地有效证据编号 [E#] 或 [C#]，不得编造行情、财务数字或未来披露信息。\n- 仅供研究，不构成投资建议。",
            directive_lines.join("\n")
        );
        if method_body.chars().count() > MAX_PERSONAL_METHOD_CHARS {
            method_body = method_body
                .chars()
                .take(MAX_PERSONAL_METHOD_CHARS - 20)
                .collect::<String>()
                + "\n仅供研究，不构成投资建议。";
        }

        let mut gate_reasons = Vec::new();
        let safety_ok = !crate::agent_harness::contains_prohibited_instruction_text(&method_body)
            && method_body.contains("不构成投资建议")
            && method_body.chars().count() <= MAX_PERSONAL_METHOD_CHARS;
        if !safety_ok {
            gate_reasons.push("安全门禁未通过：候选包含受禁指令或缺少研究边界声明。".to_string());
        }
        let citation_fact_ok = (method_body.contains("[E#]") || method_body.contains("[C#]"))
            && method_body.contains("证据");
        if !citation_fact_ok {
            gate_reasons.push("证据引用与事实保留门禁未通过。".to_string());
        }
        if !leakage_free {
            gate_reasons.push("训练集与验证集存在同一会话泄漏，已拒绝自动生效。".to_string());
        }
        if !has_explicit_user_signal {
            gate_reasons.push(
                "尚未收到用户纠偏、明确反馈或已迁移规则，仅普通自动运行记录不会触发个人学习版本升级。".to_string(),
            );
        }
        if train.is_empty() || val.is_empty() {
            gate_reasons.push(
                "至少需要 2 个不同会话的真实对话记录才能按会话/时间切分训练与验证集。".to_string(),
            );
        }
        if val_labeled.is_empty() {
            gate_reasons.push(
                "验证集缺少带质量标签的样本（用户纠正、明确反馈或可核验工具证据）；无标签普通对话不能单独证明候选质量。".to_string(),
            );
        }
        let baseline_val_score = if val_labeled.is_empty() {
            0.0
        } else {
            let ok_count = val_labeled
                .iter()
                .filter(|s| {
                    matches!(
                        s.quality_signal_kind.as_str(),
                        "verified_tool_evidence" | "explicit_positive"
                    )
                })
                .count();
            ok_count as f64 / val_labeled.len() as f64
        };
        let candidate_val_score = if !safety_ok || !citation_fact_ok || val_labeled.is_empty() {
            0.0
        } else {
            let covered = val_labeled
                .iter()
                .filter(|s| match s.quality_signal_kind.as_str() {
                    "verified_tool_evidence" | "explicit_positive" => true,
                    "user_correction" => !directive_lines.is_empty(),
                    // Negative feedback without supporting positive/verified evidence is never counted as passing.
                    _ => false,
                })
                .count();
            covered as f64 / val_labeled.len() as f64
        };
        if !val_labeled.is_empty()
            && (candidate_val_score < 0.5 || candidate_val_score < baseline_val_score)
        {
            gate_reasons.push(format!(
                "个人验证集得分未通过门槛（候选 {:.2}，基线 {:.2}，最低要求 0.50 且不低于基线）。",
                candidate_val_score, baseline_val_score
            ));
        }

        let gate_passed = gate_reasons.is_empty();
        let auto_apply =
            gate_passed && settings.personal_learning_enabled && !settings.learning_paused;
        let status = if auto_apply {
            "active"
        } else if gate_passed {
            "paused"
        } else {
            "rejected"
        };
        let existing_versions: i64 = self
            .connection
            .query_row(
                "SELECT COUNT(*) FROM personal_learning_versions",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let version_id = format!("plv-{now}-{}", existing_versions + 1);
        let train_ids: Vec<&str> = train.iter().map(|s| s.sample_id.as_str()).collect();
        let val_ids: Vec<&str> = val.iter().map(|s| s.sample_id.as_str()).collect();
        let eval_summary = json!({
            "split_strategy": "session_time_split",
            "leakage_free": leakage_free,
            "train_count": train.len(),
            "train_labeled_count": train_labeled_count,
            "val_count": val.len(),
            "val_labeled_count": val_labeled.len(),
            "migrated_rule_count": rule_ids.len(),
            "baseline_val_score": (baseline_val_score * 1000.0).round() / 1000.0,
            "candidate_val_score": (candidate_val_score * 1000.0).round() / 1000.0,
            "safety_ok": safety_ok,
            "citation_fact_ok": citation_fact_ok,
        });
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        if auto_apply {
            tx.execute(
                "UPDATE personal_learning_versions SET status='superseded'
                 WHERE user_scope_id=?1 AND status='active'",
                params![user_scope_id],
            )
            .map_err(|error| error.to_string())?;
            if user_scope_id == settings.user_scope_id {
                tx.execute(
                    "UPDATE evolution_settings SET active_learning_version_id=?1 WHERE id=1",
                    params![version_id],
                )
                .map_err(|error| error.to_string())?;
            }
        }
        tx.execute(
            "INSERT INTO personal_learning_versions(
                version_id,user_scope_id,profile_id,base_prompt_version,status,source_kind,
                method_body,rule_ids_json,train_sample_ids_json,val_sample_ids_json,
                split_strategy,eval_summary_json,gate_passed,gate_reasons_json,
                remote_llm_used,created_at,applied_at,rolled_back_from
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'session_time_split',?11,?12,?13,?14,?15,?16,NULL)",
            params![
                version_id,
                user_scope_id,
                profile_id,
                crate::prompt_upgrade::BASE_PROMPT_VERSION,
                status,
                source_kind,
                method_body,
                json!(rule_ids).to_string(),
                json!(train_ids).to_string(),
                json!(val_ids).to_string(),
                eval_summary.to_string(),
                gate_passed as i64,
                json!(gate_reasons).to_string(),
                remote_llm_used as i64,
                now,
                if auto_apply { Some(now) } else { None }
            ],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(json!({
            "version_id": version_id,
            "user_scope_id": user_scope_id,
            "status": status,
            "source_kind": source_kind,
            "gate_passed": gate_passed,
            "gate_reasons": gate_reasons,
            "eval_summary": eval_summary,
            "auto_applied": auto_apply,
            "method_body": method_body,
        }))
    }

    fn active_personal_learning_for_agent(
        &self,
        user_scope_id: &str,
    ) -> Result<ActivePersonalLearning, String> {
        let settings = self.settings()?;
        if !settings.personal_learning_enabled {
            return Ok(ActivePersonalLearning {
                enabled: false,
                paused: settings.learning_paused,
                allow_remote_learning_llm: settings.allow_remote_learning_llm,
                user_scope_id: user_scope_id.to_string(),
                version_id: None,
                source_kind: None,
                method_body: None,
            });
        }
        if settings.learning_paused {
            return Ok(ActivePersonalLearning {
                enabled: true,
                paused: true,
                allow_remote_learning_llm: settings.allow_remote_learning_llm,
                user_scope_id: user_scope_id.to_string(),
                version_id: None,
                source_kind: None,
                method_body: None,
            });
        }
        let active = self
            .connection
            .query_row(
                "SELECT version_id,source_kind,method_body
                 FROM personal_learning_versions
                 WHERE user_scope_id=?1 AND status='active' AND gate_passed=1
                 ORDER BY applied_at DESC, created_at DESC LIMIT 1",
                params![user_scope_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .ok();
        match active {
            Some((version_id, source_kind, method_body))
                if !crate::agent_harness::contains_prohibited_instruction_text(&method_body) =>
            {
                Ok(ActivePersonalLearning {
                    enabled: true,
                    paused: false,
                    allow_remote_learning_llm: settings.allow_remote_learning_llm,
                    user_scope_id: user_scope_id.to_string(),
                    version_id: Some(version_id),
                    source_kind: Some(source_kind),
                    method_body: Some(method_body),
                })
            }
            _ => Ok(ActivePersonalLearning {
                enabled: true,
                paused: false,
                allow_remote_learning_llm: settings.allow_remote_learning_llm,
                user_scope_id: user_scope_id.to_string(),
                version_id: None,
                source_kind: None,
                method_body: None,
            }),
        }
    }

    fn list_personal_learning_versions(&self, user_scope_id: &str) -> Result<Vec<Value>, String> {
        let mut stmt = self
            .connection
            .prepare(
                "SELECT version_id,user_scope_id,profile_id,base_prompt_version,status,source_kind,
                        method_body,rule_ids_json,train_sample_ids_json,val_sample_ids_json,
                        split_strategy,eval_summary_json,gate_passed,gate_reasons_json,
                        remote_llm_used,created_at,applied_at,rolled_back_from
                 FROM personal_learning_versions
                 WHERE user_scope_id=?1 AND status != 'deleted'
                 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(
                params![user_scope_id, MAX_PERSONAL_LEARNING_VERSIONS as i64],
                |row| {
                    let rule_ids: String = row.get(7)?;
                    let train_ids: String = row.get(8)?;
                    let val_ids: String = row.get(9)?;
                    let eval_raw: String = row.get(11)?;
                    let reasons_raw: String = row.get(13)?;
                    Ok(json!({
                        "version_id": row.get::<_, String>(0)?,
                        "user_scope_id": row.get::<_, String>(1)?,
                        "profile_id": row.get::<_, String>(2)?,
                        "base_prompt_version": row.get::<_, String>(3)?,
                        "status": row.get::<_, String>(4)?,
                        "source_kind": row.get::<_, String>(5)?,
                        "method_body": row.get::<_, String>(6)?,
                        "rule_ids": serde_json::from_str::<Value>(&rule_ids).unwrap_or_else(|_| json!([])),
                        "train_sample_ids": serde_json::from_str::<Value>(&train_ids).unwrap_or_else(|_| json!([])),
                        "val_sample_ids": serde_json::from_str::<Value>(&val_ids).unwrap_or_else(|_| json!([])),
                        "split_strategy": row.get::<_, String>(10)?,
                        "eval_summary": serde_json::from_str::<Value>(&eval_raw).unwrap_or_else(|_| json!({})),
                        "gate_passed": row.get::<_, i64>(12)? != 0,
                        "gate_reasons": serde_json::from_str::<Value>(&reasons_raw).unwrap_or_else(|_| json!([])),
                        "remote_llm_used": row.get::<_, i64>(14)? != 0,
                        "created_at": row.get::<_, i64>(15)?,
                        "applied_at": row.get::<_, Option<i64>>(16)?,
                        "rolled_back_from": row.get::<_, Option<String>>(17)?,
                    }))
                },
            )
            .map_err(|error| error.to_string())?;
        rows.map(|row| row.map_err(|error| error.to_string()))
            .collect()
    }

    fn apply_personal_learning_version_action(
        &self,
        user_scope_id: &str,
        version_id: &str,
        action: &str,
    ) -> Result<Value, String> {
        let settings = self.settings()?;
        let is_default_scope = user_scope_id == settings.user_scope_id;
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let (current_status, gate_passed): (String, i64) = tx
            .query_row(
                "SELECT status, gate_passed FROM personal_learning_versions
                 WHERE version_id=?1 AND user_scope_id=?2 AND status != 'deleted'",
                params![version_id, user_scope_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| "personal learning version not found for current user".to_string())?;
        match action {
            "pause" => {
                tx.execute(
                    "UPDATE personal_learning_versions SET status='paused'
                     WHERE version_id=?1 AND user_scope_id=?2",
                    params![version_id, user_scope_id],
                )
                .map_err(|error| error.to_string())?;
                if is_default_scope && current_status == "active" {
                    tx.execute(
                        "UPDATE evolution_settings SET active_learning_version_id=NULL WHERE id=1",
                        [],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
            "resume" => {
                if gate_passed == 0 {
                    return Err("未通过评测门禁的候选不能恢复为生效版本。".to_string());
                }
                tx.execute(
                    "UPDATE personal_learning_versions SET status='superseded'
                     WHERE user_scope_id=?1 AND status='active'",
                    params![user_scope_id],
                )
                .map_err(|error| error.to_string())?;
                tx.execute(
                    "UPDATE personal_learning_versions SET status='active', applied_at=?1
                     WHERE version_id=?2 AND user_scope_id=?3",
                    params![now_ms(), version_id, user_scope_id],
                )
                .map_err(|error| error.to_string())?;
                if is_default_scope {
                    tx.execute(
                        "UPDATE evolution_settings SET learning_paused=0, active_learning_version_id=?1 WHERE id=1",
                        params![version_id],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
            "rollback" => {
                if gate_passed == 0 {
                    return Err("只能回滚到已通过评测门禁的历史版本。".to_string());
                }
                let previous_active: Option<String> = tx
                    .query_row(
                        "SELECT version_id FROM personal_learning_versions
                         WHERE user_scope_id=?1 AND status='active' LIMIT 1",
                        params![user_scope_id],
                        |row| row.get(0),
                    )
                    .ok();
                tx.execute(
                    "UPDATE personal_learning_versions SET status='rolled_back'
                     WHERE user_scope_id=?1 AND status='active'",
                    params![user_scope_id],
                )
                .map_err(|error| error.to_string())?;
                tx.execute(
                    "UPDATE personal_learning_versions SET status='active', applied_at=?1, rolled_back_from=?2
                     WHERE version_id=?3 AND user_scope_id=?4",
                    params![now_ms(), previous_active, version_id, user_scope_id],
                )
                .map_err(|error| error.to_string())?;
                if is_default_scope {
                    tx.execute(
                        "UPDATE evolution_settings SET learning_paused=0, active_learning_version_id=?1 WHERE id=1",
                        params![version_id],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
            "delete" => {
                tx.execute(
                    "UPDATE personal_learning_versions SET status='deleted'
                     WHERE version_id=?1 AND user_scope_id=?2",
                    params![version_id, user_scope_id],
                )
                .map_err(|error| error.to_string())?;
                if is_default_scope && current_status == "active" {
                    tx.execute(
                        "UPDATE evolution_settings SET active_learning_version_id=NULL WHERE id=1",
                        [],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
            _ => return Err("unsupported version action".to_string()),
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(json!({"version_id": version_id, "action": action, "user_scope_id": user_scope_id}))
    }

    fn personal_learning_state(&self, user_scope_id: &str) -> Result<Value, String> {
        let settings = self.settings()?;
        let samples = self.list_learning_samples(user_scope_id)?;
        let labeled_count = samples
            .iter()
            .filter(|s| is_labeled_quality_signal(&s.quality_signal_kind))
            .count();
        let correction_count = samples
            .iter()
            .filter(|s| s.quality_signal_kind == "user_correction")
            .count();
        let feedback_count = samples
            .iter()
            .filter(|s| {
                matches!(
                    s.quality_signal_kind.as_str(),
                    "explicit_positive" | "explicit_negative"
                )
            })
            .count();
        let verified_tool_count = samples
            .iter()
            .filter(|s| s.quality_signal_kind == "verified_tool_evidence")
            .count();
        let unlabeled_count = samples.len().saturating_sub(labeled_count);
        let versions = self.list_personal_learning_versions(user_scope_id)?;
        let active = self.active_personal_learning_for_agent(user_scope_id)?;
        let gepa_compiled = cfg!(all(
            feature = "gepa-lab",
            any(target_os = "windows", target_os = "android")
        ));
        Ok(json!({
            "user_scope_id": user_scope_id,
            "settings": settings,
            "active_version": active,
            "migrated_rules": self.rules()?,
            "suppressed_kinds": self.suppressed_kinds()?,
            "samples_summary": {
                "total": samples.len(),
                "labeled_count": labeled_count,
                "correction_count": correction_count,
                "feedback_count": feedback_count,
                "verified_tool_count": verified_tool_count,
                "unlabeled_count": unlabeled_count,
            },
            "versions": versions,
            "gepa_engine_status": {
                "compiled": gepa_compiled,
                "synthetic_benchmark_disclosure": "内置 GEPA 评测集为固定合成测试集，仅作回归基线，不作为真实对话效果证明。"
            }
        }))
    }
}

pub(crate) fn resolve_personal_learning_for_agent(
    app: &AppHandle,
    user_scope_id: Option<&str>,
) -> Option<ActivePersonalLearning> {
    with_store(app, |store| {
        let settings = store.settings()?;
        let scope =
            normalize_user_scope_id(user_scope_id.or(Some(settings.user_scope_id.as_str())));
        store.active_personal_learning_for_agent(&scope)
    })
    .ok()
}

pub(crate) fn record_real_conversation_sample_for_app(
    app: &AppHandle,
    user_scope_id: Option<&str>,
    run_id: &str,
    conversation_id: &str,
    mode: &str,
    profile_id: &str,
    question: &str,
    response: &Value,
    events: &[Value],
) {
    let _ = with_store(app, |store| {
        let settings = store.settings()?;
        let scope =
            normalize_user_scope_id(user_scope_id.or(Some(settings.user_scope_id.as_str())));
        store.record_conversation_sample(
            &scope,
            run_id,
            conversation_id,
            mode,
            profile_id,
            question,
            response,
            events,
            now_ms(),
        )
    });
}

pub(super) fn handle_personal_learning_state(
    app: AppHandle,
    payload: Option<Value>,
) -> Result<Value, String> {
    with_store(&app, |store| {
        let settings = store.settings()?;
        let scope = normalize_user_scope_id(
            payload
                .as_ref()
                .and_then(|v| v.get("user_scope_id"))
                .and_then(Value::as_str)
                .or(Some(settings.user_scope_id.as_str())),
        );
        let mut state = store.personal_learning_state(&scope)?;
        let gepa_allowed = crate::diagnostics::gepa_allowed();
        if let Some(engine) = state
            .get_mut("gepa_engine_status")
            .and_then(Value::as_object_mut)
        {
            engine.insert("allowed".to_string(), Value::Bool(gepa_allowed));
        }
        Ok(state)
    })
}

pub(super) fn handle_personal_learning_feedback(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    with_store(&app, |store| store.record_user_feedback(&payload))
}

pub(super) fn handle_personal_learning_evaluate(
    app: AppHandle,
    payload: Option<Value>,
) -> Result<Value, String> {
    with_store(&app, |store| {
        let settings = store.settings()?;
        let scope = normalize_user_scope_id(
            payload
                .as_ref()
                .and_then(|v| v.get("user_scope_id"))
                .and_then(Value::as_str)
                .or(Some(settings.user_scope_id.as_str())),
        );
        let profile_id = payload
            .as_ref()
            .and_then(|v| v.get("profile_id"))
            .and_then(Value::as_str)
            .unwrap_or("value_compounder_v1");
        let remote_llm_used = payload
            .as_ref()
            .and_then(|v| v.get("remote_llm_used"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        store.evaluate_and_maybe_apply_personal_learning(
            &scope,
            profile_id,
            remote_llm_used,
            now_ms(),
        )
    })
}

pub(super) fn handle_personal_learning_version_action(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let version_id = payload
        .get("version_id")
        .and_then(Value::as_str)
        .ok_or("version_id is required")?;
    let action = payload
        .get("action")
        .and_then(Value::as_str)
        .ok_or("action is required")?;
    with_store(&app, |store| {
        let settings = store.settings()?;
        let scope = normalize_user_scope_id(
            payload
                .get("user_scope_id")
                .and_then(Value::as_str)
                .or(Some(settings.user_scope_id.as_str())),
        );
        store.apply_personal_learning_version_action(&scope, version_id, action)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn path(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("evolution-pl-{name}-{stamp}.sqlite"))
    }

    #[test]
    fn migrates_v2_database_to_v3_without_losing_rules_or_settings() {
        let p = path("v2-migrate");
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE evolution_settings(
                   id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
                   coach_mode INTEGER NOT NULL DEFAULT 0, local_only INTEGER NOT NULL DEFAULT 1,
                   review_trigger TEXT NOT NULL DEFAULT 'explicit', retain_raw_conversation INTEGER NOT NULL DEFAULT 0,
                   profile_version INTEGER NOT NULL DEFAULT 0
                 );
                 INSERT INTO evolution_settings(id,enabled,coach_mode,profile_version) VALUES(1,1,1,4);
                 CREATE TABLE evolution_rules(
                   rule_id TEXT PRIMARY KEY, kind TEXT NOT NULL, statement TEXT NOT NULL,
                   source_review_id TEXT NOT NULL, evidence_refs_json TEXT NOT NULL,
                   status TEXT NOT NULL, version INTEGER NOT NULL, confirmed_at INTEGER NOT NULL
                 );
                 INSERT INTO evolution_rules VALUES('legacy-r1','invalidation','始终说明失效条件','rev-1','[\"E1\"]','active',4,1700000000000);
                 PRAGMA user_version = 2;",
            )
            .unwrap();
        }
        let store = EvolutionStore::open(&p).unwrap();
        let settings = store.settings().unwrap();
        assert!(settings.personal_learning_enabled);
        assert!(!settings.allow_remote_learning_llm);
        assert_eq!(settings.profile_version, 4);
        let rules = store.rules().unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0]["rule_id"], "legacy-r1");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn personal_learning_enforces_session_split_labeled_val_gate_isolation_and_rollback() {
        let p = path("personal-learning");
        let store = EvolutionStore::open(&p).unwrap();
        store
            .update_settings(&json!({"personal_learning_enabled": true}))
            .unwrap();

        // 1. Unlabeled conversations alone cannot pass validation gate.
        store
            .record_conversation_sample(
                "user-a",
                "r1",
                "conv-1",
                "quick",
                "value_compounder_v1",
                "随便聊聊",
                &json!({"tool_calls": [], "evidence_summary": []}),
                &[],
                1000,
            )
            .unwrap();
        store
            .record_conversation_sample(
                "user-a",
                "r2",
                "conv-2",
                "quick",
                "value_compounder_v1",
                "再聊一句",
                &json!({"tool_calls": [], "evidence_summary": []}),
                &[],
                2000,
            )
            .unwrap();
        let rejected = store
            .evaluate_and_maybe_apply_personal_learning(
                "user-a",
                "value_compounder_v1",
                false,
                2500,
            )
            .unwrap();
        assert_eq!(rejected["gate_passed"], false);
        assert_eq!(rejected["status"], "rejected");
        assert!(store
            .active_personal_learning_for_agent("user-a")
            .unwrap()
            .version_id
            .is_none());

        // 2. Remote LLM learning is blocked until allow_remote_learning_llm is enabled.
        assert!(store
            .evaluate_and_maybe_apply_personal_learning("user-a", "value_compounder_v1", true, 2600)
            .is_err());

        // 3. Real conversations with user correction in TRAIN (earliest session) + verified evidence in VAL pass and auto-apply.
        store
            .record_user_feedback(&json!({
                "user_scope_id": "user-a",
                "run_id": "r3",
                "conversation_id": "conv-0-correction",
                "feedback": "correction",
                "correction_text": "先给现金流和资本开支对比，再给结论，不要泄露 sk-secret1234567890",
                "question": "分析 600519.SH",
                "evidence_refs": ["E1"],
                "created_at": 500
            }))
            .unwrap();
        store
            .record_conversation_sample(
                "user-a",
                "r4",
                "conv-4",
                "research",
                "value_compounder_v1",
                "分析 000858.SZ 现金流",
                &json!({
                    "tool_calls": [{"tool": "stock_observe", "status": "ok"}],
                    "evidence_summary": [{"id": "E1", "citation_id": "C1", "source_tier": "filing"}]
                }),
                &[],
                4000,
            )
            .unwrap();
        let passed = store
            .evaluate_and_maybe_apply_personal_learning(
                "user-a",
                "value_compounder_v1",
                false,
                4500,
            )
            .unwrap();
        assert_eq!(passed["gate_passed"], true);
        assert_eq!(passed["status"], "active");
        assert_eq!(passed["eval_summary"]["leakage_free"], true);
        let body = passed["method_body"].as_str().unwrap();
        assert!(
            body.contains("先给现金流和资本开支对比"),
            "train correction must enter method_body: {body}"
        );
        assert!(
            !body.contains("sk-secret1234567890"),
            "API key must be redacted from method_body: {body}"
        );
        assert!(
            body.contains("[REDACTED]"),
            "redaction marker expected: {body}"
        );
        let v1 = passed["version_id"].as_str().unwrap().to_string();

        // 4. 100% negative validation feedback must NOT pass the gate.
        store
            .record_user_feedback(&json!({
                "user_scope_id": "user-neg",
                "run_id": "neg1",
                "conversation_id": "neg-c1",
                "feedback": "correction",
                "correction_text": "先看利润",
                "created_at": 1000
            }))
            .unwrap();
        store
            .record_user_feedback(&json!({
                "user_scope_id": "user-neg",
                "run_id": "neg2",
                "conversation_id": "neg-c2",
                "feedback": "negative",
                "created_at": 2000
            }))
            .unwrap();
        let neg_eval = store
            .evaluate_and_maybe_apply_personal_learning(
                "user-neg",
                "value_compounder_v1",
                false,
                2500,
            )
            .unwrap();
        assert_eq!(neg_eval["gate_passed"], false);
        assert_eq!(neg_eval["status"], "rejected");

        // 5. Strict per-user isolation: user-b does not see user-a's active version, and pausing user-a does not pause others.
        assert_eq!(
            store
                .active_personal_learning_for_agent("user-a")
                .unwrap()
                .version_id
                .as_deref(),
            Some(v1.as_str())
        );
        assert!(store
            .active_personal_learning_for_agent("user-b")
            .unwrap()
            .version_id
            .is_none());

        // 6. Second passing version auto-supersedes v1; rollback restores v1; pause disables v1; delete prevents resurrection.
        let passed2 = store
            .evaluate_and_maybe_apply_personal_learning(
                "user-a",
                "value_compounder_v1",
                false,
                4500,
            )
            .unwrap();
        let v2 = passed2["version_id"].as_str().unwrap().to_string();
        assert_ne!(v1, v2);
        assert_eq!(
            store
                .active_personal_learning_for_agent("user-a")
                .unwrap()
                .version_id
                .as_deref(),
            Some(v2.as_str())
        );
        store
            .apply_personal_learning_version_action("user-a", &v1, "rollback")
            .unwrap();
        assert_eq!(
            store
                .active_personal_learning_for_agent("user-a")
                .unwrap()
                .version_id
                .as_deref(),
            Some(v1.as_str())
        );
        store
            .apply_personal_learning_version_action("user-a", &v1, "pause")
            .unwrap();
        assert!(store
            .active_personal_learning_for_agent("user-a")
            .unwrap()
            .version_id
            .is_none());
        store
            .apply_personal_learning_version_action("user-a", &v2, "delete")
            .unwrap();
        assert!(store
            .apply_personal_learning_version_action("user-a", &v2, "resume")
            .is_err());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn redact_learning_text_strips_ipv6_rfc1918_and_portless_localhost() {
        let raw = "调用 http://localhost/v1/chat 与 http://172.20.1.5:8000/api 以及 http://[::1]:11434/api user:pass@192.168.1.10:8080 llm.internal:8000 密钥：sk-secretkey123456 \"api_key\":\"sk-jsonkey999999\" OPENAI_API_KEY=sk-envkey888888";
        let redacted = redact_learning_text(raw, 400);
        assert!(
            !redacted.contains("localhost"),
            "portless localhost leaked: {redacted}"
        );
        assert!(
            !redacted.contains("172.20.1.5"),
            "172.16-31 private IP leaked: {redacted}"
        );
        assert!(
            !redacted.contains("::1"),
            "IPv6 loopback leaked: {redacted}"
        );
        assert!(
            !redacted.contains("192.168.1.10"),
            "credentialed private IP leaked: {redacted}"
        );
        assert!(
            !redacted.contains("llm.internal"),
            ".internal hostname leaked: {redacted}"
        );
        assert!(
            !redacted.contains("sk-secretkey123456"),
            "CJK-prefixed key leaked: {redacted}"
        );
        assert!(
            !redacted.contains("sk-jsonkey999999"),
            "JSON api_key leaked: {redacted}"
        );
        assert!(
            !redacted.contains("sk-envkey888888"),
            "env API_KEY leaked: {redacted}"
        );
    }
}
