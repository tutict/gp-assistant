use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use super::with_store;

pub(super) const ALLOWED_SENTIMENT_STAGES: [&str; 5] =
    ["过热", "降温", "中性／分歧", "低迷", "修复"];
const ALLOWED_SENTIMENT_FIELDS: [&str; 11] = [
    "min_roe",
    "max_pe",
    "max_pb",
    "min_market_cap_billion",
    "min_deducted_net_profit_billion",
    "min_deducted_net_profit_margin",
    "min_deducted_net_profit_growth_rate",
    "score_profile",
    "limit",
    "primary_limit",
    "exploration_limit",
];
const PROTECTED_SENTIMENT_FIELDS: [&str; 3] = ["include_st", "market_scope", "industry"];

const INTEGER_SENTIMENT_FIELDS: [&str; 3] = ["limit", "primary_limit", "exploration_limit"];

fn canonical_json_number(field: &str, value: f64) -> Value {
    if INTEGER_SENTIMENT_FIELDS.contains(&field) {
        json!(value.round().clamp(1.0, 200.0) as u64)
    } else {
        json!((value * 10_000.0).round() / 10_000.0)
    }
}

fn canonicalize_sentiment_changes(changes: &[Value]) -> Vec<Value> {
    let mut normalized: Vec<Value> = changes
        .iter()
        .map(|change| {
            let field = change.get("field").and_then(Value::as_str).unwrap_or("");
            let rel = change
                .get("relative_change")
                .and_then(Value::as_f64)
                .map(|v| (v * 10_000.0).round() / 10_000.0)
                .unwrap_or(0.0);
            let before = change
                .get("before")
                .and_then(Value::as_f64)
                .map(|v| canonical_json_number(field, v))
                .or_else(|| change.get("before").cloned())
                .unwrap_or(Value::Null);
            let after = change
                .get("after")
                .and_then(Value::as_f64)
                .map(|v| canonical_json_number(field, v))
                .or_else(|| change.get("after").cloned())
                .unwrap_or(Value::Null);
            json!({
                "field": field,
                "relative_change": rel,
                "before": before,
                "after": after,
            })
        })
        .collect();
    normalized.sort_by(|a, b| {
        a.get("field")
            .and_then(Value::as_str)
            .cmp(&b.get("field").and_then(Value::as_str))
    });
    normalized
}

fn canonicalize_sentiment_criteria(criteria: &Value) -> Value {
    let mut map = serde_json::Map::new();
    if let Some(obj) = criteria.as_object() {
        let mut keys: Vec<&String> = obj.keys().collect();
        keys.sort();
        for key in keys {
            let val = &obj[key];
            if val.is_null() {
                continue;
            }
            if let Some(n) = val.as_f64() {
                map.insert(key.clone(), canonical_json_number(key, n));
            } else {
                map.insert(key.clone(), val.clone());
            }
        }
    }
    Value::Object(map)
}

pub(super) fn sentiment_validation_hash(
    stage: &str,
    changes: &[Value],
    criteria: &Value,
) -> String {
    let canonical_changes = canonicalize_sentiment_changes(changes);
    let canonical_criteria = canonicalize_sentiment_criteria(criteria);
    let mut hasher = Sha256::new();
    hasher.update(stage.as_bytes());
    hasher.update(b"|");
    hasher.update(
        serde_json::to_string(&canonical_changes)
            .unwrap_or_default()
            .as_bytes(),
    );
    hasher.update(b"|");
    hasher.update(
        serde_json::to_string(&canonical_criteria)
            .unwrap_or_default()
            .as_bytes(),
    );
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(super) fn validate_sentiment_changes_and_criteria(
    stage: &str,
    changes: &[Value],
    baseline_criteria: Option<&Value>,
    candidate_criteria: &Value,
    allow_empty_changes_for_legacy_rollback: bool,
) -> Result<Value, String> {
    if !ALLOWED_SENTIMENT_STAGES.contains(&stage) {
        return Err(format!(
            "invalid or insufficient-evidence sentiment stage: {stage}"
        ));
    }
    if changes.is_empty() && !allow_empty_changes_for_legacy_rollback {
        return Err("strategies require at least one whitelisted parameter change".into());
    }
    let mut computed = baseline_criteria
        .and_then(Value::as_object)
        .cloned()
        .or_else(|| candidate_criteria.as_object().cloned())
        .unwrap_or_default();
    if candidate_criteria.get("scoring_parameters").is_some() {
        return Err("sentiment proposals cannot modify formal scoring_parameters".into());
    }
    for change in changes {
        let field = change.get("field").and_then(Value::as_str).unwrap_or("");
        if PROTECTED_SENTIMENT_FIELDS.contains(&field) || !ALLOWED_SENTIMENT_FIELDS.contains(&field)
        {
            return Err(format!("strategy field is not allowed: {field}"));
        }
        let ratio = change
            .get("relative_change")
            .and_then(Value::as_f64)
            .unwrap_or(f64::NAN);
        if !ratio.is_finite() || ratio.abs() > 0.2 {
            return Err("strategy parameter change exceeds 20% bound".into());
        }
        if let (Some(before), Some(after)) = (
            change.get("before").and_then(Value::as_f64),
            change.get("after").and_then(Value::as_f64),
        ) {
            if !before.is_finite() || !after.is_finite() || before.abs() <= f64::EPSILON {
                return Err(format!("invalid numeric bounds for field: {field}"));
            }
            let recomputed = (after - before) / before;
            if recomputed.abs() > 0.205 {
                return Err(format!(
                    "recomputed parameter change exceeds 20% bound for {field}"
                ));
            }
            computed.insert(field.to_string(), canonical_json_number(field, after));
        } else if let Some(after) = change.get("after") {
            let val = after
                .as_f64()
                .map(|n| canonical_json_number(field, n))
                .unwrap_or_else(|| after.clone());
            computed.insert(field.to_string(), val);
        }
    }
    if let (Some(base_obj), Some(cand_obj)) = (
        baseline_criteria.and_then(Value::as_object),
        candidate_criteria.as_object(),
    ) {
        for protected in PROTECTED_SENTIMENT_FIELDS {
            if cand_obj.get(protected) != base_obj.get(protected) {
                return Err(format!("protected field cannot be changed: {protected}"));
            }
        }
    }
    Ok(canonicalize_sentiment_criteria(&Value::Object(computed)))
}

pub(super) fn evaluate_sentiment_backtest_gates(
    baseline: &Value,
    candidate: &Value,
) -> (bool, Vec<String>) {
    let mut reasons = Vec::new();
    let base_returned = baseline
        .get("returned")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cand_returned = candidate
        .get("returned")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let base_dd = baseline.get("max_drawdown").and_then(Value::as_f64);
    let cand_dd = candidate.get("max_drawdown").and_then(Value::as_f64);
    let base_ret = baseline.get("total_return").and_then(Value::as_f64);
    let cand_ret = candidate.get("total_return").and_then(Value::as_f64);
    let base_excess = baseline.get("excess_return").and_then(Value::as_f64);
    let cand_excess = candidate.get("excess_return").and_then(Value::as_f64);

    if cand_returned == 0 {
        reasons.push("候选条件入选标的为 0，空仓回测不能视为通过。".to_string());
    }
    if base_returned == 0 {
        reasons.push("基线条件入选标的为 0，缺少有效基线对照。".to_string());
    }
    match (base_dd, cand_dd) {
        (Some(b), Some(c)) if b.is_finite() && c.is_finite() => {
            if c.abs() > b.abs() + 0.005 {
                reasons.push(format!(
                    "候选最大回撤劣于基线（候选 {:.2}% vs 基线 {:.2}%）。",
                    c * 100.0,
                    b * 100.0
                ));
            }
        }
        _ => reasons.push("缺少有效的基线或候选最大回撤指标。".to_string()),
    }
    match (base_ret, cand_ret) {
        (Some(b), Some(c)) if b.is_finite() && c.is_finite() => {
            if c < b - 0.02 {
                reasons.push(format!(
                    "候选区间收益显著低于基线（候选 {:.2}% vs 基线 {:.2}%）。",
                    c * 100.0,
                    b * 100.0
                ));
            }
        }
        _ => reasons.push("缺少有效的基线或候选收益指标。".to_string()),
    }
    if let (Some(b), Some(c)) = (base_excess, cand_excess) {
        if b.is_finite() && c.is_finite() && c < b - 0.02 {
            reasons.push(format!(
                "候选相对基准超额收益低于基线（候选 {:.2}% vs 基线 {:.2}%）。",
                c * 100.0,
                b * 100.0
            ));
        }
    }
    (reasons.is_empty(), reasons)
}

fn extract_backtest_metrics_summary(raw: &Value) -> Value {
    let metrics = raw.get("metrics").unwrap_or(&Value::Null);
    json!({
        "returned": metrics.get("num_stocks").and_then(Value::as_u64).unwrap_or(0),
        "total_return": metrics.get("total_return").and_then(Value::as_f64),
        "annualized_return": metrics.get("annualized_return").and_then(Value::as_f64),
        "excess_return": metrics.get("excess_return").and_then(Value::as_f64),
        "max_drawdown": metrics.get("max_drawdown").and_then(Value::as_f64),
        "sharpe_ratio": metrics.get("sharpe_ratio").and_then(Value::as_f64),
        "turnover": metrics.get("turnover").and_then(Value::as_f64),
        "transaction_cost_bps": 10.0,
        "benchmark": "candidate_equal_weight",
    })
}

fn resolve_sentiment_validation_window(payload: &Value) -> Result<(String, String), String> {
    let today = chrono::Utc::now().date_naive();
    let default_end = today;
    let default_start = default_end - chrono::Duration::days(180);
    let parse_compact = |key: &str| -> Result<Option<chrono::NaiveDate>, String> {
        let Some(raw) = payload
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let compact = crate::market_domain::dates::compact_date_key(raw)
            .ok_or_else(|| format!("invalid {key}: {raw}"))?;
        let parsed = chrono::NaiveDate::parse_from_str(&compact, "%Y%m%d")
            .map_err(|_| format!("invalid {key}: {raw}"))?;
        Ok(Some(parsed))
    };
    let end = parse_compact("end_date")?.unwrap_or(default_end);
    if end > today {
        return Err("future end_date is not allowed for sentiment validation".to_string());
    }
    let start = parse_compact("start_date")?.unwrap_or(default_start);
    if start >= end {
        return Err("start_date must precede end_date for sentiment validation".to_string());
    }
    Ok((
        start.format("%Y%m%d").to_string(),
        end.format("%Y%m%d").to_string(),
    ))
}

pub(super) async fn validate_sentiment_strategy(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    if payload.get("scoring_parameters").is_some() {
        return Err(
            "sentiment candidate validation cannot accept formal scoring_parameters".into(),
        );
    }
    let stage = payload
        .get("stage")
        .and_then(Value::as_str)
        .unwrap_or("证据不足");
    let evidence_ids: Vec<String> = payload
        .get("evidence_ids")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if evidence_ids.is_empty() {
        return Err("sentiment validation requires non-empty evidence_ids".into());
    }
    let changes = payload
        .get("changes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let baseline_criteria = payload
        .get("baseline_criteria")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let candidate_criteria_input = payload
        .get("criteria")
        .cloned()
        .unwrap_or_else(|| baseline_criteria.clone());
    let candidate_criteria = validate_sentiment_changes_and_criteria(
        stage,
        &changes,
        Some(&baseline_criteria),
        &candidate_criteria_input,
        false,
    )?;
    let market = payload
        .get("market")
        .and_then(Value::as_str)
        .filter(|m| matches!(*m, "cn" | "hk"))
        .unwrap_or("cn")
        .to_string();
    let source_analysis_id = payload
        .get("source_analysis_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("analysis-unspecified")
        .to_string();
    let (start_date, end_date) = resolve_sentiment_validation_window(&payload)?;
    let date_range = format!("{start_date}—{end_date}");
    let top_n = |criteria: &Value| {
        criteria
            .get("limit")
            .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|n| n.round() as u64)))
            .unwrap_or(10)
            .clamp(1, 100)
    };
    let build_bt = |criteria: Value| {
        json!({
            "market": market,
            "source": "criteria",
            "criteria": criteria,
            "strategy_mode": "candidate_snapshot",
            "stock_codes": [],
            "start_date": start_date,
            "end_date": end_date,
            "top_n": top_n(&criteria),
            "rebalance_frequency": "monthly",
            "transaction_cost_bps": 10,
            "benchmark": "candidate_equal_weight",
            "data_policy": "cache_only"
        })
    };
    let (baseline_raw, candidate_raw) = tokio::try_join!(
        crate::screening::api_backtest(app.clone(), build_bt(baseline_criteria.clone())),
        crate::screening::api_backtest(app.clone(), build_bt(candidate_criteria.clone())),
    )?;
    let baseline = extract_backtest_metrics_summary(&baseline_raw);
    let candidate = extract_backtest_metrics_summary(&candidate_raw);
    let (passed, gate_reasons) = evaluate_sentiment_backtest_gates(&baseline, &candidate);
    with_store(&app, |store| {
        store.record_sentiment_validation(
            &source_analysis_id,
            &market,
            stage,
            &date_range,
            &baseline,
            &candidate,
            &candidate_criteria,
            &changes,
            passed,
            &gate_reasons,
        )
    })
}
