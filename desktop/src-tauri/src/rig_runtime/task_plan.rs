use serde_json::{json, Value};
use tauri::AppHandle;

use super::{
    canonical_agent_stock_code, extract_stock_code, limit_text, tool_label, tool_result_summary,
    RigToolRegistry,
};

pub(super) fn build_watchlist_review_output(context: &Value, data: &Value) -> Value {
    let watchlist = context
        .get("watchlist")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let stocks = data
        .get("stocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut by_code = std::collections::HashMap::new();
    for stock in stocks {
        if let Some(code) = stock.get("code").and_then(Value::as_str) {
            by_code.insert(code.to_ascii_uppercase(), stock);
        }
    }
    let mut items = Vec::new();
    let mut missing_codes = Vec::new();
    for entry in &watchlist {
        let code = entry
            .as_str()
            .or_else(|| entry.get("code").and_then(Value::as_str))
            .unwrap_or_default()
            .trim();
        if code.is_empty() {
            continue;
        }
        if let Some(stock) = by_code.get(&code.to_ascii_uppercase()) {
            items.push(stock.clone());
        } else {
            missing_codes.push(code.to_string());
        }
    }
    json!({
        "total": watchlist.len(),
        "matched": items.len(),
        "items": items,
        "missing_codes": missing_codes,
        "note": if watchlist.is_empty() {
            "当前自选股列表为空。"
        } else {
            "已只读整理本地自选股观察池。"
        }
    })
}

pub(super) fn resolve_personal_learning_card(
    prompt_app: Option<&AppHandle>,
    payload: &Value,
    llm_value: Option<&Value>,
) -> (Option<String>, Option<Value>) {
    let personal_learning = prompt_app.and_then(|app| {
        crate::evolution::resolve_personal_learning_for_agent(
            app,
            payload.get("user_scope_id").and_then(Value::as_str),
        )
    });
    let is_remote_llm = llm_value.is_some_and(|value| {
        let base_url = value
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match base_url {
            Some(url) => !crate::evolution::is_loopback_url(url),
            None => true,
        }
    });
    match personal_learning {
        Some(ref learning)
            if learning.enabled && !learning.paused && learning.method_body.is_some() =>
        {
            if is_remote_llm && !learning.allow_remote_learning_llm {
                (
                    None,
                    Some(json!({
                        "enabled": true,
                        "paused": false,
                        "applied": false,
                        "version_id": learning.version_id,
                        "source_kind": learning.source_kind,
                        "remote_sent": false,
                        "reason": "远程模型隐私开关未开启，个人学习方法仅留在本机未发送给远程模型。"
                    })),
                )
            } else {
                let redacted_card = learning
                    .method_body
                    .as_deref()
                    .map(|body| crate::agent_harness::redact_persisted_question(body, llm_value));
                (
                    redacted_card,
                    Some(json!({
                        "enabled": true,
                        "paused": false,
                        "applied": true,
                        "version_id": learning.version_id,
                        "source_kind": learning.source_kind,
                        "remote_sent": is_remote_llm,
                        "reason": if is_remote_llm {
                            "已脱敏应用当前用户个人学习版本到远程模型请求。"
                        } else {
                            "已应用当前用户个人学习版本。"
                        }
                    })),
                )
            }
        }
        Some(ref learning) if learning.enabled => (
            None,
            Some(json!({
                "enabled": true,
                "paused": learning.paused,
                "applied": false,
                "version_id": learning.version_id,
                "source_kind": learning.source_kind,
                "remote_sent": false,
                "reason": if learning.paused {
                    "个人学习当前处于暂停状态。"
                } else {
                    "尚未形成通过验证门槛的生效个人学习版本。"
                }
            })),
        ),
        _ => (None, None),
    }
}

pub(super) async fn ingest_personal_learning_sample(
    app: AppHandle,
    user_scope: Option<String>,
    run_id: String,
    conversation_id: String,
    mode: String,
    question: String,
    response: Value,
    events: Vec<Value>,
) {
    let profile = response
        .get("harness")
        .and_then(|h| h.get("profile_id"))
        .and_then(Value::as_str)
        .unwrap_or("quick_agent_v1")
        .to_string();
    let _ = crate::runtime::run_io_bound("personal_learning_ingest", move || {
        crate::evolution::record_real_conversation_sample_for_app(
            &app,
            user_scope.as_deref(),
            &run_id,
            &conversation_id,
            &mode,
            &profile,
            &question,
            &response,
            &events,
        );
    })
    .await;
}

#[derive(Clone, Debug)]
pub(super) struct AgentTaskPlan {
    pub(super) task_type: &'static str,
    market: String,
    pub(super) securities: Vec<String>,
    pub(super) as_of: Option<String>,
    time_range_label: String,
    required_tools: Vec<&'static str>,
    evidence_requirements: Vec<String>,
    uncertainties: Vec<String>,
    pub(super) needs_clarification: bool,
    pub(super) clarification_prompt: Option<String>,
}

impl AgentTaskPlan {
    pub(super) fn to_value(&self) -> Value {
        json!({
            "task_type": self.task_type,
            "market": self.market,
            "securities": self.securities,
            "time_range": {
                "start_date": Value::Null,
                "end_date": Value::Null,
                "as_of": self.as_of,
                "label": self.time_range_label,
            },
            "required_tools": self.required_tools,
            "evidence_requirements": self.evidence_requirements,
            "uncertainties": self.uncertainties,
            "needs_clarification": self.needs_clarification,
            "clarification_prompt": self.clarification_prompt,
        })
    }
}

pub(super) fn build_agent_task_plan(
    message: &str,
    market: &str,
    stock_code: Option<&str>,
    has_retained_context: bool,
    has_supplied_evidence: bool,
    as_of: Option<&str>,
) -> AgentTaskPlan {
    let lower = message.to_ascii_lowercase();
    let securities = stock_code
        .filter(|value| !value.trim().is_empty())
        .map(|value| vec![value.trim().to_string()])
        .unwrap_or_default();
    let time_range_label = as_of
        .filter(|value| !value.trim().is_empty())
        .map(|value| format!("截至 {value}"))
        .unwrap_or_else(|| "当前本地最新可用快照".to_string());
    let has_watchlist = lower.contains("自选") || lower.contains("watchlist");
    let has_news = lower.contains("新闻")
        || lower.contains("资讯")
        || lower.contains("公告")
        || lower.contains("消息")
        || lower.contains("舆情")
        || lower.contains("利好")
        || lower.contains("利空")
        || lower.contains("news")
        || lower.contains("rag");
    let has_backtest =
        lower.contains("回测") || lower.contains("组合") || lower.contains("backtest");
    let has_trend = lower.contains("趋势") || lower.contains("trend");
    let has_screen = lower.contains("选股")
        || lower.contains("筛选")
        || lower.contains("全市场")
        || lower.contains("板块")
        || lower.contains("行业")
        || lower.contains("概念")
        || lower.contains("screen")
        || lower.contains("pe")
        || lower.contains("pb")
        || lower.contains("roe")
        || lower.contains("低估")
        || lower.contains("龙头")
        || lower.contains("高股息")
        || lower.contains("市值");
    let has_methodology = lower.contains("如何")
        || lower.contains("怎样")
        || lower.contains("怎么判断")
        || lower.contains("什么")
        || lower.contains("哪些")
        || lower.contains("为什么")
        || lower.contains("方法")
        || lower.contains("框架");
    let ordered_observe_news = (lower.contains("先")
        && (lower.contains("再") || lower.contains("然后")))
        || (lower.contains("first") && (lower.contains("then") || lower.contains("next")))
        || (lower.contains("observe") && lower.contains("news") && lower.contains("then"));

    if !securities.is_empty() && ordered_observe_news && has_news {
        return AgentTaskPlan {
            task_type: "observe_then_news",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label,
            required_tools: vec!["stock_observe", "news_evidence"],
            evidence_requirements: vec![
                "个股行情与财务快照".to_string(),
                "公告/研报/新闻研究证据（共享 ResearchStore 检索契约）".to_string(),
            ],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    if has_watchlist {
        return AgentTaskPlan {
            task_type: "watchlist_review",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label,
            required_tools: vec!["watchlist_review"],
            evidence_requirements: vec!["本地自选股观察池快照".to_string()],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    if has_backtest {
        return AgentTaskPlan {
            task_type: "portfolio_backtest",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label: "历史回测区间（默认 2020-01-01 至最新）".to_string(),
            required_tools: vec!["portfolio_backtest"],
            evidence_requirements: vec!["点时间历史行情与回测净值指标".to_string()],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    if has_trend && securities.is_empty() {
        return AgentTaskPlan {
            task_type: "trend_screen",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label,
            required_tools: vec!["trend_screen"],
            evidence_requirements: vec!["至少 120 根历史日线与趋势指标".to_string()],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    if has_news
        && (!securities.is_empty()
            || has_retained_context
            || has_supplied_evidence
            || has_screen
            || has_methodology)
    {
        return AgentTaskPlan {
            task_type: "news_evidence",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label,
            required_tools: vec!["news_evidence"],
            evidence_requirements: vec!["共享 ResearchStore 证据引用与来源权限过滤".to_string()],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    if !securities.is_empty() {
        return AgentTaskPlan {
            task_type: "stock_observe",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label,
            required_tools: vec!["stock_observe"],
            evidence_requirements: vec!["个股报价、财务快照与趋势指标".to_string()],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    let has_deictic_target = lower.contains("这只")
        || lower.contains("该股")
        || lower.contains("那只")
        || lower.contains("它");
    if has_deictic_target
        && securities.is_empty()
        && !has_retained_context
        && !has_supplied_evidence
        && !has_screen
    {
        let market_label = if market == "hk" { "港股" } else { "A 股" };
        let sample_code = if market == "hk" {
            "00700.HK"
        } else {
            "600519.SH"
        };
        let prompt = format!(
            "当前问题缺少明确的目标证券范围（当前市场：{market_label}）。请补充股票代码或公司简称（例如 {sample_code}），再继续研究。"
        );
        return AgentTaskPlan {
            task_type: "clarify",
            market: market.to_string(),
            securities: vec![],
            as_of: as_of.map(str::to_string),
            time_range_label: "待确认".to_string(),
            required_tools: vec![],
            evidence_requirements: vec!["需先确认目标证券代码或公司简称".to_string()],
            uncertainties: vec!["问题使用了代词或指代性表述，但未提供目标证券代码".to_string()],
            needs_clarification: true,
            clarification_prompt: Some(prompt),
        };
    }
    if has_screen || has_methodology || has_supplied_evidence || has_retained_context {
        return AgentTaskPlan {
            task_type: "stock_screen",
            market: market.to_string(),
            securities,
            as_of: as_of.map(str::to_string),
            time_range_label,
            required_tools: vec!["stock_screen"],
            evidence_requirements: vec!["本地市场候选池与基础财务指标".to_string()],
            uncertainties: vec![],
            needs_clarification: false,
            clarification_prompt: None,
        };
    }
    let has_deictic_or_ambiguous_target = lower.contains("这只")
        || lower.contains("该股")
        || lower.contains("它")
        || lower.contains("个股")
        || lower.contains("看看")
        || lower.contains("分析")
        || lower.contains("帮我查")
        || lower.contains("怎么样")
        || lower.contains("估值")
        || lower.contains("财报")
        || lower.contains("基本面")
        || lower.contains("风险")
        || has_news
        || message.trim().chars().count() <= 12;
    if has_deictic_or_ambiguous_target {
        let market_label = if market == "hk" { "港股" } else { "A 股" };
        let sample_code = if market == "hk" {
            "00700.HK"
        } else {
            "600519.SH"
        };
        let prompt = format!(
            "当前问题缺少明确的目标证券范围或任务类型（当前市场：{market_label}）。请补充股票代码/简称（例如 {sample_code}），或明确说明需要全市场选股、趋势筛选、回测还是消息证据检索。"
        );
        return AgentTaskPlan {
            task_type: "clarify",
            market: market.to_string(),
            securities: vec![],
            as_of: as_of.map(str::to_string),
            time_range_label: "待确认".to_string(),
            required_tools: vec![],
            evidence_requirements: vec!["需先确认目标证券或研究任务类型".to_string()],
            uncertainties: vec![
                "未指定具体证券代码或公司简称".to_string(),
                "未明确是全市场筛选还是个股/消息研究".to_string(),
            ],
            needs_clarification: true,
            clarification_prompt: Some(prompt),
        };
    }
    AgentTaskPlan {
        task_type: "stock_screen",
        market: market.to_string(),
        securities,
        as_of: as_of.map(str::to_string),
        time_range_label,
        required_tools: vec!["stock_screen"],
        evidence_requirements: vec!["本地市场候选池与基础财务指标".to_string()],
        uncertainties: vec!["未指定细分条件，默认返回本地综合候选概览".to_string()],
        needs_clarification: false,
        clarification_prompt: None,
    }
}

pub(super) fn evidence_items_from_news_output(output: &Value, start_index: usize) -> Vec<Value> {
    let Some(citations) = output.get("citations").and_then(Value::as_array) else {
        return Vec::new();
    };
    citations
        .iter()
        .enumerate()
        .map(|(offset, citation)| {
            let idx = start_index + offset + 1;
            let citation_id = citation
                .get("citation_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("C{idx}"));
            let source_tier = citation
                .get("source_tier")
                .and_then(Value::as_str)
                .unwrap_or("news");
            let source_name = citation
                .get("source_name")
                .and_then(Value::as_str)
                .unwrap_or("本地研究资料");
            let mut item = json!({
                "id": format!("E{idx}"),
                "citation_id": citation_id,
                "title": citation.get("title").and_then(Value::as_str).unwrap_or("研究证据"),
                "source": source_name,
                "source_name": source_name,
                "source_tier": source_tier,
                "level": source_tier,
                "summary": citation.get("excerpt").and_then(Value::as_str).unwrap_or(""),
                "published_at": citation.get("published_at").cloned().unwrap_or(Value::Null),
                "url": citation.get("url").cloned().unwrap_or(Value::Null),
                "document_id": citation.get("document_id").cloned().unwrap_or(Value::Null),
                "chunk_id": citation.get("chunk_id").cloned().unwrap_or(Value::Null),
                "remote_export_allowed": citation.get("remote_export_allowed").cloned().unwrap_or(Value::Null),
                "unavailable": citation.get("unavailable").and_then(Value::as_bool).unwrap_or(false),
                "data_status": citation.get("data_status").and_then(Value::as_str).unwrap_or("valid"),
            });
            if let Some(obj) = item.as_object_mut() {
                if let Some(score) = citation.get("retrieval_score") {
                    obj.insert("retrieval_score".to_string(), score.clone());
                }
            }
            item
        })
        .collect()
}

pub(super) fn merge_model_invoked_tools(
    base_response: &mut Value,
    invoked: Vec<(String, Value, Value)>,
) {
    if invoked.is_empty() {
        return;
    }
    let Some(root) = base_response.as_object_mut() else {
        return;
    };
    let existing_evidence_len = root
        .get("evidence_summary")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let mut next_evidence_idx = existing_evidence_len;
    let mut extra_calls = Vec::new();
    let mut extra_evidence = Vec::new();
    let mut extra_news_meta: Option<Value> = None;
    for (idx, (tool, arguments, output)) in invoked.into_iter().enumerate() {
        let summary = tool_result_summary(&output);
        extra_calls.push(json!({
            "id": format!("tool_model_{}_{}", tool, idx + 1),
            "tool": tool,
            "label": tool_label(&tool),
            "status": if output.get("tool_error").is_some() { "degraded" } else { "ok" },
            "input": arguments,
            "output_summary": summary,
            "warnings": []
        }));
        if tool == "news_evidence" {
            extra_news_meta = Some(output.clone());
            let unpacked = evidence_items_from_news_output(&output, next_evidence_idx);
            if !unpacked.is_empty() {
                next_evidence_idx += unpacked.len();
                extra_evidence.extend(unpacked);
                continue;
            }
        }
        next_evidence_idx += 1;
        extra_evidence.push(json!({
            "id": format!("E{next_evidence_idx}"),
            "title": tool_label(&tool),
            "source": "本地 Rig 只读工具",
            "level": "primary",
            "summary": summary,
        }));
    }
    if let Some(calls) = root.get_mut("tool_calls").and_then(Value::as_array_mut) {
        calls.extend(extra_calls);
    }
    if let Some(evidence) = root
        .get_mut("evidence_summary")
        .and_then(Value::as_array_mut)
    {
        evidence.extend(extra_evidence);
    }
    if let Some(news_output) = extra_news_meta {
        for key in [
            "evidence_status",
            "remote_evidence_policy",
            "shared_retrieval_contract",
        ] {
            if let Some(val) = news_output.get(key) {
                root.insert(key.to_string(), val.clone());
            }
        }
    }
}

pub(super) async fn run_deterministic_baseline(
    registry: &RigToolRegistry,
    message: &str,
    task_plan: &AgentTaskPlan,
) -> Result<Value, String> {
    let stock_code = task_plan.securities.first().cloned().or_else(|| {
        extract_stock_code(message, &registry.market, &registry.data).or_else(|| {
            registry
                .context
                .get("stock_code")
                .and_then(Value::as_str)
                .and_then(|code| canonical_agent_stock_code(code, &registry.market))
        })
    });
    let build_news_args = || {
        let mut args = json!({"query": limit_text(message, 256)});
        if let Some(code) = stock_code.as_deref() {
            args["stock_code"] = json!(code);
        }
        if let Some(as_of) = task_plan.as_of.as_deref() {
            args["as_of"] = json!(as_of);
        }
        args
    };

    if task_plan.task_type == "observe_then_news" {
        let code = stock_code
            .as_deref()
            .ok_or_else(|| "observe_then_news requires a stock code".to_string())?;
        let observe_args = json!({"code": code});
        let news_args = build_news_args();
        let mut calls = Vec::new();
        let mut evidence_items = Vec::new();
        let mut warnings = vec!["仅供选股研究，不构成投资建议。".to_string()];
        let mut outputs = Vec::new();
        let mut news_meta: Option<Value> = None;

        for (tool, arguments, label) in [
            (
                "stock_observe",
                observe_args,
                "已先核验股票身份与本地快照。",
            ),
            (
                "news_evidence",
                news_args,
                "已根据核验后的股票任务整理资讯证据。",
            ),
        ] {
            match registry.dispatch(tool, arguments.clone()).await {
                Ok(output) => {
                    let summary = tool_result_summary(&output);
                    if tool == "news_evidence" {
                        news_meta = Some(output.clone());
                        let unpacked =
                            evidence_items_from_news_output(&output, evidence_items.len());
                        if !unpacked.is_empty() {
                            evidence_items.extend(unpacked);
                        } else {
                            let idx = evidence_items.len() + 1;
                            evidence_items.push(json!({
                                "id": format!("E{idx}"),
                                "title": "资讯证据",
                                "source": "本地研究库",
                                "level": "news",
                                "data_status": "missing",
                                "summary": summary,
                            }));
                        }
                    } else {
                        let idx = evidence_items.len() + 1;
                        evidence_items.push(json!({
                            "id": format!("E{idx}"),
                            "title": "股票核验",
                            "source": "本地 Rig 只读工具",
                            "level": "primary",
                            "summary": summary,
                        }));
                    }
                    outputs.push(output);
                    calls.push(json!({
                        "id": format!("tool_{tool}"),
                        "tool": tool,
                        "label": tool_label(tool),
                        "status": "ok",
                        "input": arguments,
                        "output_summary": summary,
                        "warnings": []
                    }));
                }
                Err(error) => {
                    let warning = format!("{label}本地工具失败：{}", limit_text(&error, 240));
                    warnings.push(warning.clone());
                    calls.push(json!({
                        "id": format!("tool_{tool}"),
                        "tool": tool,
                        "label": tool_label(tool),
                        "status": "degraded",
                        "input": arguments,
                        "output_summary": warning,
                        "warnings": [warning]
                    }));
                }
            }
        }
        let mut resp = json!({
            "reply": "已按股票核验→资讯证据的顺序完成本地取证。",
            "action": "news_rag",
            "tool_calls": calls,
            "evidence_summary": evidence_items,
            "answer_sections": [{"title": "结论概览", "bullets": ["已按股票核验→资讯证据的顺序完成本地取证。", "仅供选股研究，不构成投资建议。"]}],
            "warnings": warnings,
            "next_actions": [],
            "data": {"observe": outputs.first().cloned().unwrap_or(Value::Null), "news": outputs.get(1).cloned().unwrap_or(Value::Null)}
        });
        if let Some(news_output) = news_meta {
            for key in [
                "evidence_status",
                "remote_evidence_policy",
                "fact_supported",
                "shared_retrieval_contract",
            ] {
                if let Some(val) = news_output.get(key) {
                    resp[key] = val.clone();
                }
            }
            let all_community = !evidence_items.is_empty()
                && evidence_items.iter().all(|item| {
                    item.get("source_tier").and_then(Value::as_str) == Some("community")
                });
            resp["community_only"] = json!(all_community);
        }
        return Ok(resp);
    }

    let (tool, arguments, action, reply) = match task_plan.task_type {
        "watchlist_review" => (
            "watchlist_review",
            json!({}),
            "watchlist_action",
            "已读取本地自选股观察池。",
        ),
        "news_evidence" => (
            "news_evidence",
            build_news_args(),
            "news_rag",
            "已通过共享研究库检索本地可用证据与风险边界。",
        ),
        "portfolio_backtest" => (
            "portfolio_backtest",
            json!({"request": {"start_date": "20200101", "end_date": "20991231", "stock_codes": [], "top_n": 10, "initial_cash": 1000000.0, "transaction_cost_bps": 10.0, "benchmark": "candidate_equal_weight", "rebalance_frequency": "monthly", "strategy_mode": "walk_forward", "source": "criteria"}}),
            "backtest",
            "已基于本地数据完成组合观察/回测。",
        ),
        "trend_screen" => (
            "trend_screen",
            json!({"limit": 20}),
            "trend_screen",
            "已完成本地趋势筛选。",
        ),
        "stock_observe" => (
            "stock_observe",
            json!({"code": stock_code.as_deref().unwrap_or_default()}),
            "observe_stock",
            "已生成本地个股速览。",
        ),
        _ => (
            "stock_screen",
            json!({"limit": 20}),
            "screen",
            "已完成本地选股筛选。",
        ),
    };
    let (output, tool_warning) = match registry.dispatch(tool, arguments.clone()).await {
        Ok(output) => (output, None),
        Err(error) => (
            json!({"tool_error": "local read-only tool failed"}),
            Some(format!(
                "本地工具执行失败，已返回受限结果：{}",
                limit_text(&error, 240)
            )),
        ),
    };
    if output.get("action").is_some() && output.get("reply").is_some() {
        return Ok(output);
    }
    let summary = tool_warning
        .clone()
        .unwrap_or_else(|| tool_result_summary(&output));
    let mut warnings = vec!["仅供选股研究，不构成投资建议。".to_string()];
    if let Some(warning) = tool_warning {
        warnings.push(warning);
    }
    let evidence_summary = if tool == "news_evidence" {
        evidence_items_from_news_output(&output, 0)
    } else {
        vec![json!({
            "id": "E1",
            "title": tool_label(tool),
            "source": "本地 Rig 只读工具",
            "level": "primary",
            "summary": summary,
        })]
    };
    let mut resp = json!({
        "reply": reply, "action": action,
        "tool_calls": [{"id": format!("tool_{tool}"), "tool": tool, "label": tool_label(tool), "status": if output.get("tool_error").is_some() { "degraded" } else { "ok" }, "input": arguments, "output_summary": summary, "warnings": []}],
        "evidence_summary": evidence_summary,
        "answer_sections": [{"title": "结论概览", "bullets": [reply, "仅供选股研究，不构成投资建议。"]}],
        "warnings": warnings, "next_actions": [], "data": output
    });
    if tool == "news_evidence" {
        for key in [
            "evidence_status",
            "remote_evidence_policy",
            "community_only",
            "fact_supported",
            "shared_retrieval_contract",
        ] {
            if let Some(val) = resp["data"].get(key).cloned() {
                resp[key] = val;
            }
        }
    }
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rig_runtime::execute_with_event_sink;

    #[test]
    fn ambiguous_stock_request_triggers_task_plan_clarification_without_running_tools() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let data = serde_json::json!({
            "stocks": [{
                "code": "600519.SH",
                "name": "贵州茅台",
                "industry": "白酒",
                "price": 1500.0
            }]
        });
        let outcome = runtime
            .block_on(execute_with_event_sink(
                serde_json::json!({
                    "run_id": "clarify-ambiguous-1",
                    "mode": "quick",
                    "message": "帮我看看这只股票怎么样"
                }),
                data,
                |_| {},
            ))
            .unwrap();
        assert_eq!(outcome.response["action"], "clarify");
        assert_eq!(outcome.response["task_plan"]["task_type"], "clarify");
        assert_eq!(outcome.response["task_plan"]["needs_clarification"], true);
        assert!(outcome.response["task_plan"]["uncertainties"]
            .as_array()
            .is_some_and(|items| !items.is_empty()));
        assert_eq!(
            outcome.response["tool_calls"].as_array().map(Vec::len),
            Some(0)
        );
    }

    #[test]
    fn cn_news_evidence_unpacks_shared_citations_and_blocks_community_only_model_synthesis() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let evidence = serde_json::json!({
            "query": "600519.SH 讨论",
            "community_only": true,
            "fact_supported": false,
            "citations": [{
                "citation_id": "C1",
                "document_id": "doc-comm-1",
                "chunk_id": "chunk-1",
                "title": "股吧热帖",
                "excerpt": "传闻分红提升",
                "source_tier": "community",
                "source_name": "社区讨论",
                "published_at": "2026-07-01T10:00:00Z",
                "remote_export_allowed": true,
                "lexical_score": 0.9,
                "retrieval_score": 0.9
            }]
        });
        let outcome = runtime
            .block_on(execute_with_event_sink(
                serde_json::json!({
                    "run_id": "community-only-cn-1",
                    "mode": "quick",
                    "message": "看看 600519.SH 最新消息",
                    "research_evidence": evidence,
                    "llm": {"api_format": "openai_chat", "base_url": "https://api.example.com/v1", "model": "gpt-test", "api_key": "sk-test"}
                }),
                serde_json::json!({
                    "stocks": [{
                        "code": "600519.SH",
                        "name": "贵州茅台",
                        "industry": "白酒",
                        "price": 1500.0
                    }]
                }),
                |_| {},
            ))
            .unwrap();
        assert_eq!(outcome.response["task_plan"]["task_type"], "news_evidence");
        assert_eq!(
            outcome.response["shared_retrieval_contract"],
            "research-evidence-v2"
        );
        assert_eq!(
            outcome.response["evidence_status"]["status"],
            "community_only"
        );
        assert_eq!(outcome.response["evidence_summary"][0]["citation_id"], "C1");
        assert_eq!(
            outcome.response["evidence_summary"][0]["source_tier"],
            "community"
        );
        assert_eq!(outcome.response["harness"]["model_used"], false);
        assert_eq!(
            outcome.response["harness"]["model_outcome"],
            "policy_rejected"
        );
    }

    #[test]
    fn unified_citation_validation_accepts_c_and_e_refs_and_rejects_community_only() {
        let factual_base = serde_json::json!({
            "reply": "本地工具已返回。",
            "evidence_summary": [{
                "id": "E1",
                "citation_id": "C1",
                "title": "年报公告",
                "source": "上交所",
                "source_tier": "filing",
                "level": "filing",
                "summary": "2025年营收增长。"
            }]
        });
        let merged = crate::agent_harness::merge_model_response(
            factual_base,
            &serde_json::json!({
                "reply": "依据年报 [C1] 显示 [CNY] 收入与 [EPS] 及 [CAGR] 同步增长。",
                "answer_sections": [{"title": "要点", "bullets": ["年报披露营收增长 [E1]。"]}]
            }),
            "quick_agent_v1",
            Some("test-model"),
        );
        assert!(merged.is_ok(), "unified [C#]/[E#] citations and financial acronyms like [CNY]/[EPS] should validate: {merged:?}");

        // Deictic prompt with interrogative "为什么" still triggers clarification instead of stock_screen.
        let plan = build_agent_task_plan("这只股票为什么跌了？", "cn", None, false, false, None);
        assert_eq!(plan.task_type, "clarify");
        assert!(plan.needs_clarification);

        let community_base = serde_json::json!({
            "reply": "本地工具已返回。",
            "evidence_summary": [{
                "id": "E1",
                "citation_id": "C1",
                "title": "论坛帖子",
                "source": "社区",
                "source_tier": "community",
                "level": "community",
                "summary": "传闻"
            }]
        });
        let rejected = crate::agent_harness::merge_model_response(
            community_base,
            &serde_json::json!({"reply": "根据 [E1] 传闻成立。"}),
            "quick_agent_v1",
            Some("test-model"),
        );
        assert!(
            rejected.is_err(),
            "community-only synthesis must fail closed"
        );
    }
}
