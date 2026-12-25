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
            while !stopped.load(AtomicOrdering::Relaxed) && std::time::Instant::now() < deadline {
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
                let headers =
                    format!("HTTP/1.1 {status} Fixture\r\n{content_type}Connection: close\r\n\r\n");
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
    let cached =
        json!({"id":"same","title":"腾讯招聘","summary":"腾讯招聘","remote_export_allowed":false});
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
        &[json!({"title":"华安证券消息","content":"证券业务进展。","date":"2026-11-12 09:00:00"})],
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
    let recent_day = (chrono::Utc::now().date_naive() - chrono::Duration::days(1))
        .format("%Y-%m-%d")
        .to_string();
    let published_at = format!("{recent_day} 09:00:00");
    let url = format!("https://finance.sina.com.cn/stock/s/{recent_day}/doc-cn-fixture.shtml");
    let cached = json!({"id":"cn-cached","title":"华安证券发布业务进展","summary":"华安证券发布业务进展",
            "article_summary":"证券经纪和资产管理业务持续发展。","article_summary_status":"available",
            "article_summary_fetched_at_epoch_ms":1794448920000_i64,"fetched_at_epoch_ms":1794448800000_i64,
            "published_at":published_at,"stock_codes":["600909.SH"],
            "url":url});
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
        include_str!("../../testdata/sina-cn-stock-news.html"),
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
    let html = include_str!("../../testdata/sina-hk-stock-news.html");
    let listing_url =
        "https://vip.stock.finance.sina.com.cn/corp/go.php/vCB_AllNewsStock/symbol/hk00700.phtml";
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
        serde_json::from_str(include_str!("../../testdata/eastmoney-hk-news.json")).unwrap();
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
        read_news_cache_items_for_market(&cn_path, crate::external_data::Market::Global).unwrap()
            [0]["stock_codes"][0],
        "00700.SH"
    );
    assert_eq!(
        read_news_cache_items_for_market(&hk_path, crate::external_data::Market::HongKong).unwrap()
            [0]["stock_codes"][0],
        "00700.HK"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn ths_linkage_news_parser_extracts_media_items() {
    let stock = json!({"code":"000100.SZ", "name":"TCL科技", "industry":"面板"});
    let relations =
        relation_map(&[json!({"target_code":"000100.SZ", "relation_type":"manufacturing_chain"})]);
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
    let findings = build_stock_news_findings(std::slice::from_ref(&code), &all_evidence, &stocks);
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

#[test]
fn public_feed_unwraps_cdata_and_unescapes_entities() {
    let xml = r#"
        <rss><channel>
          <item>
            <title><![CDATA[第一财经：A&amp;B &quot;新能源&quot; 政策落地（PE < 15 且 ROE > 12%）]]></title>
            <link>https://www.yicai.com/news/1001.html</link>
            <description><![CDATA[<p>扣非增速 < 10%，工信部发布最新支持方案</p>]]></description>
            <pubDate>Thu, 24 Dec 2026 09:00:00 GMT</pubDate>
          </item>
        </channel></rss>
    "#;
    let items = parse_public_feed(xml, "第一财经", SOURCE_TIER_NEWS_MEDIA, 5);
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0]["title"],
        "第一财经：A&B \"新能源\" 政策落地（PE < 15 且 ROE > 12%）"
    );
    assert_eq!(
        items[0]["summary"],
        "扣非增速 < 10%，工信部发布最新支持方案"
    );
    assert!(items[0].get("published_at_epoch_ms").is_none());
    assert_eq!(
        parse_time_epoch_millis("Thu, 24 Dec 2026 09:00:00 GMT"),
        published_item_epoch(&items[0])
    );
    assert_eq!(
        item_epoch(&items[0]),
        published_item_epoch(&items[0]).unwrap()
    );
}

#[test]
fn public_html_list_does_not_forge_dates_from_page_ancestors() {
    let html = r#"
        <html><body>
          <header><span>2026-12-24 08:00:00</span></header>
          <ul>
            <li><span class="date">2026-12-23 10:00:00</span><a href="/policy/valid">有效政策解读正文标题</a></li>
            <li><a href="/about/platform">平台介绍与免责声明条款</a></li>
          </ul>
        </body></html>
    "#;
    let items = parse_public_html_list(
        html,
        "https://example.com/",
        "示例媒体",
        SOURCE_TIER_NEWS_MEDIA,
        10,
    );
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["title"], "有效政策解读正文标题");
}

#[test]
fn merge_and_write_deduplicates_canonical_url_collisions_and_unions_stock_codes() {
    let first = json!({
        "title": "工信部发布锂电产业规划",
        "summary": "工信部发布锂电产业规划",
        "source": "第一财经",
        "source_tier": SOURCE_TIER_NEWS_MEDIA,
        "published_at": "2026-12-24 09:00:00",
        "url": "https://www.yicai.com/news/9001.html?utm_source=rss",
        "stock_codes": ["300750.SZ"],
        "mapped_stock_codes": ["300750.SZ"],
        "article_summary": "工信部明确提出支持动力电池和储能电池产业链协同升级。",
        "article_summary_status": "available"
    });
    let second = json!({
        "title": "工信部发布锂电产业规划（修订标题）",
        "summary": "工信部发布锂电产业规划（修订标题）",
        "source": "第一财经",
        "source_tier": SOURCE_TIER_NEWS_MEDIA,
        "published_at": "2026-12-24 09:05:00",
        "url": "https://www.yicai.com/news/9001.html?utm_medium=web",
        "stock_codes": ["002594.SZ"],
        "mapped_stock_codes": ["002594.SZ"]
    });
    let merged = merge_news_items(vec![first.clone()], vec![second.clone()]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0]["stock_codes"], json!(["300750.SZ", "002594.SZ"]));
    assert_eq!(
        merged[0]["mapped_stock_codes"],
        json!(["300750.SZ", "002594.SZ"])
    );
    assert_eq!(merged[0]["article_summary_status"], "available");

    let evidence = news_evidence(&merged[0]);
    assert_eq!(evidence["article_summary_status"], "available");
    assert!(evidence["article_summary"]
        .as_str()
        .unwrap()
        .contains("动力电池"));

    // Writing unmerged colliding items directly into SQLite must not crash with UNIQUE constraint failed.
    let unique_id = NEWS_CACHE_TMP_COUNTER.fetch_add(1, AtomicOrdering::SeqCst);
    let root = env::temp_dir().join(format!(
        "gp-news-pk-collision-{}-{unique_id}",
        std::process::id()
    ));
    let cache_path = root.join("news").join("news-cache.json");
    write_news_cache_items_for_market(
        &cache_path,
        &[first, second],
        crate::external_data::Market::Global,
    )
    .expect("colliding canonical URLs must persist cleanly");
    let reloaded =
        read_news_cache_items_for_market(&cache_path, crate::external_data::Market::Global)
            .unwrap();
    assert_eq!(reloaded.len(), 1);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn ths_and_guba_parsers_drop_undated_items_and_avoid_listing_url_collisions() {
    let ths_html = r#"<div style="display:none" id="linkagedata">[
        {"seq":1,"ctime":1782176731,"title":"同花顺快讯A","source":"同花顺iNews","stocks":"000100"},
        {"seq":2,"ctime":1782176800,"title":"同花顺快讯B","source":"同花顺iNews","stocks":"000100"},
        {"seq":3,"title":"无时间戳旧消息","source":"同花顺iNews","stocks":"000100"}
    ]</div>"#;
    let stock = json!({"code": "000100.SZ", "name": "TCL科技", "industry": "光学光电子"});
    let cutoff = parse_time_epoch_millis("2026-06-01 00:00:00").unwrap();
    let ths_items = parse_ths_linkage_news(ths_html, &stock, &HashMap::new(), cutoff, 10);
    assert_eq!(ths_items.len(), 2);
    assert!(ths_items[0]["url"].is_null());
    assert!(ths_items[1]["url"].is_null());
    assert_eq!(
        ths_items[0]["source_url"],
        "https://basic.10jqka.com.cn/000100/news.html"
    );
    let records =
        news_items_to_external_records_for_market(ths_items, crate::external_data::Market::Global);
    assert_eq!(records.len(), 2);
    assert_ne!(records[0].entity_key, records[1].entity_key);

    let guba_html = r#"<script>var article_list={"re":[
        {"post_title":"股吧讨论A","post_publish_time":"2026-06-25 10:00:00","stockbar_code":"000100"},
        {"post_title":"股吧讨论B","post_publish_time":"2026-06-25 11:00:00","stockbar_code":"000100"},
        {"post_title":"无日期旧帖","stockbar_code":"000100"}
    ]};</script>"#;
    let guba_items = parse_guba_article_list(guba_html, &stock, &HashMap::new(), cutoff, 10);
    assert_eq!(guba_items.len(), 2);
    assert!(guba_items[0]["url"].is_null());
    assert!(guba_items[1]["url"].is_null());
}

#[test]
fn transport_ssrf_and_debug_note_and_secret_redaction_guards_hold() {
    assert!(validate_public_source_url("https://[::ffff:127.0.0.1]/feed").is_err());
    assert!(validate_public_source_url("https://[::1]/feed").is_err());
    assert!(validate_public_source_url("https://localhost./feed").is_err());
    assert!(validate_public_source_url("https://100.64.0.1/feed").is_err());
    assert!(validate_guba_url("https://guba.eastmoney.com/news,000100,123.html").is_ok());
    assert!(validate_guba_url("file:///C:/Windows/win.ini").is_err());
    assert!(validate_guba_url("https://evil.example.com/news,000100,123.html").is_err());
    assert!(is_debug_news_note(
        "消息缓存：C:\\Users\\demo\\news-cache-hk.json。"
    ));
    let iso = current_iso_like();
    assert!(
        parse_time_epoch_millis(&iso).is_some(),
        "current_iso_like must emit a parseable ISO timestamp, got {iso}"
    );
    let redacted = redact_secret_with_key(
        "failed with sk-live-secret-token-99999",
        Some("sk-live-secret-token-99999"),
    );
    assert!(!redacted.contains("sk-live-secret-token-99999"));
    assert!(!allows_powershell_fallback(Some(
        &json!({"proxy_mode": "manual", "proxy_url": "http://127.0.0.1:7890"})
    )));
    assert!(!allows_powershell_fallback(Some(
        &json!({"proxy_mode": "direct"})
    )));
    assert_eq!(
        parse_news_time("2026-12-24 09:00:00+08:00"),
        "2026-12-24 09:00:00+08:00"
    );
    assert_eq!(parse_news_time("2026-12-24 a星期三"), "2026-12-24 00:00:00");
}
