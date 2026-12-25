use super::{
    finding_evidence, finding_target_code, is_impact_evidence, limit_chars, parse_json_response,
    redact_secret_with_key, relation_code, relation_weight, string_array,
    NEWS_LLM_MAX_RESPONSE_BYTES, SOURCE_TIER_NEWS,
};
use crate::network::http::{build_http_client_with_proxy, read_bounded_response_bytes};
use serde_json::{json, Value};
use std::{collections::HashMap, env, time::Duration};

pub(super) async fn apply_llm_analysis(
    llm_value: Option<&Value>,
    scope_codes: &[String],
    relations: &[Value],
    evidence: &[Value],
    stock_by_code: &HashMap<String, Value>,
    base_findings: &[Value],
    market: &str,
) -> (Vec<Value>, Vec<String>, String) {
    if base_findings.is_empty() {
        return (
            base_findings.to_vec(),
            vec!["没有可分析目标，未调用模型。".to_string()],
            "plain_news".to_string(),
        );
    }
    if !base_findings
        .iter()
        .any(|finding| finding_evidence(finding).iter().any(is_impact_evidence))
    {
        return (
            base_findings.to_vec(),
            vec!["当前证据不足，消息影响待核查。".to_string()],
            "plain_news".to_string(),
        );
    }
    let Some(config) = resolve_llm_config(llm_value) else {
        return (
            base_findings.to_vec(),
            vec!["未接入模型，已按本地规则展示个股及上下游利好/利空消息。".to_string()],
            "plain_news".to_string(),
        );
    };
    match call_news_llm(
        &config,
        scope_codes,
        relations,
        evidence,
        stock_by_code,
        base_findings,
        market,
    )
    .await
    {
        Ok(llm_result) => {
            let notes = vec![format!(
                "已用模型 {} 根据事件证据提出待核查问题。",
                config.model
            )];
            (
                merge_llm_findings(base_findings, &llm_result),
                notes,
                "llm_analysis".to_string(),
            )
        }
        Err(error) => (
            base_findings.to_vec(),
            vec![format!(
                "模型分析失败，已回退为个股及上下游利好/利空消息：{}",
                crate::agent_harness::redact_persisted_error(
                    &redact_secret_with_key(&error, Some(config.api_key.as_str())),
                    llm_value,
                )
            )],
            "plain_news".to_string(),
        ),
    }
}

pub(super) struct LlmConfig {
    pub(super) api_key: String,
    pub(super) base_url: String,
    pub(super) model: String,
    pub(super) api_format: String,
    pub(super) endpoint_mode: String,
    pub(super) custom_user_agent: Option<String>,
    pub(super) temperature: f64,
    pub(super) timeout_seconds: u64,
    pub(super) json_mode: bool,
    pub(super) organization: Option<String>,
    pub(super) project: Option<String>,
}

pub(crate) async fn synthesize_research_answer(
    llm_value: Option<&Value>,
    question: &str,
    citations: &[Value],
) -> Result<Option<String>, String> {
    let Some(config) = resolve_llm_config(llm_value) else {
        return Ok(None);
    };
    if citations.is_empty() {
        return Ok(None);
    }
    let client = build_http_client_with_proxy(
        config
            .custom_user_agent
            .as_deref()
            .unwrap_or("Mozilla/5.0 GuXuanYou/0.4 research-answer"),
        Duration::from_secs(config.timeout_seconds),
        None,
    )
    .map_err(|error| format!("create research LLM client failed: {error}"))?;
    let system_prompt = "你是证据约束的股票研究助手。只能依据给定证据回答；每个事实结论必须紧邻引用 [C1] 这类已提供编号。社区证据不能单独支撑事实。证据不足时明确说待核查。不得创造引用编号。返回 JSON：{\"answer\":\"...\"}。";
    let evidence_payload = json!({
        "question": question,
        "citations": citations,
        "rules": {
            "allowed_citation_ids": citations.iter().filter_map(|item| item.get("citation_id")).collect::<Vec<_>>(),
            "community_cannot_stand_alone": true
        }
    });
    let mut request = json!({
        "model": config.model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": serde_json::to_string(&evidence_payload).unwrap_or_default()}
        ],
        "temperature": config.temperature,
    });
    let retry_without_json_mode = config.json_mode && config.api_format != "anthropic_messages";
    if retry_without_json_mode {
        request["response_format"] = json!({"type": "json_object"});
    }
    let response = match post_llm_request(&client, &config, &request).await {
        Ok(value) => value,
        Err(first_error) if retry_without_json_mode => {
            if let Some(object) = request.as_object_mut() {
                object.remove("response_format");
            }
            post_llm_request(&client, &config, &request)
                .await
                .map_err(|second_error| {
                    crate::agent_harness::redact_persisted_error(
                        &redact_secret_with_key(
                            &format!(
                                "{first_error}; research answer retry without JSON mode failed: {second_error}"
                            ),
                            Some(config.api_key.as_str()),
                        ),
                        llm_value,
                    )
                })?
        }
        Err(error) => {
            return Err(crate::agent_harness::redact_persisted_error(
                &redact_secret_with_key(&error, Some(config.api_key.as_str())),
                llm_value,
            ))
        }
    };
    let answer = response
        .get("answer")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "research model response is missing answer".to_string())?;
    Ok(Some(answer.to_string()))
}

pub(super) fn resolve_llm_config(value: Option<&Value>) -> Option<LlmConfig> {
    let configured_base_url = value
        .and_then(|item| item.get("base_url"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| item.trim_end_matches('/').to_string());
    let api_key = value
        .and_then(|item| item.get("api_key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .or_else(|| {
            env::var("OPENAI_API_KEY")
                .ok()
                .filter(|item| !item.trim().is_empty())
        })
        .unwrap_or_default();
    if api_key.is_empty() && configured_base_url.is_none() {
        return None;
    }
    let base_url = configured_base_url
        .or_else(|| {
            env::var("OPENAI_BASE_URL")
                .ok()
                .map(|item| item.trim_end_matches('/').to_string())
                .filter(|item| !item.is_empty())
        })
        .unwrap_or_else(|| "https://api.openai.com/v1".to_string());
    let model = value
        .and_then(|item| item.get("model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .or_else(|| {
            env::var("OPENAI_MODEL")
                .ok()
                .filter(|item| !item.trim().is_empty())
        })
        .unwrap_or_else(|| "gpt-4o-mini".to_string());
    let api_format = match value
        .and_then(|item| item.get("api_format"))
        .and_then(Value::as_str)
    {
        Some("openai_responses") => "openai_responses",
        Some("anthropic_messages") => "anthropic_messages",
        _ => "openai_chat",
    }
    .to_string();
    let endpoint_mode = if value
        .and_then(|item| item.get("endpoint_mode"))
        .and_then(Value::as_str)
        == Some("full_url")
    {
        "full_url"
    } else {
        "base_url"
    }
    .to_string();
    let temperature = value
        .and_then(|item| item.get("temperature"))
        .and_then(Value::as_f64)
        .or_else(|| {
            env::var("OPENAI_TEMPERATURE")
                .ok()
                .and_then(|item| item.parse::<f64>().ok())
        })
        .unwrap_or(0.2)
        .clamp(0.0, 2.0);
    let timeout_seconds = value
        .and_then(|item| item.get("timeout_seconds"))
        .and_then(Value::as_u64)
        .or_else(|| {
            env::var("OPENAI_TIMEOUT_SECONDS")
                .ok()
                .and_then(|item| item.parse::<u64>().ok())
        })
        .unwrap_or(30)
        .clamp(1, 180);
    let json_mode = value
        .and_then(|item| item.get("json_mode"))
        .and_then(Value::as_bool)
        .or_else(|| {
            env::var("OPENAI_JSON_MODE").ok().map(|item| {
                !matches!(
                    item.to_ascii_lowercase().as_str(),
                    "0" | "false" | "no" | "off"
                )
            })
        })
        .unwrap_or(true);
    Some(LlmConfig {
        api_key,
        base_url,
        model,
        api_format,
        endpoint_mode,
        custom_user_agent: value
            .and_then(|item| item.get("custom_user_agent"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|item| !item.is_empty() && item.len() <= 256 && !item.contains(['\r', '\n']))
            .map(str::to_string),
        temperature,
        timeout_seconds,
        json_mode,
        organization: value
            .and_then(|item| item.get("organization"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .map(str::to_string)
            .or_else(|| env::var("OPENAI_ORG_ID").ok()),
        project: value
            .and_then(|item| item.get("project"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .map(str::to_string)
            .or_else(|| env::var("OPENAI_PROJECT_ID").ok()),
    })
}

async fn call_news_llm(
    config: &LlmConfig,
    scope_codes: &[String],
    relations: &[Value],
    evidence: &[Value],
    stock_by_code: &HashMap<String, Value>,
    findings: &[Value],
    market: &str,
) -> Result<Value, String> {
    let client = build_http_client_with_proxy(
        config
            .custom_user_agent
            .as_deref()
            .unwrap_or("Mozilla/5.0 GuXuanYou/0.3 news-llm"),
        Duration::from_secs(config.timeout_seconds),
        None,
    )
    .map_err(|error| format!("create LLM HTTP client failed: {error}"))?;
    let payload = news_llm_payload(
        scope_codes,
        relations,
        evidence,
        stock_by_code,
        findings,
        market,
    );
    let mut request = json!({"model": config.model, "messages": [{"role": "system", "content": news_llm_system_prompt(market)}, {"role": "user", "content": serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string())}], "temperature": config.temperature});
    if config.json_mode {
        request["response_format"] = json!({"type": "json_object"});
    }
    match post_llm_request(&client, config, &request).await {
        Ok(value) => Ok(value),
        Err(first_error) if config.json_mode => {
            let mut fallback = request;
            if let Some(object) = fallback.as_object_mut() {
                object.remove("response_format");
            }
            post_llm_request(&client, config, &fallback)
                .await
                .map_err(|second_error| {
                    format!("{first_error}; retry without JSON mode failed: {second_error}")
                })
        }
        Err(error) => Err(error),
    }
}

async fn post_llm_request(
    client: &reqwest::Client,
    config: &LlmConfig,
    request: &Value,
) -> Result<Value, String> {
    let url = crate::llm::llm_inference_endpoint(
        &config.base_url,
        &config.api_format,
        config.endpoint_mode == "full_url",
    )
    .map_err(|error| format!("LLM endpoint is invalid: {error}"))?;
    let outbound_request = adapt_news_llm_request(request, &config.api_format);
    let body = serde_json::to_vec(&outbound_request)
        .map_err(|error| format!("serialize LLM request failed: {error}"))?;
    let mut builder = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(body);
    if config.api_format == "anthropic_messages" {
        builder = builder.header("anthropic-version", "2023-06-01");
        if !config.api_key.is_empty() {
            builder = builder.header("x-api-key", &config.api_key);
        }
    } else if !config.api_key.is_empty() {
        builder = builder.header("Authorization", format!("Bearer {}", config.api_key));
    }
    if let Some(org) = &config.organization {
        builder = builder.header("OpenAI-Organization", org);
    }
    if let Some(project) = &config.project {
        builder = builder.header("OpenAI-Project", project);
    }
    let response = builder
        .send()
        .await
        .map_err(|error| format!("LLM request failed: {}", error.without_url()))?;
    let status = response.status();
    let bytes = read_bounded_response_bytes(response, NEWS_LLM_MAX_RESPONSE_BYTES, "LLM")
        .await
        .map_err(|error| format!("read LLM response failed: {error}"))?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if !status.is_success() {
        return Err(redact_secret_with_key(
            &format!("LLM HTTP {status}: {}", limit_chars(&text, 300)),
            Some(config.api_key.as_str()),
        ));
    }
    let response_json: Value = serde_json::from_str(&text).map_err(|error| {
        format!(
            "parse LLM response failed: {error}: {}",
            limit_chars(&text, 160)
        )
    })?;
    let content = news_llm_response_content(&response_json, &config.api_format).unwrap_or("{}");
    parse_json_response(content)
}

pub(super) fn adapt_news_llm_request(request: &Value, api_format: &str) -> Value {
    if api_format == "openai_chat" {
        return request.clone();
    }
    if api_format == "openai_responses" {
        let mut adapted = json!({
            "model": request.get("model"),
            "input": request.get("messages").cloned().unwrap_or_else(|| json!([])),
            "temperature": request.get("temperature"),
        });
        if let Some(response_format) = request.get("response_format") {
            adapted["text"] = json!({"format": response_format});
        }
        return adapted;
    }
    let messages = request
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let system = messages
        .iter()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
        .filter_map(|message| message.get("content").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n\n");
    let messages = messages
        .into_iter()
        .filter(|message| message.get("role").and_then(Value::as_str) != Some("system"))
        .collect::<Vec<_>>();
    json!({
        "model": request.get("model"),
        "system": system,
        "messages": messages,
        "temperature": request.get("temperature"),
        "max_tokens": 4096,
    })
}

pub(super) fn news_llm_response_content<'a>(
    response: &'a Value,
    api_format: &str,
) -> Option<&'a str> {
    match api_format {
        "openai_responses" => response
            .get("output_text")
            .and_then(Value::as_str)
            .or_else(|| {
                response
                    .get("output")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|item| item.get("content").and_then(Value::as_array))
                    .flatten()
                    .find_map(|content| content.get("text").and_then(Value::as_str))
            }),
        "anthropic_messages" => {
            response
                .get("content")
                .and_then(Value::as_array)
                .and_then(|items| {
                    items
                        .iter()
                        .find_map(|item| item.get("text").and_then(Value::as_str))
                })
        }
        _ => response
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
            .and_then(|choice| choice.get("message"))
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str),
    }
}

pub(super) fn news_llm_payload(
    scope_codes: &[String],
    relations: &[Value],
    evidence: &[Value],
    stock_by_code: &HashMap<String, Value>,
    findings: &[Value],
    market: &str,
) -> Value {
    let stocks = scope_codes.iter().filter_map(|code| {
        let stock = stock_by_code.get(code)?;
        Some(json!({"code": code, "name": stock.get("name").and_then(Value::as_str).unwrap_or(code),
            "industry": stock.get("industry").and_then(Value::as_str).unwrap_or("")}))
    }).collect::<Vec<_>>();
    let relations = relations.iter().take(30).map(|relation| json!({
        "source_code": relation_code(relation, "source_code").unwrap_or(""),
        "target_code": relation_code(relation, "target_code").unwrap_or(""),
        "relation_type": relation.get("relation_type").and_then(Value::as_str).unwrap_or(""),
        "weight": relation_weight(relation),
        "description": relation.get("description").and_then(Value::as_str),
    })).collect::<Vec<_>>();
    let evidence = evidence.iter().filter(|item| is_impact_evidence(item)).take(30).enumerate()
        .map(|(index, item)| json!({
            "id": format!("E{}", index + 1),
            "title": item.get("title").and_then(Value::as_str).unwrap_or(""),
            "summary": item.get("summary").and_then(Value::as_str).unwrap_or(""),
            "article_summary": item.get("article_summary").and_then(Value::as_str),
            "source": item.get("source").and_then(Value::as_str).unwrap_or(""),
            "source_id": item.get("source_id").and_then(Value::as_str),
            "source_url": item.get("source_url").and_then(Value::as_str),
            "fetched_at_epoch_ms": item.get("fetched_at_epoch_ms").and_then(Value::as_u64),
            "source_tier": item.get("source_tier").and_then(Value::as_str).unwrap_or(SOURCE_TIER_NEWS),
            "published_at": item.get("published_at").and_then(Value::as_str),
            "stock_codes": string_array(item.get("stock_codes")),
            "relation_types": string_array(item.get("relation_types")),
            "sentiment": item.get("sentiment").and_then(Value::as_str).unwrap_or("uncertain"),
        })).collect::<Vec<_>>();
    let rule_findings = findings
        .iter()
        .map(|finding| {
            let evidence_titles = finding_evidence(finding)
                .iter()
                .filter(|item| is_impact_evidence(item))
                .filter_map(|item| item["title"].as_str())
                .collect::<Vec<_>>();
            json!({
                "target": finding["target"].as_str().unwrap_or(""),
                "direction": finding["direction"].as_str().unwrap_or(""),
                "confidence": finding["confidence"].as_str().unwrap_or(""),
                "impact_chain": finding["impact_chain"].as_str().unwrap_or(""),
                "evidence_titles": evidence_titles,
                "pending_checks": string_array(finding.get("pending_checks")),
            })
        })
        .collect::<Vec<_>>();
    json!({"market": market, "scope_codes": scope_codes, "stocks": stocks,
        "relations": relations, "evidence": evidence, "rule_findings": rule_findings})
}

pub(super) fn news_llm_system_prompt(market: &str) -> &'static str {
    if market == "hk" {
        "根据提供的港股事件证据提出待核查问题。仅输出待核查问题，不判断方向、置信度、影响链或事实结论。保持 .HK 代码，返回 JSON：{\"findings\":[{\"target\":\"与 rule_findings 中的 target 一致\",\"pending_checks\":[\"待核查问题\"]}]}。"
    } else {
        "根据提供的 A 股事件证据和关系边提出待核查问题。仅输出待核查问题，不判断方向、置信度、影响链或事实结论。保持证券代码，返回 JSON：{\"findings\":[{\"target\":\"与 rule_findings 中的 target 一致\",\"pending_checks\":[\"待核查问题\"]}]}。"
    }
}

pub(super) fn merge_llm_findings(base_findings: &[Value], llm_result: &Value) -> Vec<Value> {
    let rows = llm_result["findings"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    base_findings
        .iter()
        .map(|finding| {
            if !finding_evidence(finding).iter().any(is_impact_evidence) {
                return finding.clone();
            }
            let Some(row) = matching_llm_finding(finding, rows) else {
                return finding.clone();
            };
            let mut merged = finding.clone();
            let mut pending = string_array(finding.get("pending_checks"));
            for check in string_array(row.get("pending_checks")) {
                if pending.len() >= 5 {
                    break;
                }
                let check = limit_chars(check.trim(), 160);
                if !check.is_empty() && !pending.contains(&check) {
                    pending.push(check);
                }
            }
            if !pending.is_empty() {
                merged["pending_checks"] = json!(pending);
            }
            merged
        })
        .collect()
}

fn matching_llm_finding<'a>(finding: &Value, rows: &'a [Value]) -> Option<&'a Value> {
    let target = finding.get("target").and_then(Value::as_str).unwrap_or("");
    let code = finding_target_code(target);
    rows.iter().find(|row| {
        let row_target = row
            .get("target")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        !row_target.is_empty()
            && (row_target == target
                || code
                    .as_deref()
                    .is_some_and(|code| row_target.eq_ignore_ascii_case(code)))
    })
}
