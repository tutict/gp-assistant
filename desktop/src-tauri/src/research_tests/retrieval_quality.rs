use super::*;

#[test]
fn query_preserves_source_group_coverage_when_top_k_allows_it() {
    let path = temporary_database_path("query-source-group-coverage");
    let store = ResearchStore::open(&path).expect("research store should open");
    store
        .ingest_documents(&[
            json!({
                "document_id": "filing-a",
                "title": "Coverage filing A",
                "content": "coverageprobe",
                "source_tier": "filing"
            }),
            json!({
                "document_id": "filing-b",
                "title": "Coverage filing B",
                "content": "coverageprobe",
                "source_tier": "filing"
            }),
            json!({
                "document_id": "filing-c",
                "title": "Coverage filing C",
                "content": "coverageprobe",
                "source_tier": "filing"
            }),
            json!({
                "document_id": "financial",
                "title": "Coverage financial snapshot",
                "content": "coverageprobe",
                "source_tier": "financial_snapshot"
            }),
            json!({
                "document_id": "news",
                "title": "Coverage news",
                "content": "coverageprobe",
                "source_tier": "news"
            }),
        ])
        .expect("documents should ingest");

    let response = store
        .query(&json!({"query": "coverageprobe", "top_k": 3}))
        .expect("query should succeed");
    let citations = response["citations"]
        .as_array()
        .expect("citations should be an array");

    assert_eq!(citations.len(), 3);
    assert_eq!(
        citations
            .iter()
            .map(|citation| citation["source_tier"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["filing", "financial_snapshot", "news"]
    );
    assert_eq!(citations[0]["source_tier"], "filing");

    drop(store);
    remove_sqlite_files(&path).unwrap();
}

#[test]
fn query_source_coverage_does_not_invent_missing_groups_or_change_small_top_k() {
    let path = temporary_database_path("query-source-group-edge-cases");
    let store = ResearchStore::open(&path).expect("research store should open");
    store
        .ingest_documents(&[
            json!({
                "document_id": "filing-a",
                "title": "Coverage filing A",
                "content": "coverageedgeprobe",
                "source_tier": "filing"
            }),
            json!({
                "document_id": "filing-b",
                "title": "Coverage filing B",
                "content": "coverageedgeprobe",
                "source_tier": "filing"
            }),
            json!({
                "document_id": "news",
                "title": "Coverage news",
                "content": "coverageedgeprobe",
                "source_tier": "news"
            }),
        ])
        .expect("documents should ingest");

    let covered = store
        .query(&json!({"query": "coverageedgeprobe", "top_k": 3}))
        .expect("coverage query should succeed");
    let covered_tiers = covered["citations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|citation| citation["source_tier"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(covered_tiers, vec!["filing", "news", "filing"]);
    assert!(!covered_tiers.contains(&"financial_snapshot"));

    let small = store
        .query(&json!({"query": "coverageedgeprobe", "top_k": 2}))
        .expect("small top-k query should succeed");
    let small_tiers = small["citations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|citation| citation["source_tier"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(small_tiers, vec!["filing", "filing"]);

    drop(store);
    remove_sqlite_files(&path).unwrap();
}

fn embedding_axis(axis: usize) -> Vec<f32> {
    let mut vector = vec![0.0; 512];
    vector[axis] = 1.0;
    vector
}

#[test]
fn stale_embedding_work_cannot_overwrite_replacement_content() {
    let path = temporary_database_path("stale-embedding-publication");
    let store = ResearchStore::open(&path).unwrap();
    let original = json!({"document_id":"replace", "title":"Old forecast",
        "content":"Cobalt delivery surged.", "source_tier":"filing"});
    store.ingest_documents(&[original]).unwrap();
    let old_work = store.pending_embedding_chunks(10).unwrap();
    store
        .ingest_documents(
            &[json!({"document_id":"replace", "title":"Current forecast",
            "content":"Office leases cancelled.", "source_tier":"filing"})],
        )
        .unwrap();
    let current_work = store.pending_embedding_chunks(10).unwrap();
    let current_hash = current_work[0].content_hash.clone();
    store
        .store_embeddings(
            &[(current_work[0].clone(), embedding_axis(1))],
            "test-model",
        )
        .unwrap();
    let delayed = store
        .store_embeddings(&[(old_work[0].clone(), embedding_axis(0))], "test-model")
        .unwrap();
    assert_eq!(delayed["stored"], 0);
    assert!(store.pending_embedding_chunks(10).unwrap().is_empty());
    let (hash, blob): (String, Vec<u8>) = store
        .connection()
        .unwrap()
        .query_row("SELECT content_hash, vector FROM embeddings", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(hash, current_hash);
    assert_eq!(decode_f32_blob(&blob).unwrap(), embedding_axis(1));
    drop(store);
    remove_sqlite_files(&path).unwrap();
}

#[test]
fn title_refresh_invalidates_vectors_and_rejects_delayed_old_title_work() {
    let path = temporary_database_path("title-embedding-publication");
    let store = ResearchStore::open(&path).unwrap();
    let mut document = json!({"document_id":"title", "title":"Old cobalt forecast",
        "content":"Common neutral body.", "source_tier":"filing"});
    store.ingest_documents(&[document.clone()]).unwrap();
    let old_work = store.pending_embedding_chunks(10).unwrap();
    store
        .store_embeddings(&[(old_work[0].clone(), embedding_axis(0))], "test-model")
        .unwrap();
    document["title"] = json!("New office forecast");
    store.ingest_documents(&[document]).unwrap();
    let current_work = store.pending_embedding_chunks(10).unwrap();
    assert_eq!(current_work.len(), 1);
    assert_eq!(current_work[0].content_hash, old_work[0].content_hash);
    assert_eq!(
        current_work[0].text,
        "New office forecast\nCommon neutral body."
    );
    assert_eq!(store.index_status().unwrap()["embedding_count"], 0);
    store
        .store_embeddings(
            &[(current_work[0].clone(), embedding_axis(1))],
            "test-model",
        )
        .unwrap();
    let delayed = store
        .store_embeddings(&[(old_work[0].clone(), embedding_axis(0))], "test-model")
        .unwrap();
    assert_eq!(delayed["stored"], 0);
    assert!(store.pending_embedding_chunks(10).unwrap().is_empty());
    let blob: Vec<u8> = store
        .connection()
        .unwrap()
        .query_row("SELECT vector FROM embeddings", [], |row| row.get(0))
        .unwrap();
    assert_eq!(decode_f32_blob(&blob).unwrap(), embedding_axis(1));
    drop(store);
    remove_sqlite_files(&path).unwrap();
}

#[test]
fn vector_retrieval_excludes_preexisting_mismatched_embeddings() {
    let path = temporary_database_path("mismatched-vector-retrieval");
    let store = ResearchStore::open(&path).unwrap();
    store
        .ingest_documents(
            &[json!({"document_id":"mismatch", "title":"Office forecast",
            "content":"Office leases cancelled.", "source_tier":"filing"})],
        )
        .unwrap();
    let work = store.pending_embedding_chunks(10).unwrap();
    store
        .store_embeddings(&[(work[0].clone(), embedding_axis(0))], "test-model")
        .unwrap();
    // An existing database may already contain a row published by the old race.
    store
        .connection()
        .unwrap()
        .execute("UPDATE embeddings SET content_hash='old-content-hash'", [])
        .unwrap();
    let result = store
        .query_with_vector(&json!({"query":"cobalt"}), Some(&embedding_axis(0)))
        .unwrap();
    assert!(result["citations"].as_array().unwrap().is_empty());
    assert_eq!(store.index_status().unwrap()["embedding_pending_count"], 1);
    drop(store);
    remove_sqlite_files(&path).unwrap();
}

#[test]
fn vector_retrieval_rechecks_scope_and_content_after_a_concurrent_refresh() {
    use rusqlite::functions::FunctionFlags;
    use std::sync::{atomic::AtomicBool, mpsc, Arc};
    use std::time::Duration;

    let mut incorrectly_returned = Vec::new();
    for change in [
        "stock",
        "permission",
        "date",
        "duplicate",
        "content",
        "title",
    ] {
        let path = temporary_database_path(&format!("vector-scope-race-{change}"));
        let store = ResearchStore::open(&path).unwrap();
        let original = json!({"document_id":"scope-race", "title":"Stable title",
            "content":"Neutral body.", "source_tier":"filing", "stock_codes":["600000.SH"],
            "remote_export_allowed":true, "published_at":"2026-11-28"});
        store.ingest_documents(&[original.clone()]).unwrap();
        let work = store.pending_embedding_chunks(10).unwrap();
        store
            .store_embeddings(&[(work[0].clone(), embedding_axis(0))], "test-model")
            .unwrap();
        let mut changed = original;
        match change {
            "stock" => changed["stock_codes"] = json!(["000001.SZ"]),
            "permission" => changed["remote_export_allowed"] = json!(false),
            "date" => changed["published_at"] = json!("2026-11-29"),
            "duplicate" => changed["metadata"] = json!({"news_cache_duplicate_of":"other"}),
            "content" => changed["content"] = json!("Replacement body."),
            "title" => changed["title"] = json!("Replacement title"),
            _ => unreachable!(),
        }
        let (paused_tx, paused_rx) = mpsc::sync_channel(1);
        let (committed_tx, committed_rx) = mpsc::sync_channel(1);
        let first_read = Arc::new(AtomicBool::new(true));
        let connection = store.connection().unwrap();
        // Pause a real cache SELECT at its timestamp normalization boundary.
        connection
            .create_scalar_function(
                "research_timestamp_utc",
                1,
                FunctionFlags::SQLITE_UTF8,
                move |context| {
                    let value = context.get::<Option<String>>(0)?;
                    let normalized = value.as_deref().and_then(|value| {
                        crate::research::time::normalized_research_timestamp(value, false)
                    });
                    if first_read.swap(false, AtomicOrdering::SeqCst) {
                        paused_tx.send(()).unwrap();
                        committed_rx
                            .recv_timeout(Duration::from_secs(5))
                            .expect("concurrent refresh must finish");
                    }
                    Ok(normalized)
                },
            )
            .unwrap();
        let worker_path = path.clone();
        let writer = std::thread::spawn(move || {
            paused_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("cache read must reach the controlled pause");
            let writer_store = ResearchStore::open(&worker_path).unwrap();
            let result = writer_store.ingest_documents(&[changed]);
            committed_tx.send(()).unwrap();
            result.expect("concurrent metadata update should commit");
        });
        let candidates = store
            .vector_candidates(
                &connection,
                &embedding_axis(0),
                Some("600000.SH"),
                true,
                Some("2026-11-28 23:59:59.999999999"),
            )
            .unwrap();
        writer.join().unwrap();
        if !candidates.is_empty() {
            incorrectly_returned.push(change);
        }
        drop(connection);
        drop(store);
        remove_sqlite_files(&path).unwrap();
    }
    assert!(
        incorrectly_returned.is_empty(),
        "returned changed candidates for: {incorrectly_returned:?}"
    );
}

#[test]
fn query_never_evicts_policy_official_behind_lower_tier_diversity_groups() {
    let path = temporary_database_path("query-policy-official-priority");
    let store = ResearchStore::open(&path).expect("research store should open");
    store
        .ingest_documents(&[
            json!({
                "document_id": "policy-1",
                "title": "国务院新能源产业支持政策",
                "content": "policyrankprobe 政策明确支持储能电池发展",
                "source_tier": "policy_official",
                "published_at": "Thu, 24 Dec 2026 09:00:00 GMT"
            }),
            json!({
                "document_id": "filing-1",
                "title": "公司公告",
                "content": "policyrankprobe 公告披露储能订单",
                "source_tier": "filing",
                "published_at": "2026-12-24 09:00:00+08:00"
            }),
            json!({
                "document_id": "fin-1",
                "title": "财务快照",
                "content": "policyrankprobe 毛利率保持稳定",
                "source_tier": "financial_snapshot",
                "published_at": "2026-12-24"
            }),
            json!({
                "document_id": "news-1",
                "title": "媒体报道",
                "content": "policyrankprobe 媒体跟踪储能动态",
                "source_tier": "news",
                "published_at": "2026-12-24 08:00:00"
            }),
        ])
        .unwrap();

    let result = store
        .query(&json!({
            "query": "policyrankprobe",
            "top_k": 3,
            "as_of": "2026-12-24T12:00:00Z"
        }))
        .expect("query with RFC 2822 & offset timestamps must succeed");
    let tiers = result["citations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|citation| citation["source_tier"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(tiers.len(), 3);
    assert_eq!(
        tiers[0], "policy_official",
        "policy_official must occupy the top official slot instead of being evicted: {tiers:?}"
    );

    drop(store);
    remove_sqlite_files(&path).unwrap();
}

#[test]
fn metadata_refresh_indexes_entity_terms_and_prunes_old_rfc2822_news() {
    let path = temporary_database_path("entity-fts-and-rfc2822-retention");
    let store = ResearchStore::open(&path).expect("research store should open");
    store
        .ingest_documents(&[
            json!({
                "document_id": "entity-doc",
                "title": "储能行业跟踪",
                "content": "固定正文内容保持不变",
                "source_tier": "news",
                "entities": ["原始主体"],
                "published_at": "2026-12-24 08:00:00"
            }),
            json!({
                "document_id": "old-rfc2822-news",
                "title": "陈旧新闻",
                "content": "rfc2822retentionprobe 两年前的历史快讯",
                "source_tier": "news_media",
                "published_at": "Mon, 01 Jan 2024 08:00:00 GMT"
            }),
        ])
        .unwrap();

    // Update entities on unchanged content — must index space-separated entity words, not JSON quotes.
    store
        .ingest_documents(&[json!({
            "document_id": "entity-doc",
            "title": "储能行业跟踪",
            "content": "固定正文内容保持不变",
            "source_tier": "news",
            "entities": ["宁德时代", "比亚迪"],
            "published_at": "2026-12-24 08:00:00"
        })])
        .unwrap();

    let found = store
        .query(&json!({"query": "宁德时代", "top_k": 5}))
        .expect("refreshed entity must be searchable via FTS");
    assert_eq!(found["citations"].as_array().unwrap().len(), 1);
    assert_eq!(found["citations"][0]["document_id"], "entity-doc");

    let stale = store
        .query(&json!({"query": "rfc2822retentionprobe", "top_k": 5}))
        .expect("query should succeed");
    assert!(
        stale["citations"].as_array().unwrap().is_empty(),
        "RFC 2822 news older than 365 days must be pruned by retention"
    );

    drop(store);
    remove_sqlite_files(&path).unwrap();
}
