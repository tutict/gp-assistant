# ADR-001: Pre-0.6.5 Financial Information Fetch Optimization & Architecture Decay Governance

- **Status:** accepted
- **Date:** 2026-12-24
- **Scope:** `desktop/src-tauri/src/{news_rag*,news_article_summary.rs,network/,research/,external_data/,sentiment_data.rs,agent_ledger.rs,agent_harness.rs,evolution_personal_learning.rs,market_domain/financial.rs,observe.rs}`, `scripts/rust-architecture/policy.rs`, `desktop/frontend/src/{lib/evolution*.ts,lib/tauri.ts,types/index.ts}`, `docs/rag-agent-governance.md`

## Executive Summary

Before cutting release `0.6.5`, we resolved the primary performance, correctness, and security bottlenecks in the financial information fetching pipeline (moving Windows news transport to reqwest-first with non-blocking kill-on-timeout PowerShell fallback, bounded per-stock/multi-stage concurrency, SSRF/redirect hardening, canonical URL PK deduplication, RFC 2822 downstream compatibility, CDATA/HTML parser fixes, and watermarked HK research store sync) while decomposing `news_rag.rs` into bounded submodules (`news_rag/transport.rs`, `news_rag/llm.rs`). We also fixed the highest-impact pre-0.6.5 architectural decay defects (breaking the `market_domain -> observe` leaf-layer inversion, aligning `quick_agent_v1` ledger metrics & TS types, preserving server-authoritative sentiment validation fields in frontend contract parsing, and unifying private-endpoint redaction) while explicitly recording larger structural refactors (command-registry versioning, monolith decomposition, CSS layering) for post-0.6.5 execution.

## Context & Observed Decay Evidence

1. **Financial fetching bottlenecks & trust-boundary gaps:**
   - `news_rag.rs` previously called synchronous `powershell_http_get_response_with_headers` first on Tokio worker threads, serializing `futures::join!` / `join_all` fetches and ignoring `direct`/`manual` proxy configuration.
   - `network/powershell.rs` used `[System.Net.WebRequest]::Create($u)` without enforcing `http`/`https`, duplicated an 80-line script, and could leak timed-out `powershell.exe` children holding `TRANSPORT_SEMAPHORE` permits.
   - `news_rag.rs` listing-page fallback URLs (`basic.10jqka.com.cn/{digits}/news.html`, `guba.eastmoney.com/list,{digits}.html`) and unmerged canonical URL collisions crashed `external_data/store.rs::replace_domain_batch` with SQLite `UNIQUE constraint failed`.
   - `api_news_rag` hardcoded CN ingestion on Tokio threads even for HK requests; `research/app_store.rs` re-ingested full HK market + news caches on every read and invalidated `VECTOR_CACHE` unconditionally.
   - `parse_public_html_list` walked unbounded ancestors to `<html>` (forging fresh dates on undated links), `clean_html` stripped `<![CDATA[...]]>` RSS content, and RFC 2822 / offset timestamps failed downstream `research/time.rs`, `sentiment_data.rs`, and 365-day retention SQL.
2. **Cumulative pre-0.6.5 architecture decay signals:**
   - **S1 (Change Spread):** `agent_ledger.rs:652` still mapped `"quick"` to `"deterministic_v1"` after PR #3 introduced `"quick_agent_v1"`; `evolutionContracts.ts:513` stripped `validation_id`/`validation_tier`/`formal_scoring_eligible`; `evolutionPolicy.ts` omitted `primary_limit`/`exploration_limit`.
   - **S2 (Responsibility Duplication):** `evolution_personal_learning.rs:88` used ad-hoc substring checks for private hosts instead of `agent_harness::is_loopback_or_private_network_host`; `tauri.ts:678` read raw proxy keys instead of `readNetworkProxySettings`.
   - **S3 (Dependency Cycle & Layer Leakage):** pure leaf `market_domain/financial.rs` called upward into `observe::financial_period_rank`, pulling `market_domain`, `network`, and `market_events` into a 14-module SCC; `scripts/rust-architecture/policy.rs:137` did not forbid leaf references to `crate::observe`/`crate::screening`.
   - **S4 (Patch Stacking):** 6 core Rust files sit near/at their legacy CI ceilings (`observe.rs` 0 headroom, `research_tests.rs` 0, `screening.rs` 6, `market_capabilities.rs` 22, `rig_runtime.rs` 32, `agent_harness.rs` 63), and the frozen 153-command SHA-256 guard (`scripts/check-tauri-composition-root.test.mjs:47-58`) forced `op:` multiplexing in `api_evolution_settings` and `api_sentiment_strategy_save`.
   - **S5 (Concept-to-Structure Drift):** `docs/rag-agent-governance.md` had 3 clauses contradicting current code; version metadata remains `0.6.4` (Android `604`) pending explicit release bump.

## Options Comparison (Global-Optimum Gate)

| Dimension | Option A: Local Patches Only | Option B: Scoped Structural Consolidation (Chosen) | Option C: Full Post-0.6.5 Rewrite Now |
| --- | --- | --- | --- |
| **Architecture Impact** | Keeps all news transport/LLM/parsers inside 4,442-line `news_rag.rs` (risking 4,835 ceiling breach); leaves `market_domain -> observe` cycle and `policy.rs` blind spot intact. | Extracts `news_rag/transport.rs` & `news_rag/llm.rs`, consolidates `runtime::shared_jieba()`, breaks `market_domain -> observe` SCC and enforces it in `policy.rs`, fixes all S1/S2/S3-1/S5-2 bugs while preserving 153 frozen IPC commands & C ABI. | Rewrites 153-command SHA-256 guard, splits `screening.rs`/`observe.rs`/`rig_runtime.rs`/`pages.css`, re-baselines all Playwright screenshots. |
| **Decay Risk** | High — `news_rag.rs` hits ceiling; leaf cycle stays unguarded. | Low — eliminates active bugs and prevents new leaf-layer regressions without destabilizing 0.6.5 release contracts. | Medium-High — high blast radius across frozen fingerprints, C ABI/CI guards, and 92 visual baselines right before 0.6.5. |
| **Change Cost & Reversibility** | Low initial diff, high follow-up maintenance cost. | Moderate diff, cleanly reversible per commit, zero contract/schema breakage. | High diff, requires coordinated CI baseline & governance-policy updates. |

## Decision

Adopt **Option B** for pre-0.6.5 stabilization:
1. Extract `desktop/src-tauri/src/news_rag/transport.rs` and `desktop/src-tauri/src/news_rag/llm.rs`, deduplicate `network/powershell.rs`, and centralize the crate-wide `Jieba` dictionary in `runtime::shared_jieba()`.
2. Break the `market_domain -> observe` leaf inversion by moving pure `financial_period_rank` into `market_domain/financial.rs` (re-exporting in `observe.rs`) and extending `scripts/rust-architecture/policy.rs` to forbid leaf references to `crate::observe` and `crate::screening`.
3. Fix `agent_ledger.rs` (`quick_agent_v1`), `evolution_personal_learning.rs` (unified private-endpoint redaction), `evolutionContracts.ts`/`evolution.ts` (preserve server-authoritative fields & runtime checks), `evolutionPolicy.ts` (align integer/label fields), `tauri.ts` (single proxy-setting reader), and `docs/rag-agent-governance.md` (sync 3 drifted clauses).
4. Keep the 153 frozen Tauri IPC commands and version `0.6.4` untouched until explicit release authorization.

## Deferred Consolidation Roadmap (Post-0.6.5)

The following structural debt is explicitly deferred out of 0.6.5 scope and tracked for the `0.6.6+` architecture hygiene cycle:
1. **IPC Command Manifest Versioning (S4-1):** Replace the exact 153-command SHA-256 lock in `scripts/check-tauri-composition-root.test.mjs:47-58` with a non-regression baseline check + versioned manifest so the 5 `op:`-multiplexed operations in `api_evolution_settings` and `api_sentiment_strategy_save` become first-class Tauri commands.
2. **Zero/Tight-Headroom Rust Monolith Decomposition (S4-2, S4-3):** Split `observe.rs`, `screening.rs`, `rig_runtime.rs`, `market_capabilities.rs`, `agent_harness.rs`, and `hk_market.rs` into bounded submodules; relocate trend/backtest helpers out of `screening_financial_overlay.rs:114-167` (with coordinated `governance-policy.json` descriptor update); decompose `rig_runtime/task_plan.rs` and organize `evolution_*.rs` under `evolution/`.
3. **Remaining Rust Cross-Module Cycles (S3-2, S3-4):** Break `evolution <-> rig_runtime` via callback/trait inversion, extract a non-command backtest service callable from `evolution_sentiment_validation.rs`, and untangle `news_rag <-> research`, `external_data <-> market/hk_market`, `cn_market <-> market`, and `hk_market <-> hk_research`.
4. **Frontend CSS Layering & Orphan Cleanup (S3-3, S4-5, S5-3):** Move `*-desk.css` out of `layer(responsive)` into `layer(pages)` (with Playwright baseline refresh), dismantle `pages.css` (6,556 lines / ~90 `!important`), retire `contracts.ts` module augmentation, and remove verified-unused frontend panels (`HkMarketPanel.tsx`, `HkUnavailablePanel.tsx`, `MarketCapabilityPopover.tsx`, `researchRefresh.ts`).

## Pre-Release 0.6.5 Checklist (Still Pending Explicit Release Authorization)

- Bump all 13 versioned files tracked by `scripts/check-version-consistency.mjs` from `0.6.4` (`versionCode: 604`) to `0.6.5` (`versionCode: 605`).
- Update `README.md` version references and author `docs/release-notes-v0.6.5.md`.
