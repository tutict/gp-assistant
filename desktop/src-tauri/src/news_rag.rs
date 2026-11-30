use crate::market::cache::records::cached_market_data;
use crate::market::store::files::read_json_file;
use crate::market_domain::codes::normalize_stock_code;
use crate::market_domain::dates::epoch_millis;
use crate::network::http::build_http_client_with_proxy;
use crate::network::powershell::powershell_http_get_response_with_headers;
use futures::StreamExt;
use scraper::{ElementRef, Html, Selector};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

#[path = "news_article_summary.rs"]
mod article_summary;

const NEWS_CACHE_FILE: &str = "news-cache.json";
const SOURCE_TIER_NEWS: &str = "news";
const SOURCE_TIER_POLICY_OFFICIAL: &str = "policy_official";
const SOURCE_TIER_NEWS_MEDIA: &str = "news_media";
const SOURCE_TIER_COMMUNITY: &str = "community";
const SOURCE_SINA_FINANCE: &str = "\u{65b0}\u{6d6a}\u{8d22}\u{7ecf}";
const SOURCE_THS_F10: &str = "\u{540c}\u{82b1}\u{987a}F10\u{8d44}\u{8baf}";
const CHAIN_RELATION_TYPES: [&str; 3] =
    ["supply_chain", "manufacturing_chain", "upstream_material"];
const NEWS_TIMEOUT_SECS: u64 = 8;
const NEWS_ANDROID_TIMEOUT_SECS: u64 = 5;
const NEWS_MAX_CACHE_ITEMS: usize = 2_000;
const NEWS_MAX_STOCK_BODY_BYTES: usize = 2 * 1024 * 1024;
static NEWS_CACHE_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
#[cfg(test)]
static NEWS_CACHE_TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Serialize)]
struct NewsSourceRefresh {
    source_id: String,
    source_name: String,
    successful_requests: usize,
    failed_requests: usize,
    fetched_count: usize,
    errors: Vec<String>,
}

#[derive(Default)]
struct NewsFetchResult {
    items: Vec<Value>,
    notes: Vec<String>,
    sources: Vec<NewsSourceRefresh>,
    summary_count: usize,
}

impl NewsFetchResult {
    fn failed_connection(note: String) -> Self {
        Self {
            notes: vec![note.clone()],
            sources: vec![NewsSourceRefresh {
                source_id: "news_http_client".to_owned(),
                source_name: "新闻连接".to_owned(),
                successful_requests: 0,
                failed_requests: 1,
                fetched_count: 0,
                errors: vec![limit_chars(&note, 160)],
            }],
            ..Self::default()
        }
    }

    fn refresh_report(&self) -> Value {
        let succeeded = self
            .sources
            .iter()
            .map(|source| source.successful_requests)
            .sum::<usize>();
        let failed = self
            .sources
            .iter()
            .map(|source| source.failed_requests)
            .sum::<usize>();
        let fetched_count = self
            .sources
            .iter()
            .map(|source| source.fetched_count)
            .sum::<usize>();
        let status = if succeeded == 0 {
            "failed"
        } else if failed > 0 {
            "partial"
        } else if fetched_count == 0 {
            "empty"
        } else {
            "success"
        };
        json!({"status":status,"fetched_count":fetched_count,"summary_count":self.summary_count,
            "completed_at_epoch_ms":epoch_millis(),"sources":self.sources})
    }
}

fn news_source_refresh(
    source_id: &str,
    source_name: &str,
    result: &Result<Vec<Value>, String>,
) -> NewsSourceRefresh {
    let (successful_requests, failed_requests, fetched_count, errors) = match result {
        Ok(items) => (1, 0, items.len(), Vec::new()),
        Err(error) => (0, 1, 0, vec![limit_chars(error, 160)]),
    };
    NewsSourceRefresh {
        source_id: source_id.to_owned(),
        source_name: source_name.to_owned(),
        successful_requests,
        failed_requests,
        fetched_count,
        errors,
    }
}

async fn enrich_cn_news_result(
    result: &mut NewsFetchResult,
    payload: &Value,
    cached: &[Value],
    codes: &[String],
    days: i64,
) {
    let codes = codes.iter().cloned().collect::<HashSet<_>>();
    let cutoff = cutoff_epoch_millis(days);
    result.items.extend(
        cached
            .iter()
            .filter(|item| item_epoch(item) >= cutoff && evidence_matches_codes(item, &codes))
            .cloned(),
    );
    result.items = dedupe_news_items(std::mem::take(&mut result.items));
    result
        .items
        .sort_by_key(|item| std::cmp::Reverse(item_epoch(item)));
    match article_summary::enrich(Some(payload), &mut result.items, cached).await {
        Ok(count) => {
            result.summary_count = count;
            result.notes.push(format!(
                "A 股原文摘要补全 {count} 条；尚未获取的摘要可再次更新重试。"
            ));
        }
        Err(error) => result.notes.push(format!(
            "A 股原文摘要暂未补全，可再次更新重试：{}",
            limit_chars(&error, 160)
        )),
    }
}

pub(crate) async fn api_news_rag_impl(
    app: tauri::AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let is_hk = match payload
        .get("market")
        .and_then(Value::as_str)
        .unwrap_or("cn")
    {
        "cn" => false,
        "hk" => true,
        market => return Err(format!("unsupported news market: {market}")),
    };
    let data = if is_hk {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("获取应用数据目录失败：{error}"))?;
        let cache = crate::hk_market::read_hk_market_cache(
            &crate::hk_market::hk_market_cache_path(&app_data),
        )?;
        let projection = crate::hk_research::project_hk_market_data(&cache)?;
        serde_json::to_value(projection).map_err(|error| error.to_string())?
    } else {
        cached_market_data(&app)?
    };
    let stock_by_code = stock_map(&data);
    let scope_codes = scope_codes(&payload, &stock_by_code);
    if scope_codes.is_empty() {
        return Ok(json!({
            "scope_codes": [],
            "relation_count": 0,
            "message_count": 0,
            "findings": [],
            "sentiment_groups": sentiment_groups(&[], "plain_news"),
            "notes": ["请输入目标股票代码后再分析上下游消息；不会再用当前筛选结果自动代替目标股票。"]
        }));
    }

    let stock_only = news_scope_mode(&payload) == "stock_only";
    let relations = if stock_only {
        Vec::new()
    } else {
        scope_chain_relations(&data, &scope_codes)
    };
    let related_codes = if stock_only {
        scope_codes.clone()
    } else {
        related_codes(&scope_codes, &relations)
    };
    let related_stocks = related_codes
        .iter()
        .filter_map(|code| stock_by_code.get(code).cloned())
        .collect::<Vec<_>>();
    let watchlist_stocks = payload
        .get("watchlist_stocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| related_stocks.clone());
    let include_public_sources = payload
        .get("include_public_sources")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let days = payload_u64(&payload, "days", 30, 1, 365) as i64;
    let max_items = payload_u64(&payload, "max_items", 24, 1, 100) as usize;
    let mobile_fast = payload
        .get("mobile_fast")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let include_us_market_brief = payload
        .get("include_us_market_brief")
        .and_then(Value::as_bool)
        .unwrap_or(!mobile_fast)
        && !mobile_fast
        && env_bool("GP_NEWS_ENABLE_US_MARKET_BRIEF", true);

    let cache_path = news_cache_path_for_market(&app, is_hk)?;
    let cache_market = if is_hk {
        crate::external_data::Market::HongKong
    } else {
        crate::external_data::Market::Global
    };
    let cached_news = read_news_cache_items_for_market(&cache_path, cache_market)?;
    let mut news_result = if is_hk {
        fetch_hk_news_items(&related_stocks, days, Some(&payload), &cached_news).await
    } else if mobile_fast {
        fetch_android_short_news_items(&related_stocks, &relations, days, Some(&payload)).await
    } else {
        fetch_news_items(
            &related_stocks,
            &relations,
            days,
            Some(&payload),
            Some(&watchlist_stocks),
            include_public_sources,
        )
        .await
    };
    if !is_hk {
        enrich_cn_news_result(
            &mut news_result,
            &payload,
            &cached_news,
            &related_codes,
            days,
        )
        .await;
    }
    let refresh_report = news_result.refresh_report();
    let us_market_brief = if include_us_market_brief {
        Some(fetch_us_market_brief().await)
    } else {
        None
    };
    let NewsFetchResult {
        items: fetched,
        notes: adapter_notes,
        ..
    } = news_result;
    let merged_cache = merge_into_news_cache_for_market(
        &cache_path,
        fetched,
        if is_hk {
            crate::external_data::Market::HongKong
        } else {
            crate::external_data::Market::Global
        },
    )?;
    let evidence = query_evidence(&merged_cache, &related_codes, days, max_items);

    let base_findings = if stock_only {
        build_stock_news_findings(&scope_codes, &evidence, &stock_by_code)
    } else {
        build_findings(&scope_codes, &relations, &evidence, &stock_by_code)
    };
    let (findings, llm_notes, analysis_mode) = if stock_only && !is_hk {
        (
            base_findings,
            vec!["\u{5df2}\u{6309}\u{76ee}\u{6807}\u{4e2a}\u{80a1}\u{672c}\u{8eab}\u{6d88}\u{606f}\u{5206}\u{7ec4}\u{5c55}\u{793a}\u{5229}\u{597d}/\u{5229}\u{7a7a}\u{ff1b}\u{4e0a}\u{4e0b}\u{6e38} RAG \u{9700}\u{8981}\u{65f6}\u{8bf7}\u{5355}\u{72ec}\u{4f7f}\u{7528}\u{540c}\u{6b65}\u{5305}\u{6216}\u{5173}\u{7cfb}\u{56fe}\u{5206}\u{6790}\u{3002}".to_string()],
            "plain_news".to_string(),
        )
    } else {
        apply_llm_analysis(
            payload.get("llm"),
            &scope_codes,
            &relations,
            &evidence,
            &stock_by_code,
            &base_findings,
            if is_hk { "hk" } else { "cn" },
        )
        .await
    };
    let mut notes = adapter_notes;
    notes.extend(llm_notes);
    if stock_only {
        notes.push("\u{5f53}\u{524d}\u{4e3a}\u{4e2a}\u{80a1}\u{6d88}\u{606f}\u{6a21}\u{5f0f}\u{ff1a}\u{53ea}\u{62c9}\u{53d6}\u{76ee}\u{6807}\u{80a1}\u{672c}\u{8eab}\u{6d88}\u{606f}\u{5e76}\u{5206}\u{7ec4}\u{5229}\u{597d}/\u{5229}\u{7a7a}\u{ff0c}\u{672a}\u{8ba1}\u{7b97}\u{4e0a}\u{4e0b}\u{6e38}\u{5173}\u{8054}\u{5f71}\u{54cd}\u{3002}".to_string());
        notes.push("\u{4e0a}\u{4e0b}\u{6e38} RAG \u{8bf7}\u{4f7f}\u{7528}\u{540c}\u{6b65}\u{5305}\u{3001}\u{5173}\u{7cfb}\u{56fe}\u{6216}\u{79bb}\u{7ebf} RAG \u{529f}\u{80fd}\u{5355}\u{72ec}\u{5206}\u{6790}\u{3002}".to_string());
    } else {
        notes.push("RAG \u{53ea}\u{5728}\u{5df2}\u{6709}\u{80a1}\u{7968}\u{5173}\u{7cfb}\u{56fe}\u{8303}\u{56f4}\u{5185}\u{5206}\u{6790}\u{6d88}\u{606f}\u{ff0c}\u{4e0d}\u{4ece}\u{65b0}\u{95fb}\u{81ea}\u{52a8}\u{53d1}\u{660e}\u{4e0a}\u{4e0b}\u{6e38}\u{5173}\u{7cfb}\u{3002}".to_string());
        if relations.is_empty() {
            notes.push("\u{5f53}\u{524d}\u{8303}\u{56f4}\u{6ca1}\u{6709}\u{4f9b}\u{5e94}\u{94fe}\u{3001}\u{5236}\u{9020}\u{94fe}\u{6216}\u{4e0a}\u{6e38}\u{6750}\u{6599}\u{5173}\u{7cfb}\u{ff0c}\u{7ed3}\u{679c}\u{4ec5}\u{4fdd}\u{7559}\u{53ef}\u{89e3}\u{91ca}\u{63d0}\u{793a}\u{3002}".to_string());
        }
    }
    notes.push(format!(
        "\u{6d88}\u{606f}\u{7f13}\u{5b58}\u{ff1a}{}\u{3002}",
        cache_path.display()
    ));
    if evidence.is_empty() {
        notes.push("当前时间窗口没有命中可用消息。".to_string());
    }

    let (user_notes, debug_notes) = split_news_notes(notes);
    Ok(json!({
        "scope_codes": scope_codes,
        "relation_count": relations.len(),
        "message_count": evidence.len(),
        "findings": findings,
        "sentiment_groups": sentiment_groups(&evidence, &analysis_mode),
        "us_market_brief": us_market_brief,
        "refresh": refresh_report,
        "notes": user_notes,
        "debug_notes": debug_notes
    }))
}

fn split_news_notes(notes: Vec<String>) -> (Vec<String>, Vec<String>) {
    let mut user_notes = Vec::new();
    let mut debug_notes = Vec::new();
    let mut seen_user = HashSet::new();
    let mut seen_debug = HashSet::new();
    for note in notes {
        let trimmed = note.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_debug_news_note(trimmed) {
            if seen_debug.insert(trimmed.to_string()) {
                debug_notes.push(trimmed.to_string());
            }
        } else if seen_user.insert(trimmed.to_string()) {
            user_notes.push(trimmed.to_string());
        }
    }
    (user_notes, debug_notes)
}

fn is_debug_news_note(note: &str) -> bool {
    note.starts_with("Android ")
        || note.starts_with("RAG 只在")
        || note.starts_with("当前范围没有供应链")
        || note.starts_with("当前为个股消息模式")
        || note.starts_with("上下游 RAG 请使用")
        || note.starts_with("未接入模型")
        || note.starts_with("没有可分析目标")
        || note.starts_with("消息缓存:")
        || note.contains("news-cache.json")
        || note.contains("GP_NEWS_ENABLE_TRADITIONAL_MEDIA")
}

fn stock_map(data: &Value) -> HashMap<String, Value> {
    let mut result = HashMap::new();
    if let Some(stocks) = data.get("stocks").and_then(Value::as_array) {
        for stock in stocks {
            if let Some(code) = stock
                .get("code")
                .and_then(Value::as_str)
                .and_then(normalize_stock_code)
            {
                result.insert(code, stock.clone());
            }
        }
    }
    result
}

fn news_scope_mode(payload: &Value) -> &'static str {
    match payload
        .get("scope_mode")
        .or_else(|| payload.get("mode"))
        .and_then(Value::as_str)
        .unwrap_or("")
    {
        "stock_only" | "single_stock" | "plain_news" => "stock_only",
        _ => "upstream",
    }
}

fn scope_codes(payload: &Value, stock_by_code: &HashMap<String, Value>) -> Vec<String> {
    let market = payload
        .get("market")
        .and_then(Value::as_str)
        .unwrap_or("cn");
    let mut raw_codes = Vec::new();
    if let Some(code) = payload.get("code").and_then(Value::as_str) {
        raw_codes.push(code.to_string());
    }
    if let Some(seed_codes) = payload.get("seed_codes").and_then(Value::as_array) {
        for code in seed_codes.iter().filter_map(Value::as_str) {
            raw_codes.push(code.to_string());
        }
    }

    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for raw in raw_codes {
        let Some(code) = normalize_news_scope_code(&raw, market) else {
            continue;
        };
        if !stock_by_code.contains_key(&code) || !seen.insert(code.clone()) {
            continue;
        }
        result.push(code);
        if result.len() >= 10 {
            break;
        }
    }
    result
}

fn normalize_news_scope_code(raw: &str, market: &str) -> Option<String> {
    if market == "hk" {
        let raw = raw.trim().to_ascii_uppercase();
        let digits = raw.strip_suffix(".HK").or_else(|| raw.strip_prefix("HK"))?;
        if digits.is_empty()
            || digits.len() > 5
            || !digits.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        return Some(format!("{digits:0>5}.HK"));
    }
    let code = normalize_stock_code(raw)?;
    (!code.ends_with(".HK")).then_some(code)
}

fn scope_chain_relations(data: &Value, scope_codes: &[String]) -> Vec<Value> {
    let scope = scope_codes.iter().cloned().collect::<HashSet<_>>();
    let mut relations = data
        .get("relations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|relation| {
            let source = relation
                .get("source_code")
                .and_then(Value::as_str)
                .and_then(normalize_stock_code)?;
            let target = relation
                .get("target_code")
                .and_then(Value::as_str)
                .and_then(normalize_stock_code)?;
            let relation_type = relation
                .get("relation_type")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !CHAIN_RELATION_TYPES.contains(&relation_type)
                || (!scope.contains(&source) && !scope.contains(&target))
            {
                return None;
            }
            let mut normalized = relation.as_object()?.clone();
            normalized.insert("source_code".to_string(), json!(source));
            normalized.insert("target_code".to_string(), json!(target));
            Some(Value::Object(normalized))
        })
        .collect::<Vec<_>>();
    relations.sort_by(|left, right| relation_weight(right).total_cmp(&relation_weight(left)));
    relations.truncate(30);
    relations
}

fn related_codes(scope_codes: &[String], relations: &[Value]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut codes = Vec::new();
    for code in scope_codes {
        if seen.insert(code.clone()) {
            codes.push(code.clone());
        }
    }
    for relation in relations {
        for key in ["source_code", "target_code"] {
            if let Some(code) = relation.get(key).and_then(Value::as_str) {
                if seen.insert(code.to_string()) {
                    codes.push(code.to_string());
                }
            }
        }
    }
    codes.sort();
    codes
}

async fn fetch_android_short_news_items(
    stocks: &[Value],
    relations: &[Value],
    days: i64,
    network_payload: Option<&Value>,
) -> NewsFetchResult {
    let client = match build_http_client_with_proxy(
        "Mozilla/5.0 GuXuanYou/0.3 android-news-short",
        Duration::from_secs(NEWS_ANDROID_TIMEOUT_SECS),
        network_payload,
    ) {
        Ok(client) => client,
        Err(error) => {
            return NewsFetchResult::failed_connection(format!(
                "Android news short HTTP client failed: {error}"
            ))
        }
    };
    let short_stocks = stocks.iter().take(1).cloned().collect::<Vec<_>>();
    let mut notes = Vec::new();
    let mut items = Vec::new();
    notes.push("Android short news source enabled: Eastmoney Guba, Eastmoney search, Sina stock news, THS F10.".to_string());

    // Four independent, additive sources — fetch them concurrently and merge in fixed order.
    let (guba_result, eastmoney_result, sina_result, ths_result) = futures::join!(
        fetch_guba_community(&client, &short_stocks, relations, days),
        fetch_eastmoney_stock_news(&client, &short_stocks, relations, days),
        fetch_sina_stock_news(&client, &short_stocks, relations, days),
        fetch_ths_stock_news(&client, &short_stocks, relations, days),
    );
    let sources = vec![
        news_source_refresh("eastmoney_guba", "东方财富股吧", &guba_result),
        news_source_refresh("eastmoney", "东方财富", &eastmoney_result),
        news_source_refresh("sina_finance", "新浪财经", &sina_result),
        news_source_refresh("ths_f10", "同花顺", &ths_result),
    ];
    match guba_result {
        Ok(guba_items) => {
            notes.push(format!(
                "Android short source Eastmoney Guba returned {} items.",
                guba_items.len()
            ));
            items.extend(guba_items);
        }
        Err(error) => notes.push(format!(
            "Android short source Eastmoney Guba failed: {}",
            limit_chars(&error, 160)
        )),
    }
    match eastmoney_result {
        Ok(news_items) => {
            notes.push(format!(
                "Android short source Eastmoney stock news returned {} items.",
                news_items.len()
            ));
            items.extend(news_items);
        }
        Err(error) => notes.push(format!(
            "Android short source Eastmoney stock news failed: {}",
            limit_chars(&error, 160)
        )),
    }
    match sina_result {
        Ok(news_items) => {
            notes.push(format!(
                "Android short source Sina stock news returned {} items.",
                news_items.len()
            ));
            items.extend(news_items);
        }
        Err(error) => notes.push(format!(
            "Android short source Sina stock news failed: {}",
            limit_chars(&error, 160)
        )),
    }
    match ths_result {
        Ok(news_items) => {
            notes.push(format!(
                "Android short source THS F10 returned {} items.",
                news_items.len()
            ));
            items.extend(news_items);
        }
        Err(error) => notes.push(format!(
            "Android short source THS F10 failed: {}",
            limit_chars(&error, 160)
        )),
    }

    NewsFetchResult {
        items: dedupe_news_items(items),
        notes,
        sources,
        summary_count: 0,
    }
}

async fn fetch_hk_news_items(
    stocks: &[Value],
    days: i64,
    network_payload: Option<&Value>,
    cached: &[Value],
) -> NewsFetchResult {
    let client = match build_http_client_with_proxy(
        "Mozilla/5.0 GuXuanYou/0.4 hk-news-rag",
        Duration::from_secs(NEWS_TIMEOUT_SECS),
        network_payload,
    ) {
        Ok(client) => client,
        Err(error) => {
            return NewsFetchResult::failed_connection(format!(
                "HK news HTTP client failed: {error}"
            ));
        }
    };
    let (sina, eastmoney) = futures::join!(
        fetch_sina_stock_news(&client, stocks, &[], days),
        fetch_eastmoney_stock_news(&client, stocks, &[], days),
    );
    let sources = vec![
        news_source_refresh("sina_hk", "新浪财经", &sina),
        news_source_refresh("eastmoney_hk", "东方财富", &eastmoney),
    ];
    let mut items = Vec::new();
    let mut notes = Vec::new();
    for (source, result) in [("Sina", sina), ("Eastmoney", eastmoney)] {
        match result {
            Ok(source_items) if source_items.is_empty() => {
                notes.push(format!("HK {source} news returned no usable items."));
            }
            Ok(source_items) => {
                notes.push(format!(
                    "HK {source} news returned {} usable items.",
                    source_items.len()
                ));
                items.extend(source_items);
            }
            Err(error) => notes.push(format!(
                "HK {source} news refresh failed; cached results remain available: {}",
                limit_chars(&error, 160)
            )),
        }
    }
    let codes = stocks
        .iter()
        .filter_map(|stock| {
            stock
                .get("code")
                .and_then(Value::as_str)
                .and_then(normalize_stock_code)
        })
        .collect::<HashSet<_>>();
    let cutoff = cutoff_epoch_millis(days);
    items.extend(
        cached
            .iter()
            .filter(|item| item_epoch(item) >= cutoff && evidence_matches_codes(item, &codes))
            .cloned(),
    );
    let mut items = dedupe_news_items(items);
    items.sort_by_key(|item| std::cmp::Reverse(item_epoch(item)));
    let mut summary_count = 0;
    match article_summary::enrich(network_payload, &mut items, cached).await {
        Ok(summaries) => {
            summary_count = summaries;
            notes.push(format!(
                "港股原文摘要补全 {summaries} 条；尚未获取的摘要可再次更新重试。"
            ));
        }
        Err(error) => notes.push(format!(
            "港股原文摘要暂未补全，可再次更新重试：{}",
            limit_chars(&error, 160)
        )),
    }
    NewsFetchResult {
        items,
        notes,
        sources,
        summary_count,
    }
}

async fn fetch_news_items(
    stocks: &[Value],
    relations: &[Value],
    days: i64,
    network_payload: Option<&Value>,
    watchlist_payload: Option<&Vec<Value>>,
    include_public_sources: bool,
) -> NewsFetchResult {
    let client = match build_http_client_with_proxy(
        "Mozilla/5.0 GuXuanYou/0.3 news-rag",
        Duration::from_secs(NEWS_TIMEOUT_SECS),
        network_payload,
    ) {
        Ok(client) => client,
        Err(error) => {
            return NewsFetchResult::failed_connection(format!("创建新闻 HTTP 客户端失败：{error}"))
        }
    };
    let mut notes = Vec::new();
    let mut items = Vec::new();

    let guba_enabled = env_bool("GP_NEWS_ENABLE_GUBA", true);
    let traditional_enabled = env_bool("GP_NEWS_ENABLE_TRADITIONAL_MEDIA", true);
    let sina_enabled = traditional_enabled && env_bool("GP_NEWS_ENABLE_SINA", true);
    let ths_enabled = traditional_enabled && env_bool("GP_NEWS_ENABLE_THS", true);
    let eastmoney_enabled =
        env_bool("GP_NEWS_ENABLE_EASTMONEY", true) || env_bool("GP_NEWS_ENABLE_AKSHARE", true);

    // Independent, additive sources — fetch every enabled one concurrently, process in fixed order.
    let (guba_result, sina_result, ths_result, eastmoney_result) = futures::join!(
        async {
            if guba_enabled {
                Some(fetch_guba_community(&client, stocks, relations, days).await)
            } else {
                None
            }
        },
        async {
            if sina_enabled {
                Some(fetch_sina_stock_news(&client, stocks, relations, days).await)
            } else {
                None
            }
        },
        async {
            if ths_enabled {
                Some(fetch_ths_stock_news(&client, stocks, relations, days).await)
            } else {
                None
            }
        },
        async {
            if eastmoney_enabled {
                Some(fetch_eastmoney_stock_news(&client, stocks, relations, days).await)
            } else {
                None
            }
        },
    );
    let mut sources = Vec::new();
    for (id, name, result) in [
        ("eastmoney_guba", "东方财富股吧", guba_result.as_ref()),
        ("sina_finance", "新浪财经", sina_result.as_ref()),
        ("ths_f10", "同花顺", ths_result.as_ref()),
        ("eastmoney", "东方财富", eastmoney_result.as_ref()),
    ] {
        if let Some(result) = result {
            sources.push(news_source_refresh(id, name, result));
        }
    }

    if let Some(result) = guba_result {
        match result {
            Ok(guba_items) => {
                if guba_items.is_empty() {
                    notes.push("已尝试东方财富股吧社区抓取，当前窗口未命中讨论。".to_string());
                } else {
                    notes.push(format!(
                        "已通过东方财富股吧抓取并缓存 {} 条社区讨论；社区内容仅作情绪/传闻信号。",
                        guba_items.len()
                    ));
                    items.extend(guba_items);
                }
            }
            Err(error) => notes.push(format!(
                "东方财富股吧社区抓取不可用，已继续使用其他消息源：{}",
                limit_chars(&error, 160)
            )),
        }
    } else {
        notes.push(
            "东方财富股吧社区抓取未启用；可设置 GP_NEWS_ENABLE_GUBA=true 后接入社区讨论。"
                .to_string(),
        );
    }

    if traditional_enabled {
        if let Some(result) = sina_result {
            match result {
                Ok(news_items) => {
                    if news_items.is_empty() {
                        notes.push("\u{5df2}\u{5c1d}\u{8bd5}\u{65b0}\u{6d6a}\u{8d22}\u{7ecf}\u{4e2a}\u{80a1}\u{8d44}\u{8baf}\u{6293}\u{53d6}\u{ff0c}\u{5f53}\u{524d}\u{7a97}\u{53e3}\u{672a}\u{547d}\u{4e2d}\u{6d88}\u{606f}\u{3002}".to_string());
                    } else {
                        notes.push(format!(
                            "\u{5df2}\u{901a}\u{8fc7}\u{65b0}\u{6d6a}\u{8d22}\u{7ecf}\u{4e2a}\u{80a1}\u{8d44}\u{8baf}\u{6293}\u{53d6}\u{5e76}\u{7f13}\u{5b58} {} \u{6761}\u{4f20}\u{7edf}\u{5a92}\u{4f53}\u{6d88}\u{606f}\u{3002}",
                            news_items.len()
                        ));
                        items.extend(news_items);
                    }
                }
                Err(error) => notes.push(format!(
                    "\u{65b0}\u{6d6a}\u{8d22}\u{7ecf}\u{4e2a}\u{80a1}\u{8d44}\u{8baf}\u{6293}\u{53d6}\u{4e0d}\u{53ef}\u{7528}\u{ff0c}\u{5df2}\u{7ee7}\u{7eed}\u{4f7f}\u{7528}\u{5176}\u{5b83}\u{6d88}\u{606f}\u{6e90}\u{ff1a}{}",
                    limit_chars(&error, 160)
                )),
            }
        }
        if let Some(result) = ths_result {
            match result {
                Ok(news_items) => {
                    if news_items.is_empty() {
                        notes.push("\u{5df2}\u{5c1d}\u{8bd5}\u{540c}\u{82b1}\u{987a} F10 \u{8d44}\u{8baf}\u{6293}\u{53d6}\u{ff0c}\u{5f53}\u{524d}\u{7a97}\u{53e3}\u{672a}\u{547d}\u{4e2d}\u{6d88}\u{606f}\u{3002}".to_string());
                    } else {
                        notes.push(format!(
                            "\u{5df2}\u{901a}\u{8fc7}\u{540c}\u{82b1}\u{987a} F10 \u{8d44}\u{8baf}\u{6293}\u{53d6}\u{5e76}\u{7f13}\u{5b58} {} \u{6761}\u{4f20}\u{7edf}\u{5a92}\u{4f53}\u{6d88}\u{606f}\u{3002}",
                            news_items.len()
                        ));
                        items.extend(news_items);
                    }
                }
                Err(error) => notes.push(format!(
                    "\u{540c}\u{82b1}\u{987a} F10 \u{8d44}\u{8baf}\u{6293}\u{53d6}\u{4e0d}\u{53ef}\u{7528}\u{ff0c}\u{5df2}\u{7ee7}\u{7eed}\u{4f7f}\u{7528}\u{5176}\u{5b83}\u{6d88}\u{606f}\u{6e90}\u{ff1a}{}",
                    limit_chars(&error, 160)
                )),
            }
        }
    } else {
        notes.push("\u{4f20}\u{7edf}\u{8d22}\u{7ecf}\u{5a92}\u{4f53}\u{6293}\u{53d6}\u{5df2}\u{5173}\u{95ed}\u{ff1b}\u{53ef}\u{8bbe}\u{7f6e} GP_NEWS_ENABLE_TRADITIONAL_MEDIA=true \u{540e}\u{91cd}\u{65b0}\u{542f}\u{7528}\u{3002}".to_string());
    }

    if let Some(result) = eastmoney_result {
        match result {
            Ok(news_items) => {
                if news_items.is_empty() {
                    notes.push("已尝试东方财富个股新闻接口抓取，当前窗口未命中消息。".to_string());
                } else {
                    notes.push(format!(
                        "已通过东方财富个股新闻接口抓取并缓存 {} 条消息。",
                        news_items.len()
                    ));
                    items.extend(news_items);
                }
            }
            Err(error) => notes.push(format!(
                "东方财富个股新闻抓取不可用，已继续使用缓存：{}",
                limit_chars(&error, 160)
            )),
        }
    } else {
        notes.push(
            "东方财富个股新闻抓取已关闭；可设置 GP_NEWS_ENABLE_EASTMONEY=true 后重新启用。"
                .to_string(),
        );
    }

    if include_public_sources {
        let policy_stocks = watchlist_payload
            .map(|items| items.as_slice())
            .filter(|items| !items.is_empty())
            .unwrap_or(stocks);
        let (policy_result, media_result) = futures::join!(
            fetch_public_policy_sources(&client, policy_stocks, days),
            fetch_public_media_sources(&client, policy_stocks, days),
        );
        let (policy_items, policy_errors, policy_successes) = policy_result;
        let (media_items, media_errors, media_successes) = media_result;
        sources.push(NewsSourceRefresh {
            source_id: "public_policy".to_owned(),
            source_name: "官方政策".to_owned(),
            successful_requests: policy_successes,
            failed_requests: policy_errors.len(),
            fetched_count: policy_items.len(),
            errors: policy_errors
                .iter()
                .map(|error| limit_chars(error, 160))
                .collect(),
        });
        sources.push(NewsSourceRefresh {
            source_id: "public_media".to_owned(),
            source_name: "财经媒体".to_owned(),
            successful_requests: media_successes,
            failed_requests: media_errors.len(),
            fetched_count: media_items.len(),
            errors: media_errors
                .iter()
                .map(|error| limit_chars(error, 160))
                .collect(),
        });
        if !policy_errors.is_empty() {
            notes.push(format!(
                "官方政策源部分不可用：{}",
                limit_chars(&policy_errors.join("；"), 300)
            ));
        }
        if !media_errors.is_empty() {
            notes.push(format!(
                "财经媒体源部分不可用：{}",
                limit_chars(&media_errors.join("；"), 300)
            ));
        }
        {
            notes.push(format!(
                "已尝试公开官方政策源，获取 {} 条政策消息。",
                policy_items.len()
            ));
            items.extend(policy_items);
        }
        {
            notes.push(format!(
                "已尝试公开财经媒体源，获取 {} 条媒体消息。",
                media_items.len()
            ));
            items.extend(media_items);
        }
    }

    NewsFetchResult {
        items: dedupe_news_items(items),
        notes,
        sources,
        summary_count: 0,
    }
}

async fn fetch_public_policy_sources(
    client: &reqwest::Client,
    watchlist: &[Value],
    days: i64,
) -> (Vec<Value>, Vec<String>, usize) {
    let urls = configured_urls_with_defaults(
        "GP_NEWS_POLICY_URLS",
        &[
            "https://www.gov.cn/zhengce/zhengceku/bmwj/home.htm",
            "https://www.ndrc.gov.cn/xwdt/xwfb/",
            "https://www.mof.gov.cn/zhengwuxinxi/zhengcefabu/",
            "https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html",
            "https://www.csrc.gov.cn/csrc/c100028/common_list.shtml",
        ],
    );
    fetch_public_sources(client, &urls, SOURCE_TIER_POLICY_OFFICIAL, watchlist, days).await
}

async fn fetch_public_media_sources(
    client: &reqwest::Client,
    watchlist: &[Value],
    days: i64,
) -> (Vec<Value>, Vec<String>, usize) {
    let urls = configured_urls_with_defaults(
        "GP_NEWS_MEDIA_URLS",
        &[
            "https://www.yicai.com/?mode=rss",
            "https://www.caixin.com/",
            "https://www.stcn.com/",
            "https://www.cnstock.com/",
            "https://www.cs.com.cn/",
        ],
    );
    fetch_public_sources(client, &urls, SOURCE_TIER_NEWS_MEDIA, watchlist, days).await
}

async fn fetch_public_sources(
    client: &reqwest::Client,
    urls: &[String],
    source_tier: &str,
    watchlist: &[Value],
    days: i64,
) -> (Vec<Value>, Vec<String>, usize) {
    let cutoff = cutoff_epoch_millis(days);
    let mut items = Vec::new();
    let mut errors = Vec::new();
    let mut successful_requests = 0;
    let max_items = env_usize("GP_NEWS_PUBLIC_MAX_ITEMS", 40, 1, 200);
    let valid_urls = urls
        .iter()
        .take(20)
        .filter_map(|url| match validate_public_source_url(url) {
            Ok(_) => Some(url),
            Err(error) => {
                errors.push(format!("{url}: {error}"));
                None
            }
        })
        .collect::<Vec<_>>();
    let results = futures::future::join_all(
        valid_urls
            .into_iter()
            .map(|url| async move { (url, http_get_text(client, url).await) }),
    )
    .await;
    for (url, body_result) in results {
        let body = match body_result {
            Ok(body) => body,
            Err(error) => {
                errors.push(format!("{url}: {}", limit_chars(&error, 160)));
                continue;
            }
        };
        let source_name = source_tier_name(url);
        successful_requests += 1;
        let parsed = if looks_like_feed(&body) || url.contains("mode=rss") {
            parse_public_feed(&body, &source_name, source_tier, max_items)
        } else {
            parse_public_html_list(&body, url, &source_name, source_tier, max_items)
        };
        for item in parsed {
            if published_item_epoch(&item).is_some_and(|published| published >= cutoff) {
                items.push(classify_policy_item(item, watchlist));
            }
        }
    }
    (dedupe_news_items(items), errors, successful_requests)
}

fn configured_urls_with_defaults(env_name: &str, defaults: &[&str]) -> Vec<String> {
    let configured = configured_urls(env_name);
    let mut urls = configured;
    urls.extend(defaults.iter().map(|value| (*value).to_string()));
    let mut seen = HashSet::new();
    urls.retain(|url| seen.insert(url.clone()));
    urls
}

fn validate_public_source_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "URL 格式不正确".to_string())?;
    if url.scheme() != "https" {
        return Err("只允许 HTTPS 来源".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("来源 URL 不能包含凭据".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "来源 URL 缺少主机名".to_string())?;
    if host.eq_ignore_ascii_case("localhost")
        || host.eq_ignore_ascii_case("localhost.localdomain")
        || host.ends_with(".local")
    {
        return Err("来源主机不允许使用本机或本地域名".to_string());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        let blocked = match ip {
            IpAddr::V4(ip) => {
                ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified()
            }
            IpAddr::V6(ip) => {
                ip.is_loopback()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
                    || ip.is_unspecified()
            }
        };
        if blocked {
            return Err("来源主机不允许使用内网地址".to_string());
        }
    }
    Ok(url)
}

fn source_tier_name(url: &str) -> String {
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "公开来源".to_string());
    match host.as_str() {
        "gov.cn" | "www.gov.cn" => "中国政府网".to_string(),
        "ndrc.gov.cn" | "www.ndrc.gov.cn" => "国家发展改革委".to_string(),
        "mof.gov.cn" | "www.mof.gov.cn" => "财政部".to_string(),
        "pbc.gov.cn" | "www.pbc.gov.cn" => "中国人民银行".to_string(),
        "csrc.gov.cn" | "www.csrc.gov.cn" => "中国证监会".to_string(),
        "yicai.com" | "www.yicai.com" => "第一财经".to_string(),
        "caixin.com" | "www.caixin.com" => "财新".to_string(),
        "stcn.com" | "www.stcn.com" => "证券时报".to_string(),
        "cnstock.com" | "www.cnstock.com" => "上海证券报".to_string(),
        "cs.com.cn" | "www.cs.com.cn" => "中国证券报".to_string(),
        _ => host,
    }
}

fn looks_like_feed(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("<rss") || lower.contains("<feed") || lower.contains("<channel")
}

fn parse_public_feed(body: &str, source_name: &str, source_tier: &str, limit: usize) -> Vec<Value> {
    let mut items = Vec::new();
    let lower = body.to_ascii_lowercase();
    let container = if lower.contains("<item") {
        "item"
    } else {
        "entry"
    };
    let open_tag = format!("<{container}");
    let close_tag = format!("</{container}>");
    let mut cursor = 0usize;
    while let Some(relative_start) = lower[cursor..].find(&open_tag) {
        let start = cursor + relative_start;
        let Some(relative_end) = lower[start..].find(&close_tag) else {
            break;
        };
        let end = start + relative_end + close_tag.len();
        let fragment = &body[start..end];
        let Some(title) = extract_tag_text(fragment, "title") else {
            cursor = end;
            continue;
        };
        let summary = extract_tag_text(fragment, "description")
            .or_else(|| extract_tag_text(fragment, "summary"))
            .unwrap_or_else(|| title.clone());
        let url = extract_tag_text(fragment, "link")
            .or_else(|| extract_tag_attribute(fragment, "link", "href"))
            .unwrap_or_default();
        let published_at = extract_tag_text(fragment, "pubdate")
            .or_else(|| extract_tag_text(fragment, "published"))
            .or_else(|| extract_tag_text(fragment, "updated"))
            .as_deref()
            .and_then(parse_public_source_time);
        items.push(classify_policy_item(
            json!({
                "title": title,
                "summary": summary,
                "source": source_name,
                "source_tier": source_tier,
                "published_at": published_at,
                "url": url.clone(),
                "stock_codes": [],
                "relation_types": [],
                "sentiment": "uncertain",
                "fetched_at_epoch_ms": epoch_millis()
            }),
            &[],
        ));
        cursor = end;
        if items.len() >= limit {
            break;
        }
    }
    items
}

fn extract_tag_attribute(fragment: &str, tag: &str, attribute: &str) -> Option<String> {
    let lower = fragment.to_ascii_lowercase();
    let marker = format!("<{tag}");
    let start = lower.find(&marker)?;
    let end = fragment[start..].find('>')? + start;
    extract_first_attr_value(&fragment[start..=end], attribute)
}

fn parse_public_html_list(
    body: &str,
    base_url: &str,
    source_name: &str,
    source_tier: &str,
    limit: usize,
) -> Vec<Value> {
    let document = Html::parse_document(body);
    let Ok(selector) = Selector::parse("a") else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for anchor in document.select(&selector) {
        let title = clean_html(&anchor.text().collect::<Vec<_>>().join(" "));
        if title.chars().count() < 6 || title.contains("首页") || title.contains("登录") {
            continue;
        }
        let Some(href) = anchor.value().attr("href") else {
            continue;
        };
        let Some(url) = absolute_public_url(base_url, href) else {
            continue;
        };
        if !url.starts_with("https://") {
            continue;
        }
        let timestamp_attribute = ["datetime", "data-time", "data-date"]
            .into_iter()
            .find_map(|attribute| anchor.value().attr(attribute));
        let published_at = match timestamp_attribute {
            Some(value) => parse_public_source_time(value),
            None => anchor
                .ancestors()
                .filter_map(ElementRef::wrap)
                .find_map(|element| {
                    let context = clean_html(&element.text().collect::<Vec<_>>().join(" "));
                    extract_sina_news_time(&context)
                })
                .as_deref()
                .and_then(parse_public_source_time),
        };
        let Some(published_at) = published_at else {
            continue;
        };
        items.push(classify_policy_item(
            json!({
                "title": title,
                "summary": title,
                "source": source_name,
                "source_tier": source_tier,
                "published_at": published_at,
                "url": url,
                "stock_codes": [],
                "relation_types": [],
                "sentiment": "uncertain",
                "fetched_at_epoch_ms": epoch_millis()
            }),
            &[],
        ));
        if items.len() >= limit {
            break;
        }
    }
    items
}

fn extract_tag_text(fragment: &str, tag: &str) -> Option<String> {
    let lower = fragment.to_ascii_lowercase();
    let open = format!("<{tag}");
    let start = lower.find(&open)?;
    let content_start = fragment[start..].find('>')? + start + 1;
    let close = format!("</{tag}>");
    let content_end = lower[content_start..].find(&close)? + content_start;
    let value = clean_html(&fragment[content_start..content_end])
        .trim()
        .to_string();
    (!value.is_empty()).then_some(value)
}

fn absolute_public_url(base_url: &str, href: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("javascript:") {
        return None;
    }
    let base = reqwest::Url::parse(base_url).ok()?;
    base.join(trimmed).ok().map(|url| url.to_string())
}

fn classify_policy_item(mut item: Value, watchlist: &[Value]) -> Value {
    let source_tier = normalize_public_source_tier(
        item.get("source_tier")
            .and_then(Value::as_str)
            .unwrap_or(SOURCE_TIER_NEWS),
    );
    let entities_text = item
        .get("entities")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();
    let text = format!(
        "{} {} {}",
        item.get("title").and_then(Value::as_str).unwrap_or(""),
        item.get("summary").and_then(Value::as_str).unwrap_or(""),
        entities_text
    );
    let normalized = text.to_ascii_lowercase();
    let mut mapped = Vec::new();
    let mut tags = Vec::new();
    let mut scope_type = "macro";

    for stock in watchlist {
        let Some(code) = stock
            .get("code")
            .and_then(Value::as_str)
            .and_then(normalize_stock_code)
        else {
            continue;
        };
        let name = stock.get("name").and_then(Value::as_str).unwrap_or("");
        let digits = code_digits(&code).unwrap_or_default();
        if (!name.is_empty() && text.contains(name)) || normalized.contains(&digits) {
            mapped.push(code);
        }
    }
    if !mapped.is_empty() {
        scope_type = "company";
        tags.push("公司".to_string());
    } else {
        for stock in watchlist {
            let Some(code) = stock
                .get("code")
                .and_then(Value::as_str)
                .and_then(normalize_stock_code)
            else {
                continue;
            };
            let industry = stock
                .get("industry")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if industry.len() >= 2 && text.contains(industry) {
                mapped.push(code);
                if !tags.iter().any(|tag| tag == industry) {
                    tags.push(industry.to_string());
                }
            }
        }
        if !mapped.is_empty() {
            scope_type = "industry";
        } else {
            for stock in watchlist {
                let Some(code) = stock
                    .get("code")
                    .and_then(Value::as_str)
                    .and_then(normalize_stock_code)
                else {
                    continue;
                };
                let regions = ["province", "region", "city"]
                    .into_iter()
                    .filter_map(|key| stock.get(key).and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|value| value.len() >= 2)
                    .collect::<Vec<_>>();
                if let Some(region) = regions.into_iter().find(|region| text.contains(region)) {
                    mapped.push(code);
                    if !tags.iter().any(|tag| tag == region) {
                        tags.push(region.to_string());
                    }
                }
            }
            if !mapped.is_empty() {
                scope_type = "region";
            }
        }
    }
    if scope_type == "macro" {
        mapped.extend(watchlist.iter().filter_map(|stock| {
            stock
                .get("code")
                .and_then(Value::as_str)
                .and_then(normalize_stock_code)
        }));
        tags.push("宏观".to_string());
    }
    mapped.sort();
    mapped.dedup();
    if let Some(object) = item.as_object_mut() {
        object.insert("source_tier".to_string(), json!(source_tier));
        object.insert("scope_type".to_string(), json!(scope_type));
        object.insert("scope_tags".to_string(), json!(tags));
        object.insert("mapped_stock_codes".to_string(), json!(mapped.clone()));
        if matches!(
            source_tier.as_str(),
            SOURCE_TIER_POLICY_OFFICIAL | SOURCE_TIER_NEWS_MEDIA
        ) && !mapped.is_empty()
        {
            object.insert("stock_codes".to_string(), json!(mapped));
        }
    }
    news_item(item)
}

fn normalize_public_source_tier(value: &str) -> String {
    match value.trim().to_ascii_lowercase().as_str() {
        "policy_official" | "official_policy" | "policy" => SOURCE_TIER_POLICY_OFFICIAL.to_string(),
        "news_media" | "media" | "traditional_media" => SOURCE_TIER_NEWS_MEDIA.to_string(),
        "filing" | "official" | "announcement" => "filing".to_string(),
        "financial" | "financial_snapshot" | "finance" => "financial_snapshot".to_string(),
        "research" | "research_report" | "report" => "research_report".to_string(),
        "community" | "social" => SOURCE_TIER_COMMUNITY.to_string(),
        _ => SOURCE_TIER_NEWS.to_string(),
    }
}

#[cfg(test)]
fn source_rank(value: &str) -> u8 {
    match normalize_public_source_tier(value).as_str() {
        SOURCE_TIER_POLICY_OFFICIAL => 7,
        "filing" => 6,
        "financial_snapshot" => 5,
        SOURCE_TIER_NEWS_MEDIA => 4,
        SOURCE_TIER_NEWS => 3,
        "research_report" => 2,
        SOURCE_TIER_COMMUNITY => 1,
        _ => 0,
    }
}

async fn fetch_us_market_brief() -> Value {
    let client = match build_http_client_with_proxy(
        "Mozilla/5.0 GuXuanYou/0.3 us-market-brief",
        Duration::from_secs(env_usize("GP_NEWS_US_MARKET_TIMEOUT_SECS", 5, 2, 15) as u64),
        None,
    ) {
        Ok(client) => client,
        Err(error) => {
            return unavailable_us_market_brief(format!("创建美股行情 HTTP 客户端失败：{error}"))
        }
    };
    match fetch_sina_us_market_brief(&client).await {
        Ok(brief) => brief,
        Err(error) => unavailable_us_market_brief(format!(
            "新浪财经全球指数暂不可用：{}",
            limit_chars(&error, 160)
        )),
    }
}

async fn fetch_sina_us_market_brief(client: &reqwest::Client) -> Result<Value, String> {
    let url = "https://hq.sinajs.cn/list=gb_dji,gb_ixic,gb_inx,gb_vix";
    let text = http_get_text_with_headers_timeout(
        client,
        url,
        "https://finance.sina.com.cn/",
        env_usize("GP_NEWS_US_MARKET_TIMEOUT_SECS", 5, 2, 15) as u64,
    )
    .await
    .map_err(|error| format!("Sina US market request failed: {error}"))?;
    parse_sina_us_market_brief(&text)
}

fn parse_sina_us_market_brief(text: &str) -> Result<Value, String> {
    let specs = [
        ("gb_dji", "DJI", "道琼斯"),
        ("gb_ixic", "IXIC", "纳斯达克"),
        ("gb_inx", "SPX", "标普500"),
        ("gb_vix", "VIX", "VIX"),
    ];
    let mut items = Vec::new();
    for (hq_key, symbol, fallback_name) in specs {
        let Some(raw) = extract_sina_hq_string(text, hq_key) else {
            continue;
        };
        if let Some(item) = parse_sina_us_index_item(&raw, symbol, fallback_name) {
            items.push(item);
        }
    }
    if items.is_empty() {
        return Err("Sina US market payload did not include usable indexes".to_string());
    }
    Ok(build_us_market_brief(items, "新浪财经全球指数", Vec::new()))
}

fn parse_sina_us_index_item(raw: &str, symbol: &str, fallback_name: &str) -> Option<Value> {
    let fields = raw.split(',').map(str::trim).collect::<Vec<_>>();
    if fields.len() < 4 || fields.first().copied().unwrap_or_default().is_empty() {
        return None;
    }
    let price = parse_f64_field(fields.get(1).copied())?;
    let change_percent = parse_f64_field(fields.get(2).copied()).unwrap_or(0.0) / 100.0;
    let change = parse_f64_field(fields.get(4).copied()).unwrap_or(price * change_percent);
    let as_of = fields
        .get(3)
        .copied()
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(current_iso_like);
    Some(json!({
        "symbol": symbol,
        "name": fields.first().copied().unwrap_or(fallback_name),
        "price": price,
        "change": change,
        "change_percent": change_percent,
        "as_of": as_of
    }))
}

fn build_us_market_brief(mut items: Vec<Value>, source: &str, notes: Vec<String>) -> Value {
    items.sort_by(|left, right| {
        us_market_sort_rank(left)
            .cmp(&us_market_sort_rank(right))
            .then_with(|| {
                left.get("symbol")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .cmp(right.get("symbol").and_then(Value::as_str).unwrap_or(""))
            })
    });
    let directional = items
        .iter()
        .filter(|item| item.get("symbol").and_then(Value::as_str) != Some("VIX"))
        .filter_map(|item| item.get("change_percent").and_then(Value::as_f64))
        .collect::<Vec<_>>();
    let average = if directional.is_empty() {
        0.0
    } else {
        directional.iter().sum::<f64>() / directional.len() as f64
    };
    let rising = directional.iter().filter(|value| **value > 0.001).count();
    let falling = directional.iter().filter(|value| **value < -0.001).count();
    let stance = us_market_stance(average, rising, falling);
    let as_of = items
        .iter()
        .filter_map(|item| item.get("as_of").and_then(Value::as_str))
        .max()
        .unwrap_or("")
        .to_string();
    json!({
        "status": "ok",
        "source": source,
        "stance": stance,
        "headline": us_market_headline(stance, average, rising, falling),
        "average_change_percent": average,
        "as_of": if as_of.is_empty() { current_iso_like() } else { as_of },
        "items": items,
        "notes": notes
    })
}

fn unavailable_us_market_brief(note: String) -> Value {
    json!({
        "status": "unavailable",
        "source": "新浪财经全球指数",
        "stance": "unavailable",
        "headline": "美股风向暂不可用",
        "average_change_percent": null,
        "as_of": current_iso_like(),
        "items": [],
        "notes": [note, "美股风向简报不使用 Yahoo 作为默认源，避免代理依赖；行情源失败不影响个股消息归类。"]
    })
}

fn us_market_sort_rank(item: &Value) -> usize {
    match item.get("symbol").and_then(Value::as_str).unwrap_or("") {
        "SPX" => 0,
        "IXIC" => 1,
        "DJI" => 2,
        "VIX" => 3,
        _ => 9,
    }
}
fn us_market_stance(average: f64, rising: usize, falling: usize) -> &'static str {
    if average >= 0.003 && rising >= 2 {
        "positive"
    } else if average <= -0.003 && falling >= 2 {
        "negative"
    } else if rising > 0 && falling > 0 {
        "mixed"
    } else {
        "neutral"
    }
}
fn us_market_headline(stance: &str, average: f64, rising: usize, falling: usize) -> String {
    let average_text = signed_percent_text(average);
    match stance {
        "positive" => format!("美股偏强：三大指数多数上涨，平均变动 {average_text}。"),
        "negative" => format!("美股偏弱：三大指数多数回落，平均变动 {average_text}。"),
        "mixed" => {
            format!("美股分化：上涨 {rising} 个、下跌 {falling} 个，平均变动 {average_text}。")
        }
        _ => format!("美股震荡：三大指数方向不强，平均变动 {average_text}。"),
    }
}
fn signed_percent_text(value: f64) -> String {
    let sign = if value > 0.0 { "+" } else { "" };
    format!("{sign}{:.2}%", value * 100.0)
}
fn extract_sina_hq_string(text: &str, hq_key: &str) -> Option<String> {
    let marker = format!("hq_str_{hq_key}=\"");
    let start = text.find(&marker)? + marker.len();
    let end = text[start..].find('"').map(|offset| start + offset)?;
    Some(text[start..end].to_string())
}
fn parse_f64_field(value: Option<&str>) -> Option<f64> {
    let cleaned = value?.trim().replace(',', "");
    if cleaned.is_empty() || cleaned == "--" {
        None
    } else {
        cleaned
            .parse::<f64>()
            .ok()
            .filter(|number| number.is_finite())
    }
}

async fn fetch_guba_community(
    client: &reqwest::Client,
    stocks: &[Value],
    relations: &[Value],
    days: i64,
) -> Result<Vec<Value>, String> {
    let mut items = Vec::new();
    let cutoff = cutoff_epoch_millis(days);
    let relation_map = relation_map(relations);
    let max_stocks = env_usize("GP_NEWS_GUBA_MAX_STOCKS", 6, 0, 50);
    let max_posts = env_usize("GP_NEWS_GUBA_MAX_POSTS", 5, 0, 50);
    for stock in stocks.iter().take(max_stocks) {
        let Some(code) = stock
            .get("code")
            .and_then(Value::as_str)
            .and_then(normalize_stock_code)
        else {
            continue;
        };
        let Some(digits) = code_digits(&code) else {
            continue;
        };
        let url = format!("https://guba.eastmoney.com/list,{digits}.html");
        let html = http_get_text(client, &url).await?;
        items.extend(parse_guba_article_list(
            &html,
            stock,
            &relation_map,
            cutoff,
            max_posts,
        ));
    }
    for url in configured_urls("GP_NEWS_GUBA_URLS") {
        let html = http_get_text(client, &url).await?;
        if let Some(item) = parse_guba_post_article(&html, &url, stocks, &relation_map, cutoff) {
            items.push(item);
        }
    }
    Ok(items)
}

async fn fetch_eastmoney_stock_news(
    client: &reqwest::Client,
    stocks: &[Value],
    relations: &[Value],
    days: i64,
) -> Result<Vec<Value>, String> {
    let mut items = Vec::new();
    let cutoff = cutoff_epoch_millis(days);
    let relation_map = relation_map(relations);
    for stock in stocks.iter().take(8) {
        let Some(code) = stock
            .get("code")
            .and_then(Value::as_str)
            .and_then(normalize_stock_code)
        else {
            continue;
        };
        let Some(digits) = code_digits(&code) else {
            continue;
        };
        let is_hk = code.ends_with(".HK");
        let keyword = if is_hk {
            format!("HK{digits}")
        } else {
            digits.clone()
        };
        let callback = format!("jQuery{}_{}", 3510179294063109245u64, epoch_millis());
        let param = json!({
            "uid": "", "keyword": keyword, "type": ["cmsArticleWebOld"], "client": "web", "clientType": "web", "clientVersion": "curr",
            "param": {"cmsArticleWebOld": {"searchScope": "default", "sort": "default", "pageIndex": 1, "pageSize": 10, "preTag": "<em>", "postTag": "</em>"}}
        }).to_string();
        let now = epoch_millis().to_string();
        let mut url = reqwest::Url::parse("https://search-api-web.eastmoney.com/search/jsonp")
            .map_err(|error| format!("Eastmoney news URL parse failed: {error}"))?;
        url.query_pairs_mut()
            .append_pair("cb", &callback)
            .append_pair("param", &param)
            .append_pair("_", &now);
        let referer = format!("https://so.eastmoney.com/news/s?keyword={keyword}");
        let text =
            http_get_stock_news_text(client, &code, url.as_str(), &referer, NEWS_TIMEOUT_SECS)
                .await
                .map_err(|error| format!("Eastmoney news request failed: {error}"))?;
        let data =
            parse_jsonp(&text).ok_or_else(|| "Eastmoney news JSONP parse failed".to_string())?;
        let rows = data
            .get("result")
            .and_then(|value| value.get("cmsArticleWebOld"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let source_url = format!("https://so.eastmoney.com/news/s?keyword={keyword}");
        items.extend(parse_eastmoney_news_rows(
            &rows,
            stock,
            &relation_map,
            cutoff,
            &source_url,
        ));
    }
    Ok(items)
}

fn parse_eastmoney_news_rows(
    rows: &[Value],
    stock: &Value,
    relation_map: &HashMap<String, Vec<String>>,
    cutoff: u128,
    source_url: &str,
) -> Vec<Value> {
    let Some(code) = stock
        .get("code")
        .and_then(Value::as_str)
        .and_then(normalize_stock_code)
    else {
        return Vec::new();
    };
    let is_hk = code.ends_with(".HK");
    let digits = code_digits(&code).unwrap_or_default();
    let industry = stock
        .get("industry")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(|value| vec![value.to_string()])
        .unwrap_or_default();
    let mut items = Vec::new();
    for row in rows.iter().take(10) {
        let title = clean_html(row.get("title").and_then(Value::as_str).unwrap_or(""));
        if title.is_empty() {
            continue;
        }
        let summary = clean_html(row.get("content").and_then(Value::as_str).unwrap_or(""));
        let raw_date = row.get("date").and_then(Value::as_str).unwrap_or("");
        let published_at = parse_news_time(raw_date);
        let Some(published_epoch) = parse_time_epoch_millis(raw_date) else {
            continue;
        };
        if published_epoch < cutoff {
            continue;
        }
        let article_code = row.get("code").and_then(Value::as_str).unwrap_or("");
        if is_hk {
            let title_and_summary = format!("{title} {summary}").to_ascii_lowercase();
            let digits_in_title = title_and_summary.contains(&digits);
            let name = stock.get("name").and_then(Value::as_str).unwrap_or("");
            if !digits_in_title
                && (name.trim().is_empty()
                    || !title_and_summary.contains(&name.to_ascii_lowercase()))
            {
                continue;
            }
        }
        let url = if article_code.trim().is_empty() {
            None
        } else {
            Some(format!(
                "http://finance.eastmoney.com/a/{article_code}.html"
            ))
        };
        let source_url = if is_hk {
            source_url.to_owned()
        } else {
            url.clone()
                .unwrap_or_else(|| format!("https://so.eastmoney.com/news/s?keyword={digits}"))
        };
        items.push(news_item(json!({
                "title": title,
                "summary": if summary.is_empty() { title.clone() } else { summary.clone() },
                "source": row.get("mediaName").and_then(Value::as_str).filter(|value| !value.trim().is_empty()).unwrap_or("东方财富个股新闻"),
                "source_id": if is_hk { "eastmoney_hk" } else { "eastmoney" },
                "source_tier": SOURCE_TIER_NEWS,
                "published_at": published_at,
                "published_at_epoch_ms": published_epoch,
                "url": url,
                "source_url": source_url,
                "stock_codes": [code.clone()],
                "industries": industry.clone(),
                "relation_types": relation_map.get(&code).cloned().unwrap_or_default(),
                "sentiment": infer_sentiment(&format!("{} {}", title, row.get("content").and_then(Value::as_str).unwrap_or(""))),
                "fetched_at_epoch_ms": epoch_millis()
            })));
    }
    items
}

async fn fetch_sina_stock_news(
    client: &reqwest::Client,
    stocks: &[Value],
    relations: &[Value],
    days: i64,
) -> Result<Vec<Value>, String> {
    let mut items = Vec::new();
    let cutoff = cutoff_epoch_millis(days);
    let relation_map = relation_map(relations);
    let max_stocks = env_usize("GP_NEWS_SINA_MAX_STOCKS", 8, 0, 50);
    let max_items = env_usize("GP_NEWS_SINA_MAX_ITEMS", 24, 0, 100);
    for stock in stocks.iter().take(max_stocks) {
        let Some(code) = stock
            .get("code")
            .and_then(Value::as_str)
            .and_then(normalize_stock_code)
        else {
            continue;
        };
        let Some(symbol) = sina_symbol(&code) else {
            continue;
        };
        let url = format!(
            "https://vip.stock.finance.sina.com.cn/corp/go.php/vCB_AllNewsStock/symbol/{symbol}.phtml"
        );
        let html = http_get_stock_news_text(client, &code, &url, "", NEWS_TIMEOUT_SECS).await?;
        items.extend(parse_sina_stock_news(
            &html,
            stock,
            &relation_map,
            cutoff,
            max_items,
            Some(&url),
        ));
    }
    Ok(items)
}

async fn fetch_ths_stock_news(
    client: &reqwest::Client,
    stocks: &[Value],
    relations: &[Value],
    days: i64,
) -> Result<Vec<Value>, String> {
    let mut items = Vec::new();
    let cutoff = cutoff_epoch_millis(days);
    let relation_map = relation_map(relations);
    let max_stocks = env_usize("GP_NEWS_THS_MAX_STOCKS", 8, 0, 50);
    let max_items = env_usize("GP_NEWS_THS_MAX_ITEMS", 40, 0, 160);
    for stock in stocks.iter().take(max_stocks) {
        let Some(code) = stock
            .get("code")
            .and_then(Value::as_str)
            .and_then(normalize_stock_code)
        else {
            continue;
        };
        let Some(digits) = code_digits(&code) else {
            continue;
        };
        let url = format!("https://basic.10jqka.com.cn/{digits}/news.html");
        let html = http_get_text(client, &url).await?;
        items.extend(parse_ths_linkage_news(
            &html,
            stock,
            &relation_map,
            cutoff,
            max_items,
        ));
    }
    Ok(items)
}

fn parse_sina_stock_news(
    html: &str,
    stock: &Value,
    relation_map: &HashMap<String, Vec<String>>,
    cutoff: u128,
    max_items: usize,
    source_url: Option<&str>,
) -> Vec<Value> {
    let Some(code) = stock
        .get("code")
        .and_then(Value::as_str)
        .and_then(normalize_stock_code)
    else {
        return Vec::new();
    };
    let industry = stock_industries(stock);
    let Some(start) = html
        .find("class=\"datelist\"")
        .or_else(|| html.find("class='datelist'"))
    else {
        return Vec::new();
    };
    let list_start = html[..start].rfind('<').unwrap_or(start);
    let list_end = html[list_start..]
        .find("</ul>")
        .map(|offset| list_start + offset)
        .unwrap_or(html.len());
    let list = &html[list_start..list_end];
    let mut items = Vec::new();
    for chunk in list.split("<br") {
        if items.len() >= max_items {
            break;
        }
        let Some(published_at) = extract_sina_news_time(chunk) else {
            continue;
        };
        let Some(published_epoch) = parse_time_epoch_millis(&published_at) else {
            continue;
        };
        if published_epoch < cutoff {
            continue;
        }
        let Some(url) = extract_first_attr_value(chunk, "href") else {
            continue;
        };
        let title = extract_link_text(chunk);
        if title.is_empty() {
            continue;
        }
        items.push(news_item(json!({
            "title": title,
            "summary": title.clone(),
            "source": SOURCE_SINA_FINANCE,
            "source_id": if code.ends_with(".HK") { "sina_hk" } else { "sina_finance" },
            "source_tier": SOURCE_TIER_NEWS,
            "published_at": published_at,
            "published_at_epoch_ms": published_epoch,
            "url": url,
            "source_url": source_url.unwrap_or(&url),
            "stock_codes": [code.clone()],
            "industries": industry.clone(),
            "relation_types": relation_map.get(&code).cloned().unwrap_or_default(),
            "sentiment": infer_sentiment(&title),
            "fetched_at_epoch_ms": epoch_millis()
        })));
    }
    items
}

fn parse_ths_linkage_news(
    html: &str,
    stock: &Value,
    relation_map: &HashMap<String, Vec<String>>,
    cutoff: u128,
    max_items: usize,
) -> Vec<Value> {
    let Some(code) = stock
        .get("code")
        .and_then(Value::as_str)
        .and_then(normalize_stock_code)
    else {
        return Vec::new();
    };
    let Some(digits) = code_digits(&code) else {
        return Vec::new();
    };
    let Some(raw) = extract_hidden_element_text(html, "linkagedata") else {
        return Vec::new();
    };
    let Ok(rows) = serde_json::from_str::<Vec<Value>>(&raw) else {
        return Vec::new();
    };
    let industry = stock_industries(stock);
    let mut items = Vec::new();
    for row in rows.into_iter().take(max_items) {
        let title = clean_html(row.get("title").and_then(Value::as_str).unwrap_or(""));
        if title.is_empty() {
            continue;
        }
        let stocks_field = row.get("stocks").and_then(Value::as_str).unwrap_or("");
        if !stocks_field.trim().is_empty() && !stocks_field.contains(&digits) {
            continue;
        }
        let published_epoch = row
            .get("ctime")
            .and_then(Value::as_u64)
            .map(|seconds| u128::from(seconds) * 1_000)
            .unwrap_or_else(epoch_millis);
        if published_epoch < cutoff {
            continue;
        }
        let published_at = row
            .get("ctime")
            .and_then(Value::as_u64)
            .map(epoch_seconds_to_news_time)
            .unwrap_or_else(current_iso_like);
        let source = row
            .get("source")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(SOURCE_THS_F10);
        let url = row
            .get("curl")
            .or_else(|| row.get("url"))
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("https://basic.10jqka.com.cn/{digits}/news.html"));
        let author = row
            .get("author")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("");
        let summary = if author.is_empty() {
            title.clone()
        } else {
            format!("{title} - {author}")
        };
        items.push(news_item(json!({
            "title": title,
            "summary": summary,
            "source": source,
            "source_tier": SOURCE_TIER_NEWS,
            "published_at": published_at,
            "published_at_epoch_ms": published_epoch,
            "url": url,
            "stock_codes": [code.clone()],
            "industries": industry.clone(),
            "relation_types": relation_map.get(&code).cloned().unwrap_or_default(),
            "sentiment": infer_sentiment(&summary),
            "fetched_at_epoch_ms": epoch_millis()
        })));
    }
    items
}

fn parse_guba_article_list(
    html: &str,
    stock: &Value,
    relation_map: &HashMap<String, Vec<String>>,
    cutoff: u128,
    max_posts: usize,
) -> Vec<Value> {
    let Some(raw) = extract_embedded_object(html, "article_list") else {
        return Vec::new();
    };
    let Ok(data) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let rows = data
        .get("re")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let fallback_code = stock
        .get("code")
        .and_then(Value::as_str)
        .and_then(normalize_stock_code);
    let industry = stock
        .get("industry")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut items = Vec::new();
    for row in rows.into_iter().take(max_posts) {
        let title = clean_html(row.get("post_title").and_then(Value::as_str).unwrap_or(""));
        if title.is_empty() {
            continue;
        }
        let published_at = parse_news_time(
            row.get("post_publish_time")
                .or_else(|| row.get("post_display_time"))
                .and_then(Value::as_str)
                .unwrap_or(""),
        );
        let published_epoch = parse_time_epoch_millis(&published_at).unwrap_or_else(epoch_millis);
        if published_epoch < cutoff {
            continue;
        }
        let Some(code) = row
            .get("stockbar_code")
            .and_then(Value::as_str)
            .and_then(normalize_stock_code)
            .or_else(|| fallback_code.clone())
        else {
            continue;
        };
        let post_id = row
            .get("post_id")
            .and_then(Value::as_i64)
            .map(|value| value.to_string())
            .or_else(|| {
                row.get("post_id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_default();
        let url = if post_id.trim().is_empty() {
            format!(
                "https://guba.eastmoney.com/list,{}.html",
                code_digits(&code).unwrap_or_default()
            )
        } else {
            format!(
                "https://guba.eastmoney.com/news,{},{post_id}.html",
                code_digits(&code).unwrap_or_default()
            )
        };
        items.push(news_item(json!({
            "title": title,
            "summary": guba_list_summary(&row, &title),
            "source": "东方财富股吧",
            "source_tier": SOURCE_TIER_COMMUNITY,
            "published_at": published_at,
            "published_at_epoch_ms": published_epoch,
            "url": url,
            "stock_codes": [code.clone()],
            "industries": if industry.is_empty() { Vec::<String>::new() } else { vec![industry.clone()] },
            "relation_types": relation_map.get(&code).cloned().unwrap_or_default(),
            "sentiment": infer_sentiment(&title),
            "fetched_at_epoch_ms": epoch_millis()
        })));
    }
    items
}

fn parse_guba_post_article(
    html: &str,
    url: &str,
    stocks: &[Value],
    relation_map: &HashMap<String, Vec<String>>,
    cutoff: u128,
) -> Option<Value> {
    let stock_by_code = stock_map(&json!({"stocks": stocks}));
    let data = extract_embedded_object(html, "post_article")
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}));
    let code = data
        .get("post_guba")
        .and_then(|value| value.get("stockbar_code"))
        .and_then(Value::as_str)
        .and_then(normalize_stock_code)
        .or_else(|| code_from_guba_url(url).and_then(|value| normalize_stock_code(&value)))?;
    let title_fallback = first_class_text(html, "newstitle");
    let title = clean_html(
        data.get("post_title")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(&title_fallback),
    );
    if title.is_empty() {
        return None;
    }
    let summary = clean_html(
        data.get("post_abstract")
            .or_else(|| data.get("post_content"))
            .and_then(Value::as_str)
            .unwrap_or(&title),
    );
    let time_fallback = first_class_text(html, "time");
    let published_at = parse_news_time(
        data.get("post_publish_time")
            .or_else(|| data.get("post_display_time"))
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(&time_fallback),
    );
    let published_epoch = parse_time_epoch_millis(&published_at).unwrap_or_else(epoch_millis);
    if published_epoch < cutoff {
        return None;
    }
    let industry = stock_by_code
        .get(&code)
        .and_then(|stock| stock.get("industry"))
        .and_then(Value::as_str)
        .map(|value| vec![value.to_string()])
        .unwrap_or_default();
    Some(news_item(json!({
        "title": title,
        "summary": if summary.is_empty() { title.clone() } else { summary.clone() },
        "source": "东方财富股吧",
        "source_tier": SOURCE_TIER_COMMUNITY,
        "published_at": published_at,
        "published_at_epoch_ms": published_epoch,
        "url": url,
        "stock_codes": [code.clone()],
        "industries": industry,
        "relation_types": relation_map.get(&code).cloned().unwrap_or_default(),
        "sentiment": infer_sentiment(&format!("{} {}", title, summary)),
        "fetched_at_epoch_ms": epoch_millis()
    })))
}

fn news_item(mut item: Value) -> Value {
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| news_key(&item));
    if let Some(object) = item.as_object_mut() {
        object.insert("id".to_string(), json!(id));
    }
    item
}

fn read_news_cache_items(path: &Path) -> Result<Vec<Value>, String> {
    read_news_cache_items_for_market(path, crate::external_data::Market::Global)
}

pub(crate) fn read_news_cache_items_for_market(
    path: &Path,
    market: crate::external_data::Market,
) -> Result<Vec<Value>, String> {
    let app_data = news_cache_app_data_dir(path)?;
    let database_path = crate::external_data::store_path(&app_data);
    if database_path.exists() {
        let mut store = crate::external_data::DataStore::open(&database_path)?;
        if path.exists() {
            let report = import_news_cache_for_market(&mut store, path, market)?;
            if !report.promoted {
                return read_news_cache_legacy(path);
            }
        }
        if store
            .latest_promoted_legacy_import(
                crate::external_data::DataDomain::News,
                market,
                &path.to_string_lossy(),
            )?
            .is_some()
        {
            return store
                .read_domain_records(crate::external_data::DataDomain::News, market)
                .map(|records| records.into_iter().map(|record| record.payload).collect());
        }
        let records = store.read_domain_records(crate::external_data::DataDomain::News, market)?;
        if !records.is_empty() {
            return Ok(records.into_iter().map(|record| record.payload).collect());
        }
    } else if path.exists() {
        let mut store = crate::external_data::DataStore::open(&database_path)?;
        if import_news_cache_for_market(&mut store, path, market)?.promoted {
            return store
                .read_domain_records(crate::external_data::DataDomain::News, market)
                .map(|records| records.into_iter().map(|record| record.payload).collect());
        }
    }
    read_news_cache_legacy(path)
}

fn read_news_cache_legacy(path: &Path) -> Result<Vec<Value>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let value = read_json_file(path)?;
    Ok(value
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn import_news_cache(
    store: &mut crate::external_data::DataStore,
    path: &Path,
) -> Result<crate::external_data::LegacyImportReport, String> {
    import_news_cache_for_market(store, path, crate::external_data::Market::Global)
}

fn import_news_cache_for_market(
    store: &mut crate::external_data::DataStore,
    path: &Path,
    market: crate::external_data::Market,
) -> Result<crate::external_data::LegacyImportReport, String> {
    crate::external_data::import_legacy_json(
        store,
        path,
        crate::external_data::DataDomain::News,
        market,
        |value, _, _| {
            Ok(news_items_to_external_records_for_market(
                value
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default(),
                market,
            ))
        },
    )
}

fn news_items_to_external_records(items: Vec<Value>) -> Vec<crate::external_data::StoredRecord> {
    news_items_to_external_records_for_market(items, crate::external_data::Market::Global)
}

fn news_items_to_external_records_for_market(
    items: Vec<Value>,
    market: crate::external_data::Market,
) -> Vec<crate::external_data::StoredRecord> {
    use crate::external_data::{DataDomain, StoredRecord};
    items
        .into_iter()
        .map(news_item)
        .map(|item| {
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| news_key(&item));
            let canonical_url_hash = canonical_news_url_hash(&item);
            let source = item
                .get("source")
                .and_then(Value::as_str)
                .filter(|source| !source.trim().is_empty())
                .unwrap_or("unknown_source")
                .to_string();
            let source_tier = item
                .get("source_tier")
                .and_then(Value::as_str)
                .unwrap_or(SOURCE_TIER_NEWS)
                .to_string();
            let fetched_at = item
                .get("fetched_at_epoch_ms")
                .and_then(Value::as_u64)
                .map(|time| time.to_string())
                .unwrap_or_else(|| epoch_millis().to_string());
            let published_at = item
                .get("published_at")
                .and_then(Value::as_str)
                .map(str::to_string);
            StoredRecord::new(
                DataDomain::News,
                market,
                canonical_url_hash
                    .as_ref()
                    .map(|hash| format!("url:{hash}"))
                    .unwrap_or_else(|| format!("item:{id}")),
                "item",
                source,
                source_tier,
                fetched_at,
                published_at.as_deref(),
                None,
                "unverified",
                canonical_url_hash
                    .map(|hash| vec![format!("canonical_url_sha256:{hash}")])
                    .unwrap_or_default(),
                item,
            )
        })
        .collect()
}

fn canonical_news_url_hash(item: &Value) -> Option<String> {
    let raw = item.get("url")?.as_str()?.trim();
    let mut url = reqwest::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.set_fragment(None);
    let mut query = url
        .query_pairs()
        .filter(|(key, _)| !key.to_ascii_lowercase().starts_with("utm_"))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect::<Vec<_>>();
    query.sort();
    if query.is_empty() {
        url.set_query(None);
    } else {
        url.query_pairs_mut().clear().extend_pairs(query);
    }
    Some(
        Sha256::digest(url.as_str().as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}

fn merge_into_news_cache(path: &Path, fetched: Vec<Value>) -> Result<Vec<Value>, String> {
    merge_into_news_cache_for_market(path, fetched, crate::external_data::Market::Global)
}

fn merge_into_news_cache_for_market(
    path: &Path,
    fetched: Vec<Value>,
    market: crate::external_data::Market,
) -> Result<Vec<Value>, String> {
    let cache_lock = NEWS_CACHE_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = cache_lock
        .lock()
        .map_err(|_| "消息缓存写入锁已损坏".to_string())?;
    let cached = read_news_cache_items_for_market(path, market)?;
    let merged = merge_news_items(cached, fetched);
    write_news_cache_items_for_market(path, &merged, market)?;
    Ok(merged)
}

fn write_news_cache_items(path: &Path, items: &[Value]) -> Result<(), String> {
    write_news_cache_items_for_market(path, items, crate::external_data::Market::Global)
}

fn write_news_cache_items_for_market(
    path: &Path,
    items: &[Value],
    market: crate::external_data::Market,
) -> Result<(), String> {
    let app_data = news_cache_app_data_dir(path)?;
    let database_path = crate::external_data::store_path(&app_data);
    let mut store = crate::external_data::DataStore::open(&database_path)?;
    if path.exists() && !import_news_cache_for_market(&mut store, path, market)?.promoted {
        return write_news_cache_legacy(path, items);
    }
    let records = news_items_to_external_records_for_market(items.to_vec(), market);
    store.replace_domain_batch(crate::external_data::DataDomain::News, market, &records)?;
    Ok(())
}

fn write_news_cache_legacy(path: &Path, items: &[Value]) -> Result<(), String> {
    let root = path
        .parent()
        .ok_or_else(|| "news cache path has no parent".to_string())?;
    fs::create_dir_all(root).map_err(|error| format!("创建消息缓存目录失败：{error}"))?;
    let payload =
        json!({"schema_version": 1, "updated_at_epoch_ms": epoch_millis(), "items": items});
    let bytes =
        serde_json::to_vec(&payload).map_err(|error| format!("序列化消息缓存失败：{error}"))?;
    crate::durability::atomic_write_json(path, &bytes)
}

fn news_cache_app_data_dir(path: &Path) -> Result<PathBuf, String> {
    let parent = path
        .parent()
        .ok_or_else(|| "news cache path has no parent".to_string())?;
    if parent.file_name().and_then(|name| name.to_str()) == Some("news") {
        return parent
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| "news cache path has no app data ancestor".to_string());
    }
    let file_stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| "news cache path has no file stem".to_string())?;
    Ok(parent.join(file_stem))
}

fn news_cache_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    news_cache_path_for_market(app, false)
}

fn news_cache_path_for_market(app: &tauri::AppHandle, is_hk: bool) -> Result<PathBuf, String> {
    let mut root = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("获取应用数据目录失败：{error}"))?;
    root.push("news");
    root.push(if is_hk {
        "news-cache-hk.json"
    } else {
        NEWS_CACHE_FILE
    });
    Ok(root)
}

fn merge_news_items(mut cached: Vec<Value>, fetched: Vec<Value>) -> Vec<Value> {
    cached.extend(fetched);
    let mut seen = HashMap::<String, usize>::new();
    let mut unique = Vec::<Value>::new();
    for item in cached {
        let key = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| news_key(&item));
        if let Some(index) = seen.get(&key) {
            article_summary::merge_fields(&mut unique[*index], &item);
        } else {
            seen.insert(key, unique.len());
            unique.push(news_item(item));
        }
    }
    unique.sort_by(|left, right| item_epoch(right).cmp(&item_epoch(left)));
    unique.truncate(NEWS_MAX_CACHE_ITEMS);
    unique
}

fn query_evidence(items: &[Value], codes: &[String], days: i64, limit: usize) -> Vec<Value> {
    let code_set = codes.iter().cloned().collect::<HashSet<_>>();
    let cutoff = cutoff_epoch_millis(days);
    let mut evidence = items
        .iter()
        .filter(|item| item_epoch(item) >= cutoff)
        .filter(|item| evidence_matches_codes(item, &code_set))
        .map(news_evidence)
        .collect::<Vec<_>>();
    evidence.sort_by(|left, right| item_epoch(right).cmp(&item_epoch(left)));
    dedupe_news_items(evidence)
        .into_iter()
        .take(limit)
        .collect()
}

fn evidence_matches_codes(item: &Value, code_set: &HashSet<String>) -> bool {
    ["stock_codes", "mapped_stock_codes"].iter().any(|key| {
        item.get(*key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|code| {
                normalize_stock_code(code)
                    .map(|normalized| code_set.contains(&normalized))
                    .unwrap_or(false)
            })
    })
}

fn news_evidence(item: &Value) -> Value {
    let classified_event_type = classify_event_type(item);
    let classified_event_confidence = event_confidence(item, classified_event_type);
    json!({
        "title": item.get("title").and_then(Value::as_str).unwrap_or(""),
        "summary": item.get("summary").and_then(Value::as_str),
        "source": item.get("source").and_then(Value::as_str).unwrap_or("未知来源"),
        "source_id": item.get("source_id").and_then(Value::as_str),
        "source_url": item.get("source_url").and_then(Value::as_str),
        "fetched_at_epoch_ms": item.get("fetched_at_epoch_ms").and_then(Value::as_u64),
        "source_tier": item.get("source_tier").and_then(Value::as_str).unwrap_or(SOURCE_TIER_NEWS),
        "published_at": item.get("published_at").and_then(Value::as_str),
        "url": item.get("url").and_then(Value::as_str),
        "stock_codes": string_array(item.get("stock_codes")),
        "mapped_stock_codes": string_array(item.get("mapped_stock_codes")),
        "relation_types": string_array(item.get("relation_types")),
        "scope_type": item.get("scope_type").and_then(Value::as_str),
        "scope_tags": string_array(item.get("scope_tags")),
        "sentiment": normalize_sentiment(item.get("sentiment").and_then(Value::as_str).unwrap_or("uncertain")),
        "event_type": classified_event_type,
        "event_confidence": classified_event_confidence,
    })
}

fn build_findings(
    scope_codes: &[String],
    relations: &[Value],
    evidence: &[Value],
    stock_by_code: &HashMap<String, Value>,
) -> Vec<Value> {
    let mut findings = Vec::new();
    for code in scope_codes.iter().take(8) {
        let stock_name = stock_by_code
            .get(code)
            .and_then(|stock| stock.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(code);
        let related = relations
            .iter()
            .filter(|relation| {
                relation_code(relation, "source_code") == Some(code.as_str())
                    || relation_code(relation, "target_code") == Some(code.as_str())
            })
            .cloned()
            .collect::<Vec<_>>();
        let direct = evidence
            .iter()
            .filter(|item| evidence_has_code(item, code))
            .cloned()
            .collect::<Vec<_>>();
        let neighbor_codes = related
            .iter()
            .filter_map(|relation| {
                let source = relation_code(relation, "source_code")?;
                let target = relation_code(relation, "target_code")?;
                Some(if source == code {
                    target.to_string()
                } else {
                    source.to_string()
                })
            })
            .collect::<HashSet<_>>();
        let neighbor = evidence
            .iter()
            .filter(|item| {
                neighbor_codes
                    .iter()
                    .any(|neighbor| evidence_has_code(item, neighbor))
            })
            .cloned()
            .collect::<Vec<_>>();
        let mut selected = direct;
        selected.extend(neighbor);
        selected = dedupe_news_items(selected).into_iter().take(5).collect();
        let direction = direction(&selected);
        let has_community = evidence_has_community(&selected);
        let (impact_chain, confidence) =
            assess_impact(code, stock_name, &related, stock_by_code, &selected);
        findings.push(json!({
            "target": format!("{stock_name}（{code}）"),
            "direction": direction,
            "confidence": confidence,
            "evidence_confidence": evidence_confidence(&selected),
            "impact_chain": impact_chain,
            "evidence": selected,
            "pending_checks": pending_checks(&direction, has_community),
        }));
    }
    findings
}

fn build_stock_news_findings(
    scope_codes: &[String],
    evidence: &[Value],
    stock_by_code: &HashMap<String, Value>,
) -> Vec<Value> {
    let mut findings = Vec::new();
    for code in scope_codes.iter().take(8) {
        let stock_name = stock_by_code
            .get(code)
            .and_then(|stock| stock.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(code);
        let selected = dedupe_news_items(
            evidence
                .iter()
                .filter(|item| evidence_has_code(item, code))
                .cloned()
                .collect(),
        )
        .into_iter()
        .take(8)
        .collect::<Vec<_>>();
        let direction = direction(&selected);
        let has_community = evidence_has_community(&selected);
        let impact_chain = match strongest_impact_event(&selected) {
            Some(event) => format!(
                "{stock_name} 出现{}消息，实际影响待核查。",
                event_label(event)
            ),
            None => format!("{stock_name} 的消息影响待核查，需补充可核验的事件证据。"),
        };
        findings.push(json!({
            "target": format!("{stock_name}（{code}）"),
            "direction": direction,
            "confidence": "低",
            "evidence_confidence": evidence_confidence(&selected),
            "impact_chain": impact_chain,
            "evidence": selected,
            "pending_checks": pending_checks(&direction, has_community),
        }));
    }
    findings
}

async fn apply_llm_analysis(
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
                redact_secret(&error)
            )],
            "plain_news".to_string(),
        ),
    }
}

struct LlmConfig {
    api_key: String,
    base_url: String,
    model: String,
    api_format: String,
    endpoint_mode: String,
    custom_user_agent: Option<String>,
    temperature: f64,
    timeout_seconds: u64,
    json_mode: bool,
    organization: Option<String>,
    project: Option<String>,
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
        "response_format": {"type": "json_object"}
    });
    let response = match post_llm_request(&client, &config, &request).await {
        Ok(value) => value,
        Err(first_error) => {
            if let Some(object) = request.as_object_mut() {
                object.remove("response_format");
            }
            post_llm_request(&client, &config, &request)
                .await
                .map_err(|second_error| {
                    format!(
                        "{first_error}; research answer retry without JSON mode failed: {second_error}"
                    )
                })?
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

fn resolve_llm_config(value: Option<&Value>) -> Option<LlmConfig> {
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
        .map_err(|error| format!("LLM request failed: {error}"))?;
    let status = response.status();
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("read LLM response failed: {error}"))?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if !status.is_success() {
        return Err(format!("LLM HTTP {status}: {}", limit_chars(&text, 300)));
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

fn adapt_news_llm_request(request: &Value, api_format: &str) -> Value {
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

fn news_llm_response_content<'a>(response: &'a Value, api_format: &str) -> Option<&'a str> {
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

fn news_llm_payload(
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

fn news_llm_system_prompt(market: &str) -> &'static str {
    if market == "hk" {
        "根据提供的港股事件证据提出待核查问题。仅输出待核查问题，不判断方向、置信度、影响链或事实结论。保持 .HK 代码，返回 JSON：{\"findings\":[{\"target\":\"与 rule_findings 中的 target 一致\",\"pending_checks\":[\"待核查问题\"]}]}。"
    } else {
        "根据提供的 A 股事件证据和关系边提出待核查问题。仅输出待核查问题，不判断方向、置信度、影响链或事实结论。保持证券代码，返回 JSON：{\"findings\":[{\"target\":\"与 rule_findings 中的 target 一致\",\"pending_checks\":[\"待核查问题\"]}]}。"
    }
}

fn merge_llm_findings(base_findings: &[Value], llm_result: &Value) -> Vec<Value> {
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

fn sentiment_groups(evidence: &[Value], mode: &str) -> Value {
    let mut positive = Vec::new();
    let mut negative = Vec::new();
    let mut mixed = Vec::new();
    let mut uncertain = Vec::new();
    for item in dedupe_news_items(evidence.to_vec()) {
        match item
            .get("sentiment")
            .and_then(Value::as_str)
            .unwrap_or("uncertain")
        {
            "positive" => positive.push(item),
            "negative" => negative.push(item),
            "mixed" => mixed.push(item),
            _ => uncertain.push(item),
        }
    }
    json!({"mode": if mode == "llm_analysis" { "llm_analysis" } else { "plain_news" }, "positive": positive, "negative": negative, "mixed": mixed, "uncertain": uncertain})
}
fn relation_map(relations: &[Value]) -> HashMap<String, Vec<String>> {
    let mut result: HashMap<String, HashSet<String>> = HashMap::new();
    for relation in relations {
        let relation_type = relation
            .get("relation_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if relation_type.is_empty() {
            continue;
        }
        for key in ["source_code", "target_code"] {
            if let Some(code) = relation.get(key).and_then(Value::as_str) {
                result
                    .entry(code.to_string())
                    .or_default()
                    .insert(relation_type.clone());
            }
        }
    }
    result
        .into_iter()
        .map(|(code, values)| {
            let mut values = values.into_iter().collect::<Vec<_>>();
            values.sort();
            (code, values)
        })
        .collect()
}
fn dedupe_news_items(items: Vec<Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for item in items {
        let key = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| news_key(&item));
        if seen.insert(key) {
            result.push(news_item(item));
        }
    }
    result
}
fn news_key(item: &Value) -> String {
    let raw = format!(
        "{}|{}|{}|{}",
        item.get("source").and_then(Value::as_str).unwrap_or(""),
        item.get("title").and_then(Value::as_str).unwrap_or(""),
        item.get("url").and_then(Value::as_str).unwrap_or(""),
        item.get("published_at")
            .and_then(Value::as_str)
            .unwrap_or("")
    );
    let digest = Sha256::digest(raw.as_bytes());
    digest
        .iter()
        .take(12)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
fn direction(evidence: &[Value]) -> String {
    let strongest_rank = evidence
        .iter()
        .filter(|item| is_direction_evidence(item))
        .map(event_confidence_rank)
        .max();
    let (mut positives, mut negatives, mut mixed) = (0, 0, 0);
    for item in evidence.iter().filter(|item| {
        is_direction_evidence(item) && Some(event_confidence_rank(item)) == strongest_rank
    }) {
        match item["sentiment"].as_str() {
            Some("positive") => positives += 1,
            Some("negative") => negatives += 1,
            Some("mixed") => mixed += 1,
            _ => {}
        }
    }
    if positives > negatives && positives >= mixed {
        "利好".to_string()
    } else if negatives > positives {
        "利空".to_string()
    } else if mixed > 0 {
        "中性".to_string()
    } else {
        "不确定".to_string()
    }
}

fn classify_event_type(item: &Value) -> &'static str {
    let text = format!(
        "{} {}",
        item.get("title").and_then(Value::as_str).unwrap_or(""),
        item.get("summary").and_then(Value::as_str).unwrap_or("")
    )
    .to_lowercase();

    if contains_event_terms(
        &text,
        &[
            "诉讼",
            "起诉",
            "被诉",
            "调查",
            "立案",
            "事故",
            "爆炸",
            "火灾",
            "召回",
            "债务违约",
            "合同违约",
            "发生违约",
            "违约",
            "风险事件",
            "风险暴露",
            "停牌",
            "risk incident",
            "lawsuit",
            "investigation",
            "accident",
            "debt default",
            "recall",
        ],
    ) {
        return "risk_incident";
    }
    if contains_event_terms(
        &text,
        &[
            "政策",
            "监管",
            "审批",
            "获批",
            "制裁",
            "处罚",
            "罚款",
            "违规",
            "监管处罚",
            "监管罚款",
            "监管问询",
            "监管警示",
            "风险警示",
            "许可",
            "牌照",
            "法规",
            "条例",
            "指引",
            "合规",
            "国务院",
            "证监会",
            "发改委",
            "财政部",
            "央行",
            "policy",
            "regulation",
            "sanction",
            "sanctions",
            "penalty",
            "approval",
            "license",
        ],
    ) {
        return "policy_regulation";
    }
    if contains_event_terms(
        &text,
        &[
            "订单",
            "合同",
            "合约",
            "中标",
            "签约",
            "签订",
            "客户验收",
            "验收",
            "交付",
            "采购",
            "合作协议",
            "customer order",
            "contract",
            "tender",
            "bid",
            "delivery",
            "acceptance",
        ],
    ) {
        return "order_contract";
    }
    if contains_event_terms(
        &text,
        &[
            "产能",
            "扩产",
            "投产",
            "复产",
            "减产",
            "停产",
            "生产",
            "库存",
            "产量",
            "产线",
            "开工",
            "产能利用率",
            "capacity",
            "production",
            "inventory",
            "output",
        ],
    ) {
        return "capacity_production";
    }
    if contains_event_terms(
        &text,
        &[
            "财报",
            "财务报表",
            "业绩",
            "营收",
            "收入",
            "利润",
            "净利",
            "净利润",
            "现金流",
            "毛利",
            "亏损",
            "盈利",
            "审计",
            "业绩预告",
            "业绩快报",
            "revenue",
            "profit",
            "earnings",
            "cash flow",
            "financial results",
        ],
    ) {
        return "financial_performance";
    }
    if contains_event_terms(
        &text,
        &[
            "增持",
            "减持",
            "回购",
            "分红",
            "股息",
            "并购",
            "收购",
            "重组",
            "定增",
            "配股",
            "发行股票",
            "发行股份",
            "发行债券",
            "首次公开发行",
            "拟上市",
            "申请上市",
            "挂牌上市",
            "正式上市",
            "股权转让",
            "buyback",
            "dividend",
            "merger",
            "acquisition",
            "ipo",
            "stake purchase",
        ],
    ) {
        return "corporate_action";
    }
    if contains_event_terms(
        &text,
        &[
            "看多",
            "看空",
            "市场情绪",
            "传闻",
            "热议",
            "涨停",
            "跌停",
            "股价上涨",
            "股价下跌",
            "指数上涨",
            "指数下跌",
            "涨幅",
            "跌幅",
            "资金流",
            "人气",
            "bullish",
            "bearish",
            "sentiment",
            "rumor",
            "share price",
            "stock price",
        ],
    ) {
        return "market_sentiment";
    }
    "unknown"
}

fn event_confidence(item: &Value, event_type: &str) -> &'static str {
    if event_type == "unknown" {
        return "低";
    }
    match normalize_public_source_tier(
        item.get("source_tier")
            .and_then(Value::as_str)
            .unwrap_or(SOURCE_TIER_NEWS),
    )
    .as_str()
    {
        SOURCE_TIER_POLICY_OFFICIAL | "filing" | "financial_snapshot" => "高",
        SOURCE_TIER_NEWS_MEDIA => "中",
        _ => "低",
    }
}

fn evidence_event_type(item: &Value) -> &str {
    item["event_type"]
        .as_str()
        .unwrap_or_else(|| classify_event_type(item))
}

fn is_impact_evidence(item: &Value) -> bool {
    !is_community_evidence(item)
        && matches!(
            evidence_event_type(item),
            "order_contract"
                | "capacity_production"
                | "financial_performance"
                | "policy_regulation"
                | "risk_incident"
                | "corporate_action"
        )
}

fn is_direction_evidence(item: &Value) -> bool {
    !is_community_evidence(item) && evidence_event_type(item) != "unknown"
}

fn finding_evidence(finding: &Value) -> &[Value] {
    finding["evidence"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn event_label(event: &str) -> &str {
    match event {
        "order_contract" => "订单或合同",
        "capacity_production" => "产能或生产",
        "financial_performance" => "财务或业绩",
        "policy_regulation" => "政策或监管",
        "risk_incident" => "风险事件",
        "corporate_action" => "公司行动",
        _ => "事件",
    }
}

fn strongest_impact_event(evidence: &[Value]) -> Option<&str> {
    evidence
        .iter()
        .filter(|item| is_impact_evidence(item))
        .max_by_key(|item| event_confidence_rank(item))
        .map(evidence_event_type)
}

fn event_confidence_rank(item: &Value) -> u8 {
    match event_confidence(item, evidence_event_type(item)) {
        "高" => 3,
        "中" => 2,
        _ => 1,
    }
}

fn evidence_confidence(evidence: &[Value]) -> &'static str {
    match evidence.iter().map(event_confidence_rank).max() {
        Some(3) => "高",
        Some(2) => "中",
        _ => "低",
    }
}

fn assess_impact(
    code: &str,
    stock_name: &str,
    relations: &[Value],
    stock_by_code: &HashMap<String, Value>,
    evidence: &[Value],
) -> (String, &'static str) {
    if !evidence.iter().any(is_impact_evidence) {
        return (
            format!("{stock_name} 的消息影响待核查，需补充可核验的事件证据。"),
            "低",
        );
    }
    if relations.is_empty() {
        return (
            format!("{stock_name} 暂无已建模上下游关系，不能从消息推出产业链影响。"),
            "低",
        );
    }
    let strongest = relations
        .iter()
        .filter_map(|relation| {
            let neighbor = relation_neighbor(relation, code)?;
            let event = evidence
                .iter()
                .filter(|item| is_impact_evidence(item) && evidence_has_code(item, neighbor))
                .max_by_key(|item| event_confidence_rank(item))?;
            Some((relation, neighbor, event))
        })
        .max_by(
            |(left_relation, _, left_event), (right_relation, _, right_event)| {
                event_confidence_rank(left_event)
                    .cmp(&event_confidence_rank(right_event))
                    .then_with(|| {
                        relation_weight(left_relation).total_cmp(&relation_weight(right_relation))
                    })
            },
        );
    let Some((relation, other_code, event)) = strongest else {
        return (
            format!("{stock_name} 的关联公司缺少可核验事件，产业链传导待核查。"),
            "低",
        );
    };
    let corroborating = evidence.iter().filter(|item| {
        is_impact_evidence(item)
            && evidence_has_code(item, other_code)
            && event_confidence_rank(item) >= 2
    });
    let confidence = if relation_weight(relation) >= 0.6 && corroborating.take(3).count() == 3 {
        "中"
    } else {
        "低"
    };
    let other_name = stock_by_code
        .get(other_code)
        .and_then(|stock| stock.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(other_code);
    let chain = format!(
        "{other_name} 出现{}消息，与{stock_name}存在{}关系，实际传导待核查。",
        event_label(evidence_event_type(event)),
        relation_type_label(
            relation
                .get("relation_type")
                .and_then(Value::as_str)
                .unwrap_or("")
        ),
    );
    (chain, confidence)
}
fn pending_checks(direction: &str, has_community: bool) -> Vec<String> {
    let mut checks = vec![
        "核验公告和财报是否支持该消息影响。".to_string(),
        "结合日线趋势、成交量和估值变化复查。".to_string(),
    ];
    if has_community {
        checks.push(
            "社区讨论仅作市场情绪、风险传闻或待核查线索，需用官方披露或交易数据二次验证。"
                .to_string(),
        );
    }
    if matches!(direction, "利好" | "中性") {
        checks.push("关注订单兑现、价格传导和毛利率变化。".to_string());
    }
    if matches!(direction, "利空" | "中性") {
        checks.push("关注成本压力、库存和需求下滑风险。".to_string());
    }
    checks
}
fn infer_sentiment(text: &str) -> &'static str {
    let lowered = text.to_lowercase();
    if contains_any(
        &lowered,
        &[
            "下滑",
            "亏损",
            "风险",
            "承压",
            "下降",
            "减产",
            "调查",
            "破发",
            "放弃申购",
            "看空",
            "下跌",
            "违约",
            "处罚",
        ],
    ) {
        "negative"
    } else if contains_any(
        &lowered,
        &[
            "增长", "改善", "突破", "订单", "中标", "扩产", "景气", "利好", "看多", "上涨", "企稳",
            "增持", "合作",
        ],
    ) {
        "positive"
    } else if contains_any(&lowered, &["成本", "涨价", "波动", "分歧"]) {
        "mixed"
    } else {
        "uncertain"
    }
}
fn normalize_sentiment(value: &str) -> &'static str {
    match value {
        "positive" => "positive",
        "negative" => "negative",
        "mixed" => "mixed",
        _ => "uncertain",
    }
}
fn relation_type_label(value: &str) -> &str {
    match value {
        "supply_chain" => "供应链",
        "manufacturing_chain" => "制造链",
        "upstream_material" => "上游材料",
        _ => value,
    }
}
fn relation_weight(relation: &Value) -> f64 {
    relation
        .get("weight")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(0.0)
}
fn relation_code<'a>(relation: &'a Value, key: &str) -> Option<&'a str> {
    relation.get(key).and_then(Value::as_str)
}
fn relation_neighbor<'a>(relation: &'a Value, code: &str) -> Option<&'a str> {
    let source = relation_code(relation, "source_code")?;
    let target = relation_code(relation, "target_code")?;
    if source == code && target != code {
        Some(target)
    } else if target == code && source != code {
        Some(source)
    } else {
        None
    }
}
fn evidence_has_code(item: &Value, code: &str) -> bool {
    item.get("stock_codes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|item_code| normalize_stock_code(item_code).as_deref() == Some(code))
}
fn evidence_has_community(items: &[Value]) -> bool {
    items.iter().any(is_community_evidence)
}
fn is_community_evidence(item: &Value) -> bool {
    item["source_tier"].as_str().is_some_and(|tier| {
        [SOURCE_TIER_COMMUNITY, "social"]
            .iter()
            .any(|label| tier.trim().eq_ignore_ascii_case(label))
    })
}
fn item_epoch(item: &Value) -> u128 {
    item.get("published_at_epoch_ms")
        .and_then(Value::as_u64)
        .map(u128::from)
        .or_else(|| {
            item.get("published_at")
                .and_then(Value::as_str)
                .and_then(parse_time_epoch_millis)
        })
        .or_else(|| {
            item.get("fetched_at_epoch_ms")
                .and_then(Value::as_u64)
                .map(u128::from)
        })
        .unwrap_or_default()
}
fn published_item_epoch(item: &Value) -> Option<u128> {
    item.get("published_at_epoch_ms")
        .and_then(Value::as_u64)
        .map(u128::from)
        .or_else(|| {
            item.get("published_at")
                .and_then(Value::as_str)
                .and_then(parse_published_time_epoch_millis)
        })
}
fn cutoff_epoch_millis(days: i64) -> u128 {
    epoch_millis().saturating_sub(days.max(1) as u128 * 24 * 60 * 60 * 1_000)
}
fn parse_time_epoch_millis(value: &str) -> Option<u128> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let date_part = trimmed.get(0..10)?;
    let year = date_part.get(0..4)?.parse::<i32>().ok()?;
    let month = date_part.get(5..7)?.parse::<u32>().ok()?;
    let day = date_part.get(8..10)?.parse::<u32>().ok()?;
    let time = trimmed.get(11..19).unwrap_or("00:00:00");
    let hour = time
        .get(0..2)
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(0);
    let minute = time
        .get(3..5)
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(0);
    let second = time
        .get(6..8)
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(0);
    let days = days_from_civil(year, month, day)?;
    let seconds =
        days as i128 * 86_400 + hour as i128 * 3_600 + minute as i128 * 60 + second as i128;
    if seconds < 0 {
        None
    } else {
        Some(seconds as u128 * 1_000)
    }
}
fn parse_public_source_time(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let normalized =
        if trimmed.as_bytes().get(4) == Some(&b'/') && trimmed.as_bytes().get(7) == Some(&b'/') {
            trimmed.replace('/', "-")
        } else {
            trimmed.to_string()
        };
    parse_published_time_epoch_millis(&normalized)?;
    let published_at = if trimmed.len() == 10 && trimmed.as_bytes().get(4) == Some(&b'-') {
        format!("{normalized} 00:00:00")
    } else {
        normalized
    };
    Some(published_at)
}
fn parse_published_time_epoch_millis(value: &str) -> Option<u128> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc2822(trimmed) {
        let timestamp_millis = parsed.timestamp_millis();
        if timestamp_millis >= 0 {
            return Some(timestamp_millis as u128);
        }
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        let timestamp_millis = parsed.timestamp_millis();
        if timestamp_millis >= 0 {
            return Some(timestamp_millis as u128);
        }
    }
    for format in ["%Y-%m-%d %H:%M:%S%:z", "%Y-%m-%d %H:%M:%S%.f%:z"] {
        if let Ok(parsed) = chrono::DateTime::parse_from_str(trimmed, format) {
            let timestamp_millis = parsed.timestamp_millis();
            if timestamp_millis >= 0 {
                return Some(timestamp_millis as u128);
            }
        }
    }
    if trimmed.len() == 10 {
        return parse_strict_iso_published_time(trimmed, "00:00:00");
    }
    if trimmed.len() == 19 && trimmed.as_bytes().get(10) == Some(&b' ') {
        return parse_strict_iso_published_time(trimmed.get(0..10)?, trimmed.get(11..19)?);
    }
    None
}
fn parse_strict_iso_published_time(date_part: &str, time: &str) -> Option<u128> {
    if date_part.len() != 10
        || time.len() != 8
        || date_part.as_bytes().get(4) != Some(&b'-')
        || date_part.as_bytes().get(7) != Some(&b'-')
        || time.as_bytes().get(2) != Some(&b':')
        || time.as_bytes().get(5) != Some(&b':')
    {
        return None;
    }
    let year = date_part.get(0..4)?.parse::<i32>().ok()?;
    let month = date_part.get(5..7)?.parse::<u32>().ok()?;
    let day = date_part.get(8..10)?.parse::<u32>().ok()?;
    let hour = time.get(0..2)?.parse::<u32>().ok()?;
    let minute = time.get(3..5)?.parse::<u32>().ok()?;
    let second = time.get(6..8)?.parse::<u32>().ok()?;
    let leap_year = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap_year => 29,
        2 => 28,
        _ => return None,
    };
    if day == 0 || day > days_in_month || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day)?;
    let seconds =
        days as i128 * 86_400 + hour as i128 * 3_600 + minute as i128 * 60 + second as i128;
    if seconds < 0 {
        None
    } else {
        Some(seconds as u128 * 1_000)
    }
}
fn days_from_civil(year: i32, month: u32, day: u32) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i32 + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day as i32 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146097 + doe - 719468) as i64)
}
fn parse_news_time(value: &str) -> String {
    let raw = value.trim();
    if raw.is_empty() {
        return current_iso_like();
    }
    if raw.contains('T') {
        return raw.to_string();
    }
    if raw.len() >= 19 && raw.as_bytes().get(4) == Some(&b'-') {
        return raw[..19].to_string();
    }
    if raw.len() >= 10 && raw.as_bytes().get(4) == Some(&b'-') {
        return format!("{} 00:00:00", &raw[..10]);
    }
    if raw.len() >= 10 && raw.as_bytes().get(4) == Some(&b'/') {
        return raw.replace('/', "-");
    }
    raw.to_string()
}
fn current_iso_like() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    format!("{seconds}")
}
async fn http_get_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    http_get_text_with_headers_timeout(client, url, "", NEWS_TIMEOUT_SECS).await
}
async fn http_get_stock_news_text(
    client: &reqwest::Client,
    code: &str,
    url: &str,
    referer: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    stock_news_text_with_legacy(
        client,
        code,
        url,
        referer,
        timeout_secs,
        http_get_text_with_headers_timeout(client, url, referer, timeout_secs),
    )
    .await
}

async fn stock_news_text_with_legacy<L>(
    client: &reqwest::Client,
    code: &str,
    url: &str,
    referer: &str,
    timeout_secs: u64,
    legacy: L,
) -> Result<String, String>
where
    L: std::future::Future<Output = Result<String, String>>,
{
    // The legacy Windows transport has its own proxy policy. Only poll it for
    // mainland stocks; HK indexes must use the same selected client as articles.
    if !code.ends_with(".HK") {
        return legacy.await;
    }
    let mut request = client
        .get(url)
        .header("User-Agent", "Mozilla/5.0 GuXuanYou/0.3 news-rag")
        .timeout(Duration::from_secs(timeout_secs));
    if !referer.trim().is_empty() {
        request = request.header("Referer", referer);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("GET {url} failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("GET {url} HTTP {}", response.status()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut bytes = Vec::new();
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|error| format!("GET {url} body read failed: {error}"))?;
        if chunk.len() > NEWS_MAX_STOCK_BODY_BYTES.saturating_sub(bytes.len()) {
            return Err(format!("GET {url} body exceeds size limit"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(decode_news_http_text(&bytes, content_type.as_deref()))
}

async fn http_get_text_with_headers_timeout(
    client: &reqwest::Client,
    url: &str,
    referer: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    let user_agent = "Mozilla/5.0 GuXuanYou/0.3 news-rag";
    match powershell_http_get_response_with_headers(url, timeout_secs, user_agent, referer) {
        Ok(response) => {
            return Ok(decode_news_http_text(
                &response.body,
                response.content_type.as_deref(),
            ));
        }
        Err(powershell_error) => {
            let mut request = client.get(url).header("User-Agent", user_agent);
            if !referer.trim().is_empty() {
                request = request.header("Referer", referer);
            }
            let response = request.send().await.map_err(|error| {
                format!(
                    "PowerShell HTTP fallback failed: {}; reqwest GET {url} failed: {error}",
                    limit_chars(&powershell_error, 180)
                )
            })?;
            if !response.status().is_success() {
                return Err(format!(
                    "PowerShell HTTP fallback failed: {}; reqwest GET {url} HTTP {}",
                    limit_chars(&powershell_error, 180),
                    response.status()
                ));
            }
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let bytes = crate::network::http::read_public_response_bytes(response)
                .await
                .map_err(|error| format!("GET {url} body read failed: {error}"))?;
            Ok(decode_news_http_text(&bytes, content_type.as_deref()))
        }
    }
}
fn decode_http_text(bytes: &[u8]) -> String {
    decode_news_http_text(bytes, None)
}

fn decode_news_http_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let has_declared_charset = content_type.is_some_and(|content_type| {
        content_type.split(';').any(|parameter| {
            parameter.split_once('=').is_some_and(|(name, value)| {
                name.trim().eq_ignore_ascii_case("charset") && !value.trim().is_empty()
            })
        })
    });
    if has_declared_charset {
        return crate::network::http::decode_http_text(bytes, content_type);
    }

    let (utf8, _, had_errors) = encoding_rs::UTF_8.decode(bytes);
    if had_errors {
        let (gbk, _, _) = encoding_rs::GBK.decode(bytes);
        gbk.into_owned()
    } else {
        utf8.into_owned()
    }
}
fn parse_jsonp(text: &str) -> Option<Value> {
    let start = text.find('(')? + 1;
    let end = text.rfind(')')?;
    serde_json::from_str(text.get(start..end)?.trim()).ok()
}
fn parse_json_response(content: &str) -> Result<Value, String> {
    serde_json::from_str(content).or_else(|_| {
        let start = content
            .find('{')
            .ok_or_else(|| "LLM response does not contain JSON object".to_string())?;
        let end = content
            .rfind('}')
            .ok_or_else(|| "LLM response does not contain complete JSON object".to_string())?;
        serde_json::from_str(&content[start..=end])
            .map_err(|error| format!("parse embedded LLM JSON failed: {error}"))
    })
}
fn extract_embedded_object(html: &str, var_name: &str) -> Option<String> {
    let marker = format!("var {var_name}");
    let marker_pos = html.find(&marker)?;
    let start = html[marker_pos..].find('{')? + marker_pos;
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for (offset, ch) in html[start..].char_indices() {
        if let Some(active_quote) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == active_quote {
                quote = None;
            }
            continue;
        }
        match ch {
            '\'' | '"' => quote = Some(ch),
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(html[start..start + offset + ch.len_utf8()].to_string());
                }
            }
            _ => {}
        }
    }
    None
}
fn first_class_text(html: &str, class_name: &str) -> String {
    let marker = format!("class=\"{class_name}\"");
    let Some(pos) = html.find(&marker) else {
        return String::new();
    };
    let Some(start) = html[pos..].find('>').map(|offset| pos + offset + 1) else {
        return String::new();
    };
    let end = html[start..]
        .find('<')
        .map(|offset| start + offset)
        .unwrap_or(html.len());
    clean_html(&html[start..end])
}
fn clean_html(value: &str) -> String {
    let mut output = String::new();
    let mut in_tag = false;
    for ch in value.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => output.push(ch),
            _ => {}
        }
    }
    output
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace('\u{3000}', "")
        .replace("\r\n", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn guba_list_summary(row: &Value, title: &str) -> String {
    let mut parts = vec![title.to_string()];
    if let Some(author) = row
        .get("user_nickname")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        parts.push(format!("作者：{author}"));
    }
    if let Some(comments) = row.get("post_comment_count").and_then(Value::as_i64) {
        parts.push(format!("评论：{comments}"));
    }
    if let Some(clicks) = row.get("post_click_count").and_then(Value::as_i64) {
        parts.push(format!("阅读：{clicks}"));
    }
    parts.join("；")
}

fn stock_industries(stock: &Value) -> Vec<String> {
    stock
        .get("industry")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(|value| vec![value.to_string()])
        .unwrap_or_default()
}
fn sina_symbol(code: &str) -> Option<String> {
    let normalized = normalize_stock_code(code)?;
    let digits = code_digits(&normalized)?;
    if normalized.ends_with(".HK") {
        return Some(format!("hk{digits:0>5}"));
    }
    let prefix =
        if normalized.ends_with(".SH") || digits.starts_with('6') || digits.starts_with('9') {
            "sh"
        } else {
            "sz"
        };
    Some(format!("{prefix}{digits}"))
}
fn extract_first_attr_value(markup: &str, attr: &str) -> Option<String> {
    for quote in ['\'', '"'] {
        let marker = format!("{attr}={quote}");
        let Some(start) = markup.find(&marker).map(|offset| offset + marker.len()) else {
            continue;
        };
        let end = markup[start..]
            .find(quote)
            .map(|offset| start + offset)
            .unwrap_or(markup.len());
        let value = markup[start..end].trim();
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    None
}
fn extract_link_text(markup: &str) -> String {
    let Some(link_start) = markup.find("<a") else {
        return String::new();
    };
    let Some(text_start) = markup[link_start..]
        .find('>')
        .map(|offset| link_start + offset + 1)
    else {
        return String::new();
    };
    let text_end = markup[text_start..]
        .find("</a>")
        .map(|offset| text_start + offset)
        .unwrap_or(markup.len());
    clean_html(&markup[text_start..text_end])
}
fn extract_sina_news_time(markup: &str) -> Option<String> {
    let bytes = markup.as_bytes();
    for index in 0..bytes.len().saturating_sub(9) {
        if !is_ascii_date_at(bytes, index) {
            continue;
        }
        let date = markup.get(index..index + 10)?;
        let after = markup.get(index + 10..).unwrap_or("");
        if let Some(time_index) = find_ascii_time_index(after) {
            let time = after.get(time_index..time_index + 5)?;
            return Some(format!("{date} {time}:00"));
        }
        return Some(format!("{date} 00:00:00"));
    }
    None
}
fn is_ascii_date_at(bytes: &[u8], index: usize) -> bool {
    index + 10 <= bytes.len()
        && bytes[index..index + 4].iter().all(u8::is_ascii_digit)
        && bytes[index + 4] == b'-'
        && bytes[index + 5..index + 7].iter().all(u8::is_ascii_digit)
        && bytes[index + 7] == b'-'
        && bytes[index + 8..index + 10].iter().all(u8::is_ascii_digit)
}
fn find_ascii_time_index(value: &str) -> Option<usize> {
    let bytes = value.as_bytes();
    for index in 0..bytes.len().saturating_sub(4) {
        if bytes[index].is_ascii_digit()
            && bytes[index + 1].is_ascii_digit()
            && bytes[index + 2] == b':'
            && bytes[index + 3].is_ascii_digit()
            && bytes[index + 4].is_ascii_digit()
        {
            return Some(index);
        }
    }
    None
}
fn extract_hidden_element_text(html: &str, id: &str) -> Option<String> {
    let marker_double = format!("id=\"{id}\"");
    let marker_single = format!("id='{id}'");
    let id_pos = html
        .find(&marker_double)
        .or_else(|| html.find(&marker_single))?;
    let start = html[id_pos..].find('>').map(|offset| id_pos + offset + 1)?;
    let end = html[start..]
        .find("</div>")
        .map(|offset| start + offset)
        .unwrap_or(html.len());
    let value = html[start..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}
fn epoch_seconds_to_news_time(seconds: u64) -> String {
    let days = (seconds / 86_400) as i64;
    let rem = seconds % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    format!(
        "{} {hour:02}:{minute:02}:{second:02}",
        civil_date_from_days(days)
    )
}
fn civil_date_from_days(days_since_epoch: i64) -> String {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}")
}
fn configured_urls(env_name: &str) -> Vec<String> {
    env::var(env_name)
        .unwrap_or_default()
        .split(|ch: char| ch.is_whitespace() || ch == ';')
        .map(|item| item.trim().trim_matches(','))
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}
fn env_bool(name: &str, default: bool) -> bool {
    env::var(name)
        .ok()
        .map(|value| {
            !matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            )
        })
        .unwrap_or(default)
}
fn env_usize(name: &str, default: usize, min: usize, max: usize) -> usize {
    env::var(name)
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(default)
        .clamp(min, max)
}
fn payload_u64(payload: &Value, key: &str, default: u64, min: u64, max: u64) -> u64 {
    payload
        .get(key)
        .and_then(Value::as_u64)
        .unwrap_or(default)
        .clamp(min, max)
}
fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect()
}
fn contains_any(text: &str, words: &[&str]) -> bool {
    words.iter().any(|word| text.contains(word))
}
fn contains_event_terms(text: &str, terms: &[&str]) -> bool {
    terms.iter().any(|term| {
        if !term.is_ascii() {
            return text.contains(term);
        }
        text.match_indices(term).any(|(start, matched)| {
            let before = text[..start].chars().next_back();
            let after = text[start + matched.len()..].chars().next();
            !before.is_some_and(is_ascii_word_character)
                && !after.is_some_and(is_ascii_word_character)
        })
    })
}

fn is_ascii_word_character(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_'
}
fn code_digits(code: &str) -> Option<String> {
    if code.ends_with(".HK") {
        let digits = code
            .chars()
            .filter(|ch| ch.is_ascii_digit())
            .collect::<String>();
        return (digits.len() == 5).then_some(digits);
    }
    let digits = code
        .chars()
        .filter(|ch| ch.is_ascii_digit())
        .take(6)
        .collect::<String>();
    if digits.len() == 6 {
        Some(digits)
    } else {
        None
    }
}
fn code_from_guba_url(url: &str) -> Option<String> {
    for marker in ["news,", "list,"] {
        let Some(pos) = url.find(marker) else {
            continue;
        };
        let digits = url[pos + marker.len()..]
            .chars()
            .take_while(|ch| ch.is_ascii_digit())
            .take(6)
            .collect::<String>();
        if digits.len() == 6 {
            return Some(digits);
        }
    }
    None
}
fn finding_target_code(target: &str) -> Option<String> {
    let code = target
        .strip_suffix('）')
        .and_then(|label| label.rsplit_once('（'))
        .map_or(target, |(_, code)| code);
    normalize_stock_code(code)
}
fn limit_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}
fn redact_secret(value: &str) -> String {
    let mut output = value.to_string();
    if let Ok(key) = env::var("OPENAI_API_KEY") {
        if key.len() > 8 {
            output = output.replace(&key, "***");
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering as AtomicOrdering;

    struct NewsHttpFixture {
        url: String,
        requests: std::sync::Arc<Mutex<Vec<String>>>,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    impl NewsHttpFixture {
        fn start(status: u16, body: Vec<u8>, body_delay: Duration) -> Self {
            Self::start_with_content_type(status, None, body, body_delay)
        }

        fn start_with_content_type(
            status: u16,
            content_type: Option<&str>,
            body: Vec<u8>,
            body_delay: Duration,
        ) -> Self {
            use std::io::{Read, Write};
            use std::net::TcpListener;

            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/stock-news", listener.local_addr().unwrap());
            listener.set_nonblocking(true).unwrap();
            let requests = std::sync::Arc::new(Mutex::new(Vec::new()));
            let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let captured = requests.clone();
            let stopped = stop.clone();
            let content_type = content_type.map(str::to_owned);
            let worker = std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                while !stopped.load(AtomicOrdering::Relaxed) && std::time::Instant::now() < deadline
                {
                    let (mut stream, _) = match listener.accept() {
                        Ok(connection) => connection,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                        Err(error) => panic!("accept news fixture request: {error}"),
                    };
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_millis(500)))
                        .unwrap();
                    stream
                        .set_write_timeout(Some(Duration::from_millis(500)))
                        .unwrap();
                    let mut request = Vec::new();
                    let mut buffer = [0_u8; 2048];
                    while request.len() < 16 * 1024 {
                        match stream.read(&mut buffer) {
                            Ok(0) | Err(_) => break,
                            Ok(read) => request.extend_from_slice(&buffer[..read]),
                        }
                        if request.windows(4).any(|part| part == b"\r\n\r\n") {
                            break;
                        }
                    }
                    captured
                        .lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&request).into_owned());
                    // No Content-Length: oversized tests must exercise the streaming bound.
                    let content_type = content_type
                        .as_ref()
                        .map(|value| format!("Content-Type: {value}\r\n"))
                        .unwrap_or_default();
                    let headers = format!(
                        "HTTP/1.1 {status} Fixture\r\n{content_type}Connection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(headers.as_bytes());
                    std::thread::sleep(body_delay);
                    let _ = stream.write_all(&body);
                }
            });
            Self {
                url,
                requests,
                stop,
                worker: Some(worker),
            }
        }

        fn requests(&self) -> Vec<String> {
            self.requests.lock().unwrap().clone()
        }
    }

    impl Drop for NewsHttpFixture {
        fn drop(&mut self) {
            self.stop.store(true, AtomicOrdering::Relaxed);
            self.worker.take().unwrap().join().unwrap();
        }
    }

    fn news_fixture_client(mode: &str, proxy: Option<&NewsHttpFixture>) -> reqwest::Client {
        let payload = json!({
            "network_proxy_mode": mode,
            "network_proxy_url": proxy.map(|fixture| fixture.url.trim_end_matches("/stock-news")),
        });
        build_http_client_with_proxy(
            "offline news fixture",
            Duration::from_secs(3),
            Some(&payload),
        )
        .unwrap()
    }

    async fn legacy_fixture_get(client: &reqwest::Client, url: &str) -> Result<String, String> {
        client
            .get(url)
            .send()
            .await
            .map_err(|error| error.to_string())?
            .text()
            .await
            .map_err(|error| error.to_string())
    }

    #[test]
    fn news_text_decoder_honors_declared_charset_and_keeps_gbk_fallback() {
        let client = news_fixture_client("direct", None);
        let big5 = vec![0xAA, 0xD1, 0xB2, 0xBC];
        assert_eq!(encoding_rs::BIG5.decode(&big5).0, "股票");

        let powershell_primary = NewsHttpFixture::start_with_content_type(
            200,
            Some("text/plain; charset=Big5"),
            big5.clone(),
            Duration::ZERO,
        );
        let primary_text = tauri::async_runtime::block_on(http_get_text_with_headers_timeout(
            &client,
            &powershell_primary.url,
            "",
            2,
        ))
        .unwrap();
        assert_eq!(powershell_primary.requests().len(), 1);
        assert_eq!(
            primary_text,
            "股票",
            "fixture request: {:?}",
            powershell_primary.requests()
        );

        let reqwest_direct = NewsHttpFixture::start_with_content_type(
            200,
            Some("text/plain; charset=Big5"),
            big5,
            Duration::ZERO,
        );
        let direct_text = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &reqwest_direct.url,
            "",
            2,
            async { Err("legacy transport must not run for HK".to_string()) },
        ))
        .unwrap();
        assert_eq!(direct_text, "股票");
        let direct_requests = reqwest_direct.requests();
        assert_eq!(direct_requests.len(), 1);
        assert!(direct_requests[0].starts_with("GET /stock-news HTTP/1.1"));

        let gbk_without_charset =
            NewsHttpFixture::start(200, vec![0xB9, 0xC9, 0xC6, 0xB1], Duration::ZERO);
        let gbk_text = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &gbk_without_charset.url,
            "",
            2,
            async { Err("legacy transport must not run for HK".to_string()) },
        ))
        .unwrap();
        assert_eq!(gbk_text, "股票");
    }

    #[test]
    fn hk_stock_news_manual_proxy_uses_only_configured_client() {
        let origin = NewsHttpFixture::start(200, b"origin".to_vec(), Duration::ZERO);
        let proxy = NewsHttpFixture::start(200, b"proxy".to_vec(), Duration::ZERO);
        let client = news_fixture_client("manual", Some(&proxy));
        let legacy_client = news_fixture_client("direct", None);
        let body = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &origin.url,
            "https://so.eastmoney.com/news/s?keyword=HK00700",
            2,
            legacy_fixture_get(&legacy_client, &origin.url),
        ))
        .unwrap();
        assert_eq!(
            body, "proxy",
            "HK stock news must honor the configured manual proxy"
        );
        assert!(
            origin.requests().is_empty(),
            "manual mode must not contact the origin directly"
        );
        let requests = proxy.requests();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with(&format!("GET {} HTTP/1.1", origin.url)));
        let headers = requests[0].to_lowercase();
        assert!(headers.contains("user-agent: mozilla/5.0 guxuanyou/0.3 news-rag"));
        assert!(headers.contains("referer: https://so.eastmoney.com/news/s?keyword=hk00700"));
    }

    #[test]
    fn hk_stock_news_direct_uses_origin_without_legacy_transport() {
        let origin = NewsHttpFixture::start(200, b"origin".to_vec(), Duration::ZERO);
        let client = news_fixture_client("direct", None);
        let body = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &origin.url,
            "",
            2,
            async { Err("legacy transport must not run for HK".to_string()) },
        ))
        .unwrap();
        assert_eq!(body, "origin");
        assert_eq!(origin.requests().len(), 1);
    }

    #[test]
    fn hk_stock_news_failed_proxy_does_not_fallback_to_origin() {
        let origin = NewsHttpFixture::start(200, b"origin".to_vec(), Duration::ZERO);
        let proxy = NewsHttpFixture::start(502, b"proxy unavailable".to_vec(), Duration::ZERO);
        let client = news_fixture_client("manual", Some(&proxy));
        let legacy_client = news_fixture_client("direct", None);
        let result = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &origin.url,
            "",
            2,
            legacy_fixture_get(&legacy_client, &origin.url),
        ));
        assert!(
            result.is_err(),
            "a failed configured proxy must fail the HK index request"
        );
        assert!(
            origin.requests().is_empty(),
            "failed proxy must not trigger direct fallback"
        );
        assert_eq!(proxy.requests().len(), 1);
    }

    #[test]
    fn cn_stock_news_keeps_legacy_transport() {
        let origin = NewsHttpFixture::start(200, b"origin".to_vec(), Duration::ZERO);
        let proxy = NewsHttpFixture::start(200, b"proxy".to_vec(), Duration::ZERO);
        let client = news_fixture_client("manual", Some(&proxy));
        let legacy_client = news_fixture_client("direct", None);
        let body = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "000001.SZ",
            &origin.url,
            "",
            2,
            legacy_fixture_get(&legacy_client, &origin.url),
        ))
        .unwrap();
        assert_eq!(body, "origin");
        assert_eq!(origin.requests().len(), 1);
        assert!(proxy.requests().is_empty());
    }

    #[test]
    fn hk_stock_news_bounds_streamed_response_body() {
        let origin = NewsHttpFixture::start(200, vec![b'x'; 2 * 1024 * 1024 + 1], Duration::ZERO);
        let client = news_fixture_client("direct", None);
        let result = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &origin.url,
            "",
            2,
            legacy_fixture_get(&client, &origin.url),
        ));
        assert!(
            result.is_err(),
            "HK stock news must reject oversized streamed bodies"
        );
    }

    #[test]
    fn hk_stock_news_applies_request_timeout_to_body() {
        let origin = NewsHttpFixture::start(200, b"delayed".to_vec(), Duration::from_millis(1200));
        let client = news_fixture_client("direct", None);
        let result = tauri::async_runtime::block_on(stock_news_text_with_legacy(
            &client,
            "00700.HK",
            &origin.url,
            "",
            1,
            legacy_fixture_get(&client, &origin.url),
        ));
        assert!(
            result.is_err(),
            "HK body reads must respect the per-request timeout"
        );
    }

    #[test]
    fn research_llm_protocol_adapter_keeps_prompt_roles_and_response_text() {
        let request = json!({
            "model": "test-model",
            "messages": [
                {"role": "system", "content": "evidence only"},
                {"role": "user", "content": "question"}
            ],
            "temperature": 0.2,
            "response_format": {"type": "json_object"}
        });
        let responses = adapt_news_llm_request(&request, "openai_responses");
        assert_eq!(responses["input"][0]["role"], "system");
        assert_eq!(
            news_llm_response_content(
                &json!({"output": [{"content": [{"type": "output_text", "text": "{\"answer\":\"ok\"}"}]}]}),
                "openai_responses",
            ),
            Some("{\"answer\":\"ok\"}")
        );
        let anthropic = adapt_news_llm_request(&request, "anthropic_messages");
        assert_eq!(anthropic["system"], "evidence only");
        assert_eq!(anthropic["messages"][0]["content"], "question");
    }

    #[test]
    fn article_summary_enrichment_updates_cached_item_without_replacing_original_evidence() {
        let cached = json!({"id":"same","title":"腾讯招聘","summary":"腾讯招聘","remote_export_allowed":false});
        let fresh = json!({"id":"same","title":"腾讯招聘","summary":"腾讯招聘",
            "article_summary":"腾讯混元上线招聘，社招有60余个岗位。青云课题涵盖逾160个岗位。",
            "article_summary_status":"available","article_summary_url":"https://t.cj.sina.cn/articles/view/1"});
        let result = merge_news_items(vec![cached], vec![fresh]);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["summary"], "腾讯招聘");
        assert_eq!(
            result[0]["article_summary"],
            "腾讯混元上线招聘，社招有60余个岗位。青云课题涵盖逾160个岗位。"
        );
        assert_eq!(result[0]["remote_export_allowed"], false);
        let reloaded = merge_news_items(
            result,
            vec![json!({"id":"same","title":"腾讯招聘","summary":"腾讯招聘"})],
        );
        assert_eq!(reloaded[0]["article_summary_status"], "available");
    }

    #[test]
    fn eastmoney_cn_news_requires_a_real_publication_time() {
        let rows = vec![
            json!({"title":"华安证券有效消息","content":"证券业务进展。","date":"2026-11-12 09:00:00","code":"20261112001"}),
            json!({"title":"缺少时间的消息","content":"未提供时间。","code":"20261112002"}),
            json!({"title":"错误时间的消息","content":"时间不可核验。","date":"not-a-date","code":"20261112003"}),
        ];
        let items = parse_eastmoney_news_rows(
            &rows,
            &json!({"code":"600909.SH","name":"华安证券"}),
            &HashMap::new(),
            0,
            "https://search-api-web.eastmoney.com/search/jsonp",
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "华安证券有效消息");
        assert_eq!(items[0]["published_at"], "2026-11-12 09:00:00");
    }

    #[test]
    fn eastmoney_cn_news_does_not_present_a_search_page_as_the_original_article() {
        let items = parse_eastmoney_news_rows(
            &[
                json!({"title":"华安证券消息","content":"证券业务进展。","date":"2026-11-12 09:00:00"}),
            ],
            &json!({"code":"600909.SH","name":"华安证券"}),
            &HashMap::new(),
            0,
            "https://search-api-web.eastmoney.com/search/jsonp",
        );
        assert_eq!(items.len(), 1);
        assert!(items[0]["url"].is_null());
        assert_eq!(
            items[0]["source_url"],
            "https://so.eastmoney.com/news/s?keyword=600909"
        );
    }

    #[test]
    fn news_refresh_reports_real_source_outcomes_without_counting_cached_messages() {
        for (responses, expected_status, expected_count) in [
            (vec![Ok(vec![json!({"id":"fresh"})])], "success", 1),
            (vec![Ok(vec![]), Err("来源超时".to_owned())], "partial", 0),
            (vec![Err("来源超时".to_owned())], "failed", 0),
            (vec![Ok(vec![])], "empty", 0),
        ] {
            let result = NewsFetchResult {
                items: vec![json!({"id":"cached"})],
                sources: responses
                    .iter()
                    .map(|response| news_source_refresh("fixture", "样例来源", response))
                    .collect(),
                ..NewsFetchResult::default()
            };
            let report = result.refresh_report();
            assert_eq!(report["status"], expected_status);
            assert_eq!(report["fetched_count"], expected_count);
            assert_eq!(report["sources"][0]["source_name"], "样例来源");
        }
    }

    #[tokio::test]
    async fn cn_news_enrichment_reuses_original_summary_and_excludes_other_stocks() {
        let cached = json!({"id":"cn-cached","title":"华安证券发布业务进展","summary":"华安证券发布业务进展",
            "article_summary":"证券经纪和资产管理业务持续发展。","article_summary_status":"available",
            "article_summary_fetched_at_epoch_ms":1794448920000_i64,"fetched_at_epoch_ms":1794448800000_i64,
            "published_at":"2026-11-12 09:00:00","stock_codes":["600909.SH"],
            "url":"https://finance.sina.com.cn/stock/s/2026-11-12/doc-cn-fixture.shtml"});
        let mut unrelated = cached.clone();
        unrelated["id"] = json!("hk-cached");
        unrelated["stock_codes"] = json!(["00700.HK"]);
        let mut result = NewsFetchResult::default();
        enrich_cn_news_result(
            &mut result,
            &json!({}),
            &[cached.clone(), unrelated],
            &["600909.SH".to_owned()],
            30,
        )
        .await;
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0]["stock_codes"], json!(["600909.SH"]));
        assert_eq!(result.items[0]["summary"], cached["summary"]);
        assert_eq!(
            result.items[0]["article_summary"],
            cached["article_summary"]
        );
        assert_eq!(
            result.items[0]["fetched_at_epoch_ms"],
            cached["fetched_at_epoch_ms"]
        );
        assert_eq!(result.summary_count, 0);
        assert_eq!(result.refresh_report()["status"], "failed");
    }

    #[test]
    fn concurrent_news_cache_merges_preserve_both_refreshes() {
        let test_root = std::env::temp_dir().join(format!(
            "gp-news-cache-test-{}-{}.json",
            epoch_millis(),
            NEWS_CACHE_TMP_COUNTER.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        fs::create_dir_all(&test_root).unwrap();
        let path = test_root.join("news-cache.json");
        let first_path = path.clone();
        let second_path = path.clone();
        let first = std::thread::spawn(move || {
            merge_into_news_cache(
                &first_path,
                vec![json!({"id": "first", "published_at_epoch_ms": 2})],
            )
            .unwrap();
        });
        let second = std::thread::spawn(move || {
            merge_into_news_cache(
                &second_path,
                vec![json!({"id": "second", "published_at_epoch_ms": 1})],
            )
            .unwrap();
        });
        first.join().unwrap();
        second.join().unwrap();

        let ids = read_news_cache_items(&path)
            .unwrap()
            .into_iter()
            .filter_map(|item| item["id"].as_str().map(str::to_string))
            .collect::<HashSet<_>>();
        assert_eq!(
            ids,
            HashSet::from(["first".to_string(), "second".to_string()])
        );
        let _ = fs::remove_dir_all(test_root);
    }

    #[test]
    fn legacy_news_cache_promotes_and_keeps_its_read_only_copy() {
        let app_data = std::env::temp_dir().join(format!(
            "gp-news-migration-test-{}-{}",
            std::process::id(),
            NEWS_CACHE_TMP_COUNTER.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        let news_dir = app_data.join("news");
        fs::create_dir_all(&news_dir).unwrap();
        let path = news_dir.join(NEWS_CACHE_FILE);
        let legacy = json!({
            "schema_version": 1,
            "updated_at_epoch_ms": 1,
            "items": [{"id":"legacy-1","title":"Legacy","source":"fixture","published_at":"2026-10-19"}]
        });
        let legacy_bytes = serde_json::to_vec(&legacy).unwrap();
        fs::write(&path, &legacy_bytes).unwrap();

        let imported = read_news_cache_items(&path).unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0]["id"], "legacy-1");
        write_news_cache_items(
            &path,
            &[json!({"id":"legacy-1","title":"Updated","source":"fixture","published_at":"2026-10-19"})],
        )
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), legacy_bytes);
        let reloaded = read_news_cache_items(&path).unwrap();
        assert_eq!(reloaded[0]["title"], "Updated");

        let _ = fs::remove_dir_all(app_data);
    }

    #[test]
    fn news_external_record_identity_uses_canonical_url_hash_when_available() {
        let first = json!({
            "id":"source-id-1", "source":"Fixture", "source_tier":"news_media",
            "url":"https://EXAMPLE.test/story?id=7&utm_source=feed#top",
            "published_at":"2026-10-20", "title":"Headline"
        });
        let second = json!({
            "id":"source-id-2", "source":"Fixture", "source_tier":"news_media",
            "url":"https://example.test/story?utm_medium=social&id=7",
            "published_at":"2026-10-20", "title":"Updated headline"
        });
        let first_record = news_items_to_external_records(vec![first]).remove(0);
        let second_record = news_items_to_external_records(vec![second]).remove(0);
        assert_eq!(first_record.entity_key, second_record.entity_key);
        assert!(first_record.entity_key.starts_with("url:"));
        assert_eq!(
            first_record.metadata.observed_at.as_deref(),
            Some("2026-10-20")
        );
        assert_eq!(first_record.metadata.disclosed_at, None);
        assert_eq!(first_record.payload["published_at"], "2026-10-20");
        assert!(first_record
            .metadata
            .quality_flags
            .iter()
            .any(|flag| flag.starts_with("canonical_url_sha256:")));
    }

    #[test]
    fn sina_us_market_brief_parser_extracts_indices() {
        let payload = r#"
            var hq_str_gb_dji="道琼斯,51848.8984,0.35,2026-06-25 04:41:44,182.0600,51660.7500";
            var hq_str_gb_ixic="纳斯达克,25476.6356,-0.43,2026-06-25 09:48:40,-110.4035,25578.6239";
            var hq_str_gb_inx="标普500指数,7358.2202,-0.10,2026-06-25 04:41:44,-7.2400,7370.8799";
            var hq_str_gb_vix="";
        "#;
        let brief = parse_sina_us_market_brief(payload).unwrap();
        assert_eq!(brief["status"], "ok");
        assert_eq!(brief["source"], "新浪财经全球指数");
        assert_eq!(brief["items"].as_array().unwrap().len(), 3);
        assert_eq!(brief["items"][0]["symbol"], "SPX");
        assert_eq!(brief["items"][1]["symbol"], "IXIC");
        assert_eq!(brief["items"][2]["symbol"], "DJI");
        let dji_change = brief["items"][2]["change_percent"].as_f64().unwrap();
        assert!((dji_change - 0.0035).abs() < 0.000001);
        assert!(brief["headline"].as_str().unwrap().contains("美股"));
    }

    #[test]
    fn sina_stock_news_parser_extracts_traditional_media_items() {
        let stock = json!({"code":"000100.SZ", "name":"TCL科技", "industry":"面板"});
        let relations =
            relation_map(&[json!({"source_code":"000100.SZ", "relation_type":"supply_chain"})]);
        let html = r#"
            <div class="datelist"><ul>
            &nbsp;&nbsp;2026-06-25&nbsp;17:37&nbsp;&nbsp;<a target='_blank' href='https://cj.sina.cn/articles/view/1'>TCL科技获机构调研，面板需求改善</a><br>
            &nbsp;&nbsp;2026-06-24&nbsp;09:10&nbsp;&nbsp;<a target="_blank" href="https://finance.sina.com.cn/test">TCL科技融资余额上升</a><br>
            </ul></div>
        "#;
        let cutoff = parse_time_epoch_millis("2026-06-01 00:00:00").unwrap();
        let items = parse_sina_stock_news(&html, &stock, &relations, cutoff, 10, None);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["source"], SOURCE_SINA_FINANCE);
        assert_eq!(items[0]["source_tier"], SOURCE_TIER_NEWS);
        assert_eq!(items[0]["stock_codes"][0], "000100.SZ");
        assert_eq!(items[0]["published_at"], "2026-06-25 17:37:00");
        assert!(items[0]["url"].as_str().unwrap().contains("cj.sina.cn"));
    }

    #[test]
    fn sina_symbol_keeps_mainland_prefixes_and_routes_hk_symbols_to_hk() {
        assert_eq!(sina_symbol("600000.SH").as_deref(), Some("sh600000"));
        assert_eq!(sina_symbol("000001.SZ").as_deref(), Some("sz000001"));
        assert_eq!(sina_symbol("00700.HK").as_deref(), Some("hk00700"));
    }

    #[test]
    fn cn_news_sina_fixture_preserves_real_source_links_and_publication_times() {
        let source = "https://vip.stock.finance.sina.com.cn/corp/view/vCB_AllNewsStock.php?symbol=sh600909&Page=1";
        let items = parse_sina_stock_news(
            include_str!("../testdata/sina-cn-stock-news.html"),
            &json!({"code":"600909.SH","name":"华安证券"}),
            &HashMap::new(),
            0,
            10,
            Some(source),
        );
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["published_at"], "2026-11-12 08:10:00");
        assert_eq!(items[0]["source_id"], "sina_finance");
        assert_eq!(items[0]["source_url"], source);
        assert_eq!(items[0]["stock_codes"], json!(["600909.SH"]));
        assert_eq!(
            items[0]["url"],
            "https://finance.sina.com.cn/stock/aiassist/lr/2026-11-12/doc-iniymsif1230744.shtml"
        );
        assert!(items[0]["fetched_at_epoch_ms"].as_u64().is_some());
    }

    #[test]
    fn news_age_prefers_known_publication_time_over_a_recent_fetch() {
        let item =
            json!({"published_at":"2000-01-01T00:00:00Z","fetched_at_epoch_ms":1794448800000_i64});
        assert_eq!(item_epoch(&item), 946684800000_u128);
    }

    #[test]
    fn public_source_freshness_rejects_undated_or_malformed_items() {
        let fetched_at = epoch_millis();
        let current =
            chrono::DateTime::<chrono::Utc>::from_timestamp_millis(fetched_at as i64).unwrap();
        let rss_date = current.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
        let atom_date = current.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let out_of_range_time = format!("{} 25:00:00", current.format("%Y-%m-%d"));
        let rss = format!(
            "<rss><channel>\
                <item><title>current-rss</title><link>https://example.com/current-rss</link>\
                    <pubDate>{rss_date}</pubDate></item>\
                <item><title>malformed</title><link>https://example.com/malformed</link>\
                    <pubDate>not-a-date</pubDate></item>\
                <item><title>impossible-date</title><link>https://example.com/impossible-date</link>\
                    <pubDate>2026-02-30 12:00:00</pubDate></item>\
                <item><title>out-of-range-time</title><link>https://example.com/out-of-range-time</link>\
                    <pubDate>{out_of_range_time}</pubDate></item>\
            </channel></rss>"
        );
        let atom = format!(
            r#"
            <feed>
              <entry><title>current-atom</title><link href="https://example.com/current-atom" />
                <updated>{atom_date}</updated></entry>
              <entry><title>old</title><link href="https://example.com/old" />
                <updated>2000-01-01T00:00:00Z</updated></entry>
              <entry><title>undated</title><link href="https://example.com/undated" />
                <summary>No publication timestamp</summary></entry>
            </feed>
        "#
        );
        let mut items = parse_public_feed(&rss, "RSS", SOURCE_TIER_NEWS_MEDIA, 10);
        items.extend(parse_public_feed(&atom, "Atom", SOURCE_TIER_NEWS_MEDIA, 10));
        for item in &mut items {
            item["fetched_at_epoch_ms"] = json!(fetched_at);
        }

        assert_eq!(items[0]["published_at"], rss_date);
        assert!(published_item_epoch(&items[0]).is_some());
        let legacy_item =
            json!({"published_at":"2026-02-30 12:00:00","fetched_at_epoch_ms":fetched_at});
        assert_eq!(
            item_epoch(&legacy_item),
            parse_time_epoch_millis("2026-02-30 12:00:00").unwrap()
        );
        assert_eq!(published_item_epoch(&legacy_item), None);
        for title in [
            "malformed",
            "impossible-date",
            "out-of-range-time",
            "undated",
        ] {
            let item = items
                .iter()
                .find(|item| item.get("title").and_then(Value::as_str) == Some(title))
                .unwrap();
            assert_eq!(
                published_item_epoch(item),
                None,
                "{title} should be undated"
            );
        }

        let cutoff = fetched_at.saturating_sub(24 * 60 * 60 * 1_000);
        let legacy_admitted = items
            .iter()
            .filter(|item| item_epoch(item) >= cutoff)
            .filter_map(|item| item.get("title").and_then(Value::as_str))
            .collect::<Vec<_>>();
        assert!(legacy_admitted.contains(&"undated"));
        assert!(legacy_admitted.contains(&"malformed"));

        let publication_admitted = items
            .iter()
            .filter(|item| published_item_epoch(item).is_some_and(|published| published >= cutoff))
            .filter_map(|item| item.get("title").and_then(Value::as_str))
            .collect::<Vec<_>>();
        assert_eq!(publication_admitted, vec!["current-rss", "current-atom"]);
    }

    #[test]
    fn hk_sina_fixture_keeps_canonical_code_and_news_provenance() {
        let stock = json!({"code":"00700.HK", "name":"Tencent", "market":"hk"});
        let relations = HashMap::new();
        let cutoff = parse_time_epoch_millis("2026-10-01 00:00:00").unwrap();
        let html = include_str!("../testdata/sina-hk-stock-news.html");
        let listing_url = "https://vip.stock.finance.sina.com.cn/corp/go.php/vCB_AllNewsStock/symbol/hk00700.phtml";
        let items = parse_sina_stock_news(html, &stock, &relations, cutoff, 10, Some(listing_url));

        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["stock_codes"], json!(["00700.HK"]));
        assert_eq!(items[0]["source_id"], "sina_hk");
        assert_eq!(items[0]["source_url"], listing_url);
        assert!(items[0]["fetched_at_epoch_ms"].as_u64().is_some());
        assert_eq!(items[0]["published_at"], "2026-10-29 09:15:00");

        let evidence = items.iter().map(news_evidence).collect::<Vec<_>>();
        let scope = ["00700.HK".to_string()];
        let stocks = HashMap::from([("00700.HK".to_string(), stock)]);
        let findings = build_stock_news_findings(&scope, &evidence, &stocks);
        let llm_input = news_llm_payload(&scope, &[], &evidence, &stocks, &findings, "hk");
        assert_eq!(llm_input["market"], "hk");
        assert_eq!(llm_input["scope_codes"], json!(["00700.HK"]));
        assert_eq!(
            llm_input["rule_findings"][0]["target"],
            "Tencent（00700.HK）"
        );
        assert_eq!(
            finding_target_code("Tencent（00700.HK）").as_deref(),
            Some("00700.HK")
        );
        assert!(news_llm_system_prompt("hk").contains("港股"));
    }

    #[test]
    fn public_source_freshness_preserves_offsets_and_rejects_trailing_junk() {
        let cutoff = parse_published_time_epoch_millis("2026-11-28T18:00:00Z").unwrap();
        let cases = [
            (
                "expired",
                "2026-11-28 20:00:00+08:00",
                Some("2026-11-28 20:00:00+08:00"),
                Some("2026-11-28T12:00:00Z"),
            ),
            (
                "fresh",
                "2026-11-28 20:00:00-03:00",
                Some("2026-11-28 20:00:00-03:00"),
                Some("2026-11-28T23:00:00Z"),
            ),
            (
                "legacy slash date",
                "2026/11/28",
                Some("2026-11-28"),
                Some("2026-11-28T00:00:00Z"),
            ),
            ("malformed date", "2026-11-28oops", None, None),
            ("malformed time", "2026-11-28 20:00:00junk", None, None),
        ];
        let (mut rss, mut html) = ("<rss><channel>".to_string(), "<ul>".to_string());
        for (name, timestamp, _, _) in cases {
            rss.push_str(&format!(
                "<item><title>{name} publication</title><pubDate>{timestamp}</pubDate></item>"
            ));
            html.push_str(&format!(
                "<li><a href=\"/article\" datetime=\"{timestamp}\">{name} publication</a></li>"
            ));
        }
        rss.push_str("</channel></rss>");
        html.push_str("</ul>");
        let feed_items = parse_public_feed(&rss, "Feed", SOURCE_TIER_NEWS_MEDIA, 10);
        let html_items = parse_public_html_list(
            &html,
            "https://example.com/",
            "HTML",
            SOURCE_TIER_NEWS_MEDIA,
            10,
        );
        for items in [&feed_items, &html_items] {
            for (name, _, expected_published_at, expected_epoch) in cases {
                let title = format!("{name} publication");
                let item = items.iter().find(|item| item["title"] == title);
                assert_eq!(
                    item.and_then(|item| item["published_at"].as_str()),
                    expected_published_at,
                    "{name} stored publication time"
                );
                assert_eq!(
                    item.and_then(published_item_epoch),
                    expected_epoch.and_then(parse_published_time_epoch_millis),
                    "{name} publication epoch"
                );
                if let Some(item) = item {
                    assert!(item.get("published_at_epoch_ms").is_none());
                }
            }
            let admitted = items
                .iter()
                .filter(|item| published_item_epoch(item).is_some_and(|epoch| epoch >= cutoff))
                .map(|item| item["title"].as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(admitted, vec!["fresh publication"]);
        }
    }

    #[test]
    fn eastmoney_hk_fixture_filters_unrelated_rows_and_keeps_provenance() {
        let fixture: Value =
            serde_json::from_str(include_str!("../testdata/eastmoney-hk-news.json")).unwrap();
        let rows = fixture["result"]["cmsArticleWebOld"].as_array().unwrap();
        let stock = json!({"code":"00700.HK", "name":"Tencent Holdings", "industry":""});
        let source_url = "https://so.eastmoney.com/news/s?keyword=HK00700";
        let cutoff = parse_time_epoch_millis("2026-10-01 00:00:00").unwrap();
        let items = parse_eastmoney_news_rows(rows, &stock, &HashMap::new(), cutoff, source_url);

        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["stock_codes"], json!(["00700.HK"]));
        assert_eq!(items[0]["source_id"], "eastmoney_hk");
        assert_eq!(items[0]["source_url"], source_url);
        assert!(items[0]["fetched_at_epoch_ms"].as_u64().is_some());
        assert_eq!(items[0]["published_at"], "2026-10-29 09:00:00");
    }

    #[test]
    fn hk_scope_never_resolves_a_mainland_code_without_hk_suffix() {
        let hk_stocks = HashMap::from([(
            "00700.HK".to_string(),
            json!({"code":"00700.HK", "market":"hk"}),
        )]);
        let payload = json!({"market":"hk", "code":"00700"});
        assert!(scope_codes(&payload, &hk_stocks).is_empty());
        assert_eq!(
            scope_codes(&json!({"market":"hk", "code":"700.HK"}), &hk_stocks),
            vec!["00700.HK"]
        );
    }

    #[test]
    fn hk_news_cache_isolated_and_empty_refresh_keeps_cached_evidence() {
        let root = std::env::temp_dir().join(format!(
            "gp-hk-news-cache-{}-{}",
            epoch_millis(),
            NEWS_CACHE_TMP_COUNTER.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        let news_dir = root.join("news");
        fs::create_dir_all(&news_dir).unwrap();
        let cn_path = news_dir.join("news-cache.json");
        let hk_path = news_dir.join("news-cache-hk.json");
        let cn_item = json!({"id":"cn-item","title":"CN","stock_codes":["00700.SH"],"source":"CN fixture","published_at":"2026-10-30"});
        let hk_item = json!({"id":"hk-item","title":"HK","stock_codes":["00700.HK"],"source":"HK fixture","source_id":"sina_hk","source_url":"https://source.test/hk","fetched_at_epoch_ms":2,"published_at":"2026-10-30"});
        merge_into_news_cache_for_market(
            &cn_path,
            vec![cn_item],
            crate::external_data::Market::Global,
        )
        .unwrap();
        merge_into_news_cache_for_market(
            &hk_path,
            vec![hk_item.clone()],
            crate::external_data::Market::HongKong,
        )
        .unwrap();
        let stale = merge_into_news_cache_for_market(
            &hk_path,
            Vec::new(),
            crate::external_data::Market::HongKong,
        )
        .unwrap();

        assert_eq!(stale, vec![hk_item]);
        assert_eq!(
            read_news_cache_items_for_market(&cn_path, crate::external_data::Market::Global)
                .unwrap()[0]["stock_codes"][0],
            "00700.SH"
        );
        assert_eq!(
            read_news_cache_items_for_market(&hk_path, crate::external_data::Market::HongKong)
                .unwrap()[0]["stock_codes"][0],
            "00700.HK"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ths_linkage_news_parser_extracts_media_items() {
        let stock = json!({"code":"000100.SZ", "name":"TCL科技", "industry":"面板"});
        let relations = relation_map(&[
            json!({"target_code":"000100.SZ", "relation_type":"manufacturing_chain"}),
        ]);
        let html = r#"
            <div style="display:none" id="linkagedata">[
              {"seq":1,"ctime":1782176731,"curl":"http:\/\/news.10jqka.com.cn\/field\/20260623\/677633298.shtml","title":"TCL科技：6月22日获融资买入10.31亿元","source":"同花顺iNews","author":"两融研究","stocks":"000100","type":"yidong"},
              {"seq":2,"ctime":1782263131,"curl":"http:\/\/finance.eastmoney.com\/a.html","title":"TCL科技接受每日经济新闻采访","source":"每日经济新闻","stocks":"000100"}
            ]</div>
        "#;
        let cutoff = parse_time_epoch_millis("2026-06-01 00:00:00").unwrap();
        let items = parse_ths_linkage_news(&html, &stock, &relations, cutoff, 10);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["source"], "同花顺iNews");
        assert_eq!(items[1]["source"], "每日经济新闻");
        assert_eq!(items[0]["source_tier"], SOURCE_TIER_NEWS);
        assert_eq!(items[0]["stock_codes"][0], "000100.SZ");
        assert!(items[0]["published_at"]
            .as_str()
            .unwrap()
            .starts_with("2026-06-23"));
        assert!(items[0]["url"]
            .as_str()
            .unwrap()
            .starts_with("http://news.10jqka.com.cn"));
    }
    #[test]
    fn embedded_object_parser_handles_nested_json() {
        let html =
            r#"<script>var article_list={"re":[{"post_title":"订单增长","post_id":1}]};</script>"#;
        let raw = extract_embedded_object(html, "article_list").expect("object should parse");
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["re"][0]["post_title"], "订单增长");
    }
    #[test]
    fn news_scope_mode_supports_stock_only() {
        assert_eq!(
            news_scope_mode(&json!({"scope_mode":"stock_only"})),
            "stock_only"
        );
        assert_eq!(news_scope_mode(&json!({"mode":"plain_news"})), "stock_only");
        assert_eq!(news_scope_mode(&json!({})), "upstream");
    }

    #[test]
    fn public_source_tiers_are_ranked_above_regular_news() {
        assert_eq!(
            normalize_public_source_tier("policy_official"),
            "policy_official"
        );
        assert_eq!(normalize_public_source_tier("news_media"), "news_media");
        assert!(source_rank("policy_official") > source_rank("news_media"));
        assert!(source_rank("news_media") > source_rank("news"));
    }

    #[test]
    fn public_feed_parser_extracts_rss_items() {
        let xml = r#"
          <rss><channel>
            <item><title>国务院发布新能源政策</title>
              <link>https://example.gov.cn/policy/1</link>
              <description>支持电池产业发展</description>
              <pubDate>2026-08-20 10:00:00</pubDate></item>
          </channel></rss>
        "#;
        let items = parse_public_feed(xml, "政策源", SOURCE_TIER_POLICY_OFFICIAL, 5);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "国务院发布新能源政策");
        assert_eq!(items[0]["source_tier"], SOURCE_TIER_POLICY_OFFICIAL);
        assert_eq!(items[0]["url"], "https://example.gov.cn/policy/1");
    }

    #[test]
    fn public_feed_parser_accepts_atom_entries() {
        let xml = r#"
          <feed><entry><title>第一财经政策解读</title>
            <link href="https://example.com/article/1" />
            <summary>市场影响分析</summary>
            <updated>2026-08-21T09:00:00Z</updated></entry></feed>
        "#;
        let items = parse_public_feed(xml, "第一财经", SOURCE_TIER_NEWS_MEDIA, 5);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["url"], "https://example.com/article/1");
        assert_eq!(items[0]["source_tier"], SOURCE_TIER_NEWS_MEDIA);
    }

    #[test]
    fn public_html_parser_requires_and_extracts_list_item_date() {
        let html = r#"
          <ul><li><span class="date">2026-08-21 09:30:00</span>
            <a href="https://example.com/policy">公开政策解读</a>
          </li><li><a href="/nav">首页导航</a></li></ul>
        "#;
        let items = parse_public_html_list(
            html,
            "https://example.com/",
            "示例媒体",
            SOURCE_TIER_NEWS_MEDIA,
            5,
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["published_at"], "2026-08-21 09:30:00");
        assert_eq!(items[0]["title"], "公开政策解读");
    }

    #[test]
    fn mapped_policy_evidence_matches_stock_queries() {
        let item = json!({
            "title": "电池产业政策",
            "mapped_stock_codes": ["300750.SZ"],
            "scope_type": "industry",
        });
        let codes = ["300750.SZ".to_string()].into_iter().collect();
        assert!(evidence_matches_codes(&item, &codes));
    }

    #[test]
    fn public_source_urls_require_https_without_private_hosts() {
        assert!(validate_public_source_url("https://example.com/feed").is_ok());
        assert!(validate_public_source_url("http://example.com/feed").is_err());
        assert!(validate_public_source_url("https://127.0.0.1/feed").is_err());
        assert!(validate_public_source_url("https://user:pass@example.com/feed").is_err());
    }

    #[test]
    fn configured_public_urls_append_and_dedupe_defaults() {
        std::env::set_var(
            "GP_TEST_PUBLIC_URLS",
            "https://custom.example/feed https://default.example/feed",
        );
        let urls = configured_urls_with_defaults(
            "GP_TEST_PUBLIC_URLS",
            &[
                "https://default.example/feed",
                "https://fallback.example/feed",
            ],
        );
        std::env::remove_var("GP_TEST_PUBLIC_URLS");
        assert_eq!(
            urls,
            vec![
                "https://custom.example/feed",
                "https://default.example/feed",
                "https://fallback.example/feed"
            ]
        );
    }

    #[test]
    fn policy_mapping_uses_entities_and_all_region_fields() {
        let stocks = vec![json!({
            "code":"300750.SZ", "name":"宁德时代", "industry":"电池",
            "province":"江苏", "region":"华东", "city":"宁德"
        })];
        let entity_item = classify_policy_item(
            json!({"title":"产业政策", "summary":"支持重点企业", "entities":["300750.SZ"], "source_tier":SOURCE_TIER_POLICY_OFFICIAL}),
            &stocks,
        );
        assert_eq!(entity_item["scope_type"], "company");
        assert_eq!(entity_item["mapped_stock_codes"], json!(["300750.SZ"]));

        let city_item = classify_policy_item(
            json!({"title":"宁德地区产业扶持政策", "summary":"区域政策落地", "source_tier":SOURCE_TIER_POLICY_OFFICIAL}),
            &stocks,
        );
        assert_eq!(city_item["scope_type"], "region");
        assert_eq!(city_item["scope_tags"], json!(["宁德"]));
    }

    #[test]
    fn policy_scope_maps_macro_and_industry_messages_to_watchlist() {
        let stocks = vec![
            json!({"code":"300750.SZ", "name":"宁德时代", "industry":"电池", "province":"江苏"}),
            json!({"code":"600000.SH", "name":"浦发银行", "industry":"银行", "province":"上海"}),
        ];
        let macro_item = classify_policy_item(
            json!({"title":"国务院稳增长政策", "summary":"扩大内需", "source_tier":SOURCE_TIER_POLICY_OFFICIAL}),
            &stocks,
        );
        assert_eq!(macro_item["scope_type"], "macro");
        assert_eq!(
            macro_item["mapped_stock_codes"].as_array().unwrap().len(),
            2
        );

        let industry_item = classify_policy_item(
            json!({"title":"新能源电池产业政策落地", "summary":"支持电池技术创新", "source_tier":SOURCE_TIER_POLICY_OFFICIAL}),
            &stocks,
        );
        assert_eq!(industry_item["scope_type"], "industry");
        assert_eq!(industry_item["mapped_stock_codes"], json!(["300750.SZ"]));
    }

    #[test]
    fn stock_news_findings_ignore_neighbor_evidence() {
        let stocks = stock_map(&json!({"stocks":[
            {"code":"300750.SZ", "name":"CATL", "industry":"battery"},
            {"code":"002594.SZ", "name":"BYD", "industry":"auto"}
        ]}));
        let evidence = vec![
            news_evidence(
                &json!({"title":"target order", "source":"news", "sentiment":"positive", "stock_codes":["300750.SZ"], "relation_types":[]}),
            ),
            news_evidence(
                &json!({"title":"neighbor pressure", "source":"news", "sentiment":"negative", "stock_codes":["002594.SZ"], "relation_types":["supply_chain"]}),
            ),
        ];
        let findings = build_stock_news_findings(&["300750.SZ".to_string()], &evidence, &stocks);
        let rows = findings[0]["evidence"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["stock_codes"][0], "300750.SZ");
    }

    #[test]
    fn news_evidence_labels_order_events_before_generic_positive_terms() {
        let evidence = news_evidence(&json!({
            "title":"客户订单增长并获中标",
            "summary":"业务增长和合作改善",
            "source":"交易所公告",
            "source_tier":"filing",
            "stock_codes":["300750.SZ"],
            "sentiment":"positive"
        }));

        assert_eq!(evidence["event_type"], "order_contract");
        assert_eq!(evidence["event_confidence"], "高");
    }

    #[test]
    fn news_evidence_risk_and_policy_labels_override_generic_positive_terms() {
        let risk = news_evidence(&json!({
            "title":"订单增长但遭监管调查并被处罚",
            "summary":"公司业务改善",
            "source":"交易所公告",
            "source_tier":"filing",
            "stock_codes":["300750.SZ"],
            "sentiment":"negative"
        }));
        let policy = news_evidence(&json!({
            "title":"产业政策支持新能源增长",
            "summary":"政策落地推动行业改善",
            "source":"中国政府网",
            "source_tier":"policy_official",
            "stock_codes":["300750.SZ"],
            "sentiment":"positive"
        }));

        assert_eq!(risk["event_type"], "risk_incident");
        assert_eq!(policy["event_type"], "policy_regulation");
        assert_eq!(risk["event_confidence"], "高");
        assert_eq!(policy["event_confidence"], "高");
    }

    #[test]
    fn unknown_event_text_has_low_event_confidence() {
        let evidence = news_evidence(&json!({
            "title":"行业观察",
            "summary":"阶段性讨论",
            "source":"第一财经",
            "source_tier":"news_media",
            "stock_codes":["300750.SZ"],
            "sentiment":"uncertain"
        }));

        assert_eq!(evidence["event_type"], "unknown");
        assert_eq!(evidence["event_confidence"], "低");
    }

    #[test]
    fn news_evidence_distinguishes_sanctions_and_specific_corporate_events() {
        for (title, event_type, confidence) in [
            ("公司宣布受到制裁", "policy_regulation", "高"),
            ("Company faces a sanction", "policy_regulation", "高"),
            ("Company faces sanctions", "policy_regulation", "高"),
            ("证监会对公司作出行政处罚", "policy_regulation", "高"),
            ("公司完成股份回购", "corporate_action", "高"),
            ("公司公告收到监管罚款", "policy_regulation", "高"),
            ("上市公司发布公告", "unknown", "低"),
            ("公司举办市场交流会", "unknown", "低"),
            ("公司披露净利润同比增长", "financial_performance", "高"),
            ("新产线正式投产", "capacity_production", "高"),
            ("公司股价上涨", "market_sentiment", "高"),
        ] {
            let evidence = news_evidence(&json!({"title":title, "source_tier":"filing"}));
            assert_eq!(evidence["event_type"], event_type, "{title}");
            assert_eq!(evidence["event_confidence"], confidence, "{title}");
        }
    }

    #[test]
    fn event_evidence_confidence_uses_the_strongest_recognized_source() {
        let community = news_evidence(&json!({"title":"传闻公司已中标", "source_tier":"social"}));
        let media = news_evidence(&json!({"title":"公司确认签订合同", "source_tier":"news_media"}));
        let official = news_evidence(&json!({"title":"公司公告中标", "source_tier":"filing"}));
        assert_eq!(community["event_confidence"], "低");
        assert_eq!(media["event_confidence"], "中");
        assert_eq!(
            evidence_confidence(&[community.clone(), media.clone()]),
            "中"
        );
        assert_eq!(evidence_confidence(&[community, media, official]), "高");
    }

    #[test]
    fn news_event_classification_requires_word_boundaries_for_english_terms() {
        for (title, event, confidence) in [
            ("The use of this symbol is forbidden", "unknown", "低"),
            ("Company wins a BID for equipment", "order_contract", "高"),
            ("公司获得customer order并开始筹备", "order_contract", "高"),
            (
                "Company announces a cash flow update",
                "financial_performance",
                "高",
            ),
        ] {
            let evidence = news_evidence(&json!({"title": title, "source_tier": "filing"}));
            assert_eq!(evidence["event_type"], event, "{title}");
            assert_eq!(evidence["event_confidence"], confidence, "{title}");
        }
    }

    #[test]
    fn community_evidence_stays_low_confidence_in_findings() {
        let stocks = stock_map(&json!({
            "stocks":[{"code":"300750.SZ", "name":"CATL", "industry":"battery"}]
        }));
        let evidence = vec![news_evidence(&json!({
            "title":"社区传闻公司将获订单",
            "summary":"股吧讨论订单增长",
            "source":"东方财富股吧",
            "source_tier":"community",
            "stock_codes":["300750.SZ"],
            "sentiment":"positive"
        }))];

        let findings = build_stock_news_findings(&["300750.SZ".to_string()], &evidence, &stocks);

        assert_eq!(findings[0]["evidence_confidence"], "低");
        assert_eq!(findings[0]["confidence"], "低");
        assert_eq!(findings[0]["direction"], "不确定");
        assert!(findings[0]["impact_chain"]
            .as_str()
            .unwrap()
            .contains("待核查"));
        assert_eq!(
            sentiment_groups(&evidence, "plain_news")["positive"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(findings[0]["pending_checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|check| check.as_str().unwrap().contains("社区讨论")));

        let proposed = json!({"findings":[{"target":"300750.SZ", "direction":"positive",
            "confidence":"high", "impact_chain":"订单已确认", "pending_checks":["无"]}]});
        assert_eq!(merge_llm_findings(&findings, &proposed), findings);
    }

    #[test]
    fn findings_use_recognized_non_community_events_for_direction() {
        let code = "300750.SZ".to_string();
        let community = news_evidence(&json!({"title":"社区传闻公司已中标", "stock_codes":[code],
            "source_tier":"social", "sentiment":"positive"}));
        let evidence = [
            news_evidence(&json!({"title":"上市公司发布公告", "stock_codes":[code],
                "source_tier":"filing", "sentiment":"positive"})),
            news_evidence(&json!({"title":"公司股价上涨", "stock_codes":[code],
                "source_tier":"news_media", "sentiment":"positive"})),
            news_evidence(&json!({"title":"公司公告合同违约", "stock_codes":[code],
                "source_tier":"filing", "sentiment":"negative"})),
        ];
        let all_evidence = [evidence.clone().to_vec(), vec![community.clone()]].concat();
        let stocks = HashMap::from([(code.clone(), json!({"name":"A 股 600519 比较组"}))]);
        let findings =
            build_stock_news_findings(std::slice::from_ref(&code), &all_evidence, &stocks);
        assert_eq!(findings[0]["direction"], "利空");
        assert_eq!(findings[0]["evidence"].as_array().unwrap().len(), 4);
        assert!(!is_impact_evidence(&community));
        assert!(findings[0]["pending_checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|check| check.as_str().unwrap().contains("社区讨论")));

        let input = news_llm_payload(
            std::slice::from_ref(&code),
            &[],
            &all_evidence,
            &stocks,
            &findings,
            "cn",
        );
        let model_evidence = input["evidence"].as_array().unwrap();
        assert_eq!(model_evidence.len(), 1);
        assert_eq!(model_evidence[0]["title"], "公司公告合同违约");
        assert!(model_evidence[0].get("event_type").is_none());
        assert!(model_evidence[0].get("event_confidence").is_none());
        assert!(input.get("target_codes").is_none());
        assert_eq!(
            input["rule_findings"],
            json!([{
                "target": "A 股 600519 比较组（300750.SZ）",
                "direction": "利空",
                "confidence": "低",
                "impact_chain": findings[0]["impact_chain"],
                "evidence_titles": ["公司公告合同违约"],
                "pending_checks": findings[0]["pending_checks"],
            }])
        );
        let proposed = json!({"findings":[{"target":code, "pending_checks":["核验合同条款"]}]});
        let result = merge_llm_findings(&findings, &proposed);
        let checks = result[0]["pending_checks"].as_array().unwrap();
        assert!(checks
            .iter()
            .any(|check| check.as_str().unwrap().contains("社区讨论")));
        assert!(checks.contains(&json!("核验合同条款")));
    }

    #[test]
    fn findings_prefer_direct_disclosures_over_lower_tier_event_sentiment() {
        let code = "300750.SZ".to_string();
        let evidence = [
            news_evidence(&json!({"title":"公司公告合同违约", "stock_codes":[code],
                "source_tier":"filing", "sentiment":"negative"})),
            news_evidence(
                &json!({"title":"媒体报道公司拿到订单", "stock_codes":[code],
                "source_tier":"news_media", "sentiment":"positive"}),
            ),
            news_evidence(
                &json!({"title":"媒体报道公司再次中标", "stock_codes":[code],
                "source_tier":"news_media", "sentiment":"positive"}),
            ),
        ];
        let findings =
            build_stock_news_findings(std::slice::from_ref(&code), &evidence, &HashMap::new());
        assert_eq!(findings[0]["direction"], "利空");
    }

    #[test]
    fn recognized_market_sentiment_can_set_direction_without_becoming_impact_evidence() {
        let code = "300750.SZ".to_string();
        let evidence = [news_evidence(&json!({
            "title":"公司股价上涨", "stock_codes":[code], "source_tier":"news_media",
            "sentiment":"positive"
        }))];
        assert_eq!(evidence[0]["event_type"], "market_sentiment");

        let findings =
            build_stock_news_findings(std::slice::from_ref(&code), &evidence, &HashMap::new());
        assert_eq!(findings[0]["direction"], "利好");
        assert_eq!(findings[0]["evidence_confidence"], "中");
        assert!(findings[0]["impact_chain"]
            .as_str()
            .unwrap()
            .contains("待核查"));

        let payload = news_llm_payload(
            std::slice::from_ref(&code),
            &[],
            &evidence,
            &HashMap::new(),
            &findings,
            "cn",
        );
        assert!(payload["evidence"].as_array().unwrap().is_empty());
    }

    #[test]
    fn stock_news_impact_description_does_not_attribute_aggregate_direction_to_a_named_event() {
        let code = "300750.SZ".to_string();
        let evidence = [
            news_evidence(&json!({"title":"公司股价下跌", "stock_codes":[code],
                "source_tier":"filing", "sentiment":"negative"})),
            news_evidence(&json!({"title":"公司确认中标", "stock_codes":[code],
                "source_tier":"news_media", "sentiment":"positive"})),
        ];
        let findings = build_stock_news_findings(&[code], &evidence, &HashMap::new());
        assert_eq!(findings[0]["direction"], "利空");
        let impact = findings[0]["impact_chain"].as_str().unwrap();
        assert!(impact.contains("订单") && impact.contains("待核查"));
        assert!(!impact.contains("利空"), "{impact}");
    }

    #[test]
    fn sentiment_groups_separate_positive_and_negative_news() {
        let items = vec![
            news_evidence(
                &json!({"title":"订单增长", "source":"news", "sentiment":"positive", "stock_codes":["300750.SZ"], "relation_types":[]}),
            ),
            news_evidence(
                &json!({"title":"成本承压", "source":"news", "sentiment":"negative", "stock_codes":["002594.SZ"], "relation_types":[]}),
            ),
        ];
        let groups = sentiment_groups(&items, "plain_news");
        assert_eq!(groups["positive"].as_array().unwrap().len(), 1);
        assert_eq!(groups["negative"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn findings_include_neighbor_evidence_from_chain_relations() {
        let stocks = stock_map(
            &json!({"stocks":[{"code":"300750.SZ", "name":"宁德时代", "industry":"电池"},{"code":"002594.SZ", "name":"比亚迪", "industry":"汽车"}]}),
        );
        let relations = vec![
            json!({"source_code":"300750.SZ", "target_code":"002594.SZ", "relation_type":"supply_chain", "weight":0.7}),
        ];
        let evidence = vec![news_evidence(
            &json!({"title":"比亚迪订单改善", "summary":"供应链需求改善", "source":"东方财富个股新闻", "source_tier":"news", "stock_codes":["002594.SZ"], "relation_types":["supply_chain"], "sentiment":"positive"}),
        )];
        let findings = build_findings(&["300750.SZ".to_string()], &relations, &evidence, &stocks);
        assert_eq!(findings[0]["direction"], "利好");
        assert_eq!(findings[0]["evidence"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn findings_describe_the_neighbor_that_has_event_evidence() {
        let code = "300750.SZ".to_string();
        let stocks = stock_map(&json!({"stocks":[
            {"code":code, "name":"目标公司"},
            {"code":"002594.SZ", "name":"有证据公司"},
            {"code":"600000.SH", "name":"无证据公司"}
        ]}));
        let relations = [
            json!({"source_code":"600000.SH", "target_code":code, "relation_type":"supply_chain", "weight":0.9}),
            json!({"source_code":"002594.SZ", "target_code":code, "relation_type":"manufacturing_chain", "weight":0.7}),
        ];
        let evidence = [news_evidence(
            &json!({"title":"公司确认中标", "stock_codes":["002594.SZ"],
            "source_tier":"news_media", "sentiment":"positive"}),
        )];
        let result = build_findings(&[code], &relations, &evidence, &stocks);
        let chain = result[0]["impact_chain"].as_str().unwrap();
        assert!(chain.contains("有证据公司") && chain.contains("制造链") && chain.contains("订单"));
        assert!(!chain.contains("无证据公司"));
        assert_eq!(result[0]["confidence"], "低");
    }

    #[test]
    fn related_event_evidence_can_raise_impact_confidence() {
        let code = "300750.SZ".to_string();
        let neighbor = "002594.SZ";
        let stocks = stock_map(&json!({"stocks":[
            {"code":code, "name":"目标公司"},
            {"code":neighbor, "name":"关联公司"}
        ]}));
        let relations = [json!({"source_code":neighbor, "target_code":code,
            "relation_type":"supply_chain", "weight":0.8})];
        let evidence = [
            news_evidence(
                &json!({"title":"关联公司中标储能合同", "stock_codes":[neighbor],
                "source_tier":"news_media", "source":"媒体甲", "sentiment":"positive"}),
            ),
            news_evidence(
                &json!({"title":"关联公司签约交付设备", "stock_codes":[neighbor],
                "source_tier":"news_media", "source":"媒体乙", "sentiment":"positive"}),
            ),
            news_evidence(
                &json!({"title":"关联公司获得客户订单", "stock_codes":[neighbor],
                "source_tier":"news_media", "source":"媒体丙", "sentiment":"positive"}),
            ),
        ];
        let findings = build_findings(&[code], &relations, &evidence, &stocks);
        assert_eq!(findings[0]["confidence"], "中");
        assert_eq!(findings[0]["direction"], "利好");
    }

    #[test]
    fn findings_confidence_uses_the_displayed_impact_path() {
        let code = "300750.SZ".to_string();
        let relations = [
            json!({"source_code":"600000.SH", "target_code":code,
                "relation_type":"manufacturing_chain", "weight":0.7}),
            json!({"source_code":"002594.SZ", "target_code":code,
                "relation_type":"supply_chain", "weight":0.9}),
        ];
        let evidence = [
            news_evidence(
                &json!({"title":"确认新增生产线", "stock_codes":["600000.SH"],
                "source_tier":"filing"}),
            ),
            news_evidence(&json!({"title":"收到储能订单", "stock_codes":["002594.SZ"],
                "source_tier":"news_media"})),
            news_evidence(&json!({"title":"签订设备合同", "stock_codes":["002594.SZ"],
                "source_tier":"news_media"})),
            news_evidence(
                &json!({"title":"获得储能供应合同", "stock_codes":["002594.SZ"],
                "source_tier":"news_media"}),
            ),
        ];
        let findings = build_findings(&[code], &relations, &evidence, &HashMap::new());
        let chain = findings[0]["impact_chain"].as_str().unwrap();
        assert!(chain.contains("600000.SH") && chain.contains("制造链"));
        assert_eq!(findings[0]["evidence_confidence"], "高");
        assert_eq!(findings[0]["confidence"], "低");
    }
    #[test]
    fn llm_merge_keeps_local_analysis_and_adds_pending_questions() {
        let base = vec![
            json!({"target":"宁德时代（300750.SZ）", "direction":"不确定", "confidence":"低", "impact_chain":"原始判断", "evidence":[news_evidence(&json!({"title":"公司确认中标", "source_tier":"filing"}))], "pending_checks":[]}),
        ];
        let llm = json!({"notes":["公司已经确认获利"], "findings":[{"target":"300750.SZ",
            "direction":"positive", "confidence":"high", "impact_chain":"订单已经传导到目标公司",
            "evidence_confidence":"高", "pending_checks":["核查公告"]}]});
        let merged = merge_llm_findings(&base, &llm);
        assert_eq!(merged[0]["direction"], "不确定");
        assert_eq!(merged[0]["confidence"], "低");
        assert_eq!(merged[0]["impact_chain"], "原始判断");
        assert_eq!(merged[0]["pending_checks"], json!(["核查公告"]));
        assert!(merged[0].get("evidence_confidence").is_none());
        assert!(merged[0].get("notes").is_none());
        assert!(
            news_llm_system_prompt("cn").contains("仅输出待核查问题")
                && !news_llm_system_prompt("cn").contains("\"direction\"")
        );
        assert!(
            news_llm_system_prompt("hk").contains("仅输出待核查问题")
                && !news_llm_system_prompt("hk").contains("\"impact_chain\"")
        );
    }
}

#[tauri::command]
pub(crate) async fn api_news_rag(app: tauri::AppHandle, payload: Value) -> Result<Value, String> {
    let mut result = crate::runtime::with_heavy_network_permit(
        "api_news_rag",
        crate::news_rag::api_news_rag_impl(app.clone(), payload),
    )
    .await?;
    match crate::research::ingest_news_cache(&app) {
        Ok(_) => crate::research::schedule_research_embeddings(app.clone()),
        Err(error) => {
            let warning = Value::String(format!("research message ingest failed: {error}"));
            if let Some(notes) = result.get_mut("notes").and_then(Value::as_array_mut) {
                notes.push(warning);
            } else {
                result["notes"] = Value::Array(vec![warning]);
            }
        }
    }
    Ok(result)
}
