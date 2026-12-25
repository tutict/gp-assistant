use serde_json::{json, Value};

use super::{limit_chars, MAX_EVIDENCE_CATALOG_ITEMS};

pub(super) fn build_evidence_catalog(tool_response: &Value) -> Vec<Value> {
    tool_response
        .get("evidence_summary")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(MAX_EVIDENCE_CATALOG_ITEMS)
                .enumerate()
                .map(|(index, item)| {
                    let mut entry = json!({
                        "id": item.get("id").and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string).unwrap_or_else(|| format!("E{}", index + 1)),
                        "title": limit_chars(item.get("title").and_then(Value::as_str).unwrap_or("本地证据"), 120),
                        "source": limit_chars(item.get("source").and_then(Value::as_str).unwrap_or("本地工具"), 160),
                        "level": limit_chars(item.get("level").and_then(Value::as_str).unwrap_or("evidence"), 40),
                        "summary": limit_chars(item.get("summary").and_then(Value::as_str).unwrap_or(""), 600),
                    });
                    if let Some(obj) = entry.as_object_mut() {
                        for key in [
                            "citation_id",
                            "source_tier",
                            "published_at",
                            "remote_export_allowed",
                            "unavailable",
                            "data_status",
                            "document_id",
                            "chunk_id",
                        ] {
                            if let Some(val) = item.get(key) {
                                if !val.is_null() {
                                    obj.insert(key.to_string(), val.clone());
                                }
                            }
                        }
                    }
                    entry
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn validate_model_evidence_against_catalog(
    model_response: &Value,
    catalog: &[Value],
) -> Result<(), String> {
    if catalog.is_empty() {
        return Err("agent model synthesis requires at least one local evidence item".to_string());
    }
    let valid_ids: std::collections::HashSet<String> = catalog
        .iter()
        .enumerate()
        .flat_map(|(index, item)| {
            let mut ids = Vec::new();
            let eid = item
                .get("id")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("E{}", index + 1));
            ids.push(eid);
            if let Some(cid) = item
                .get("citation_id")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                ids.push(cid.to_string());
            }
            ids
        })
        .collect();
    let reply = model_response
        .get("reply")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if reply.trim().is_empty() {
        return Err("agent model synthesis is missing a reply".to_string());
    }
    if !validate_evidence_refs_in_set(reply, &valid_ids)? {
        return Err("agent model reply is missing an evidence citation".to_string());
    }
    if let Some(sections) = model_response
        .get("answer_sections")
        .and_then(Value::as_array)
    {
        for section in sections {
            if let Some(bullets) = section.get("bullets").and_then(Value::as_array) {
                for bullet in bullets.iter().filter_map(Value::as_str) {
                    if !validate_evidence_refs_in_set(bullet, &valid_ids)? {
                        return Err("agent model factual bullet is missing an evidence citation"
                            .to_string());
                    }
                }
            }
        }
    }
    Ok(())
}

const ALLOWED_BRACKETED_E_ACRONYMS: [&str; 6] =
    ["[EPS]", "[EBITDA]", "[EBIT]", "[ETF]", "[ESG]", "[EV]"];

fn validate_evidence_refs_in_set(
    text: &str,
    valid_ids: &std::collections::HashSet<String>,
) -> Result<bool, String> {
    let mut found = false;
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'[' && (bytes[i + 1] == b'E' || bytes[i + 1] == b'C') {
            let prefix_char = bytes[i + 1] as char;
            let next = bytes[i + 2];
            if prefix_char == 'E' {
                if let Some(acronym) = ALLOWED_BRACKETED_E_ACRONYMS
                    .iter()
                    .find(|acronym| text[i..].starts_with(**acronym))
                {
                    i += acronym.len();
                    continue;
                }
                let suffix = &text[i + 2..];
                let digit_count = suffix
                    .bytes()
                    .take_while(|byte| byte.is_ascii_digit())
                    .count();
                if digit_count == 0 || !suffix[digit_count..].starts_with(']') {
                    return Err("agent model evidence citation is invalid".to_string());
                }
                let token = format!("E{}", &suffix[..digit_count]);
                if !valid_ids.contains(&token) {
                    return Err(format!("agent model referenced unknown evidence [{token}]"));
                }
                found = true;
                i += 2 + digit_count + 1;
                continue;
            }
            // For `[C...]`, treat `[C<digits>...]` or `[C]` as citation tokens while preserving prose acronyms (`[CNY]`, `[CAGR]`, `[CPI]`).
            if next.is_ascii_digit() || next == b']' {
                let suffix = &text[i + 2..];
                let digit_count = suffix
                    .bytes()
                    .take_while(|byte| byte.is_ascii_digit())
                    .count();
                if digit_count == 0 || !suffix[digit_count..].starts_with(']') {
                    return Err("agent model evidence citation is invalid".to_string());
                }
                let token = format!("C{}", &suffix[..digit_count]);
                if !valid_ids.contains(&token) {
                    return Err(format!("agent model referenced unknown evidence [{token}]"));
                }
                found = true;
                i += 2 + digit_count + 1;
                continue;
            }
        }
        i += 1;
    }
    Ok(found)
}

#[cfg(test)]
pub(super) fn validate_model_evidence(
    model_response: &Value,
    evidence_count: usize,
) -> Result<(), String> {
    let catalog: Vec<Value> = (1..=evidence_count)
        .map(|idx| json!({"id": format!("E{idx}")}))
        .collect();
    validate_model_evidence_against_catalog(model_response, &catalog)
}
