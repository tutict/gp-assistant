use rusqlite::{params, types::Type, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

use crate::agent_ledger;

const MAX_PROFILE_RULES: usize = 100;
const MAX_RULE_CHARS: usize = 800;
const MAX_REVIEW_CHARS: usize = 24_000;
const MAX_STRATEGIES: usize = 100;
const MAX_SUPPRESSED_KINDS: usize = 100;
const MAX_PERSONAL_LEARNING_SAMPLES: usize = 500;
const MAX_PERSONAL_LEARNING_VERSIONS: usize = 50;
const MAX_PERSONAL_METHOD_CHARS: usize = 2_048;
const DEFAULT_USER_SCOPE_ID: &str = "local-default";
const EVOLUTION_SCHEMA_VERSION: i64 = 3;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct EvolutionSettings {
    pub enabled: bool,
    pub coach_mode: bool,
    pub local_only: bool,
    pub review_trigger: String,
    pub retain_raw_conversation: bool,
    pub profile_version: i64,
    #[serde(default)]
    pub personal_learning_enabled: bool,
    #[serde(default)]
    pub learning_paused: bool,
    #[serde(default)]
    pub allow_remote_learning_llm: bool,
    #[serde(default = "default_user_scope_id")]
    pub user_scope_id: String,
    #[serde(default)]
    pub active_learning_version_id: Option<String>,
}

fn default_user_scope_id() -> String {
    DEFAULT_USER_SCOPE_ID.to_string()
}

impl Default for EvolutionSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            coach_mode: false,
            local_only: true,
            review_trigger: "explicit".into(),
            retain_raw_conversation: false,
            profile_version: 0,
            personal_learning_enabled: false,
            learning_paused: false,
            allow_remote_learning_llm: false,
            user_scope_id: DEFAULT_USER_SCOPE_ID.into(),
            active_learning_version_id: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ActivePersonalLearning {
    pub enabled: bool,
    pub paused: bool,
    pub allow_remote_learning_llm: bool,
    pub user_scope_id: String,
    pub version_id: Option<String>,
    pub source_kind: Option<String>,
    pub method_body: Option<String>,
}

fn evolution_path(app: &AppHandle) -> Result<PathBuf, String> {
    let mut root = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("failed to resolve evolution directory: {error}"))?;
    root.push("evolution");
    root.push("self-evolution.sqlite");
    Ok(root)
}

pub(crate) struct EvolutionStore {
    connection: Connection,
}

#[derive(Clone, Debug)]
pub(crate) struct EvolutionRuleSnapshot {
    pub(crate) rule_id: String,
    pub(crate) version: i64,
    pub(crate) statement: String,
}

fn schema_version(connection: &Connection) -> Result<i64, String> {
    connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|error| error.to_string())
}

fn initialize_schema(connection: &mut Connection) -> Result<(), String> {
    let version = schema_version(connection)?;
    if version > EVOLUTION_SCHEMA_VERSION {
        return Err(format!(
            "evolution schema version {version} is newer than supported version {EVOLUTION_SCHEMA_VERSION}"
        ));
    }
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    transaction
        .execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE IF NOT EXISTS evolution_settings(
               id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
               coach_mode INTEGER NOT NULL DEFAULT 0, local_only INTEGER NOT NULL DEFAULT 1,
               review_trigger TEXT NOT NULL DEFAULT 'explicit', retain_raw_conversation INTEGER NOT NULL DEFAULT 0,
               profile_version INTEGER NOT NULL DEFAULT 0
             );
             INSERT OR IGNORE INTO evolution_settings(id) VALUES(1);
             CREATE TABLE IF NOT EXISTS evolution_reviews(
               review_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT,
               status TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS evolution_rules(
               rule_id TEXT PRIMARY KEY, kind TEXT NOT NULL, statement TEXT NOT NULL,
               source_review_id TEXT NOT NULL, evidence_refs_json TEXT NOT NULL,
               status TEXT NOT NULL, version INTEGER NOT NULL, confirmed_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS evolution_suppressions(
               kind TEXT PRIMARY KEY, statement TEXT NOT NULL, source_review_id TEXT NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS sentiment_strategies(
               strategy_id TEXT PRIMARY KEY, name TEXT NOT NULL, stage TEXT NOT NULL,
               market_regime TEXT, payload_json TEXT NOT NULL, status TEXT NOT NULL,
               version INTEGER NOT NULL, created_at INTEGER NOT NULL, source_analysis_id TEXT
             );
             CREATE TABLE IF NOT EXISTS sentiment_strategy_versions(
               strategy_id TEXT NOT NULL, version INTEGER NOT NULL, payload_json TEXT NOT NULL,
               status TEXT NOT NULL, created_at INTEGER NOT NULL,
               PRIMARY KEY(strategy_id, version)
             );
             INSERT OR IGNORE INTO sentiment_strategy_versions(strategy_id,version,payload_json,status,created_at)
               SELECT strategy_id,version,payload_json,status,created_at FROM sentiment_strategies;
             CREATE TABLE IF NOT EXISTS personal_learning_samples(
               sample_id TEXT PRIMARY KEY,
               user_scope_id TEXT NOT NULL,
               run_id TEXT NOT NULL,
               conversation_id TEXT NOT NULL,
               mode TEXT NOT NULL,
               profile_id TEXT NOT NULL,
               question_redacted TEXT NOT NULL,
               tool_trajectory_json TEXT NOT NULL,
               evidence_refs_json TEXT NOT NULL,
               quality_signal_kind TEXT NOT NULL,
               correction_text TEXT,
               feedback_label TEXT,
               created_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_pl_samples_scope_time
               ON personal_learning_samples(user_scope_id, created_at);
             CREATE TABLE IF NOT EXISTS personal_learning_versions(
               version_id TEXT PRIMARY KEY,
               user_scope_id TEXT NOT NULL,
               profile_id TEXT NOT NULL,
               base_prompt_version TEXT NOT NULL,
               status TEXT NOT NULL,
               source_kind TEXT NOT NULL,
               method_body TEXT NOT NULL,
               rule_ids_json TEXT NOT NULL,
               train_sample_ids_json TEXT NOT NULL,
               val_sample_ids_json TEXT NOT NULL,
               split_strategy TEXT NOT NULL,
               eval_summary_json TEXT NOT NULL,
               gate_passed INTEGER NOT NULL,
               gate_reasons_json TEXT NOT NULL,
               remote_llm_used INTEGER NOT NULL DEFAULT 0,
               created_at INTEGER NOT NULL,
               applied_at INTEGER,
               rolled_back_from TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_pl_versions_scope_time
               ON personal_learning_versions(user_scope_id, created_at DESC);
             CREATE TABLE IF NOT EXISTS sentiment_validations(
               validation_id TEXT PRIMARY KEY,
               source_analysis_id TEXT NOT NULL,
               market TEXT NOT NULL,
               payload_hash TEXT NOT NULL,
               stage TEXT NOT NULL,
               date_range TEXT NOT NULL,
               baseline_json TEXT NOT NULL,
               candidate_json TEXT NOT NULL,
               criteria_json TEXT NOT NULL,
               changes_json TEXT NOT NULL,
               passed INTEGER NOT NULL,
               gate_reasons_json TEXT NOT NULL,
               validation_tier TEXT NOT NULL,
               formal_scoring_eligible INTEGER NOT NULL DEFAULT 0,
               created_at INTEGER NOT NULL
             );
            ",
        )
        .map_err(|error| error.to_string())?;
    let mut existing_cols = HashSet::new();
    {
        let mut stmt = transaction
            .prepare("PRAGMA table_info(evolution_settings)")
            .map_err(|error| error.to_string())?;
        let cols = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|error| error.to_string())?;
        for col in cols {
            existing_cols.insert(col.map_err(|error| error.to_string())?);
        }
    }
    for (col, ddl) in [
        (
            "personal_learning_enabled",
            "ALTER TABLE evolution_settings ADD COLUMN personal_learning_enabled INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "learning_paused",
            "ALTER TABLE evolution_settings ADD COLUMN learning_paused INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "allow_remote_learning_llm",
            "ALTER TABLE evolution_settings ADD COLUMN allow_remote_learning_llm INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "user_scope_id",
            "ALTER TABLE evolution_settings ADD COLUMN user_scope_id TEXT NOT NULL DEFAULT 'local-default'",
        ),
        (
            "active_learning_version_id",
            "ALTER TABLE evolution_settings ADD COLUMN active_learning_version_id TEXT",
        ),
    ] {
        if !existing_cols.contains(col) {
            transaction
                .execute(ddl, [])
                .map_err(|error| error.to_string())?;
        }
    }
    let mut rule_cols = HashSet::new();
    {
        let mut stmt = transaction
            .prepare("PRAGMA table_info(evolution_rules)")
            .map_err(|error| error.to_string())?;
        let cols = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|error| error.to_string())?;
        for col in cols {
            rule_cols.insert(col.map_err(|error| error.to_string())?);
        }
    }
    if !rule_cols.contains("user_scope_id") {
        transaction
            .execute(
                "ALTER TABLE evolution_rules ADD COLUMN user_scope_id TEXT NOT NULL DEFAULT 'local-default'",
                [],
            )
            .map_err(|error| error.to_string())?;
    }
    if version < 3 {
        transaction
            .execute(
                "UPDATE evolution_settings SET personal_learning_enabled = CASE WHEN enabled != 0 THEN 1 ELSE personal_learning_enabled END WHERE id=1",
                [],
            )
            .map_err(|error| error.to_string())?;
    }
    transaction
        .pragma_update(None, "user_version", EVOLUTION_SCHEMA_VERSION)
        .map_err(|error| error.to_string())?;
    transaction.commit().map_err(|error| error.to_string())
}

impl EvolutionStore {
    pub(crate) fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut connection = Connection::open(path).map_err(|error| error.to_string())?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|error| error.to_string())?;
        initialize_schema(&mut connection)?;
        Ok(Self { connection })
    }

    fn settings(&self) -> Result<EvolutionSettings, String> {
        self.connection
            .query_row(
                "SELECT enabled,coach_mode,local_only,review_trigger,
                        retain_raw_conversation,profile_version,
                        personal_learning_enabled,learning_paused,
                        allow_remote_learning_llm,user_scope_id,active_learning_version_id
                 FROM evolution_settings WHERE id=1",
                [],
                |row| {
                    Ok(EvolutionSettings {
                        enabled: row.get::<_, i64>(0)? != 0,
                        coach_mode: row.get::<_, i64>(1)? != 0,
                        local_only: row.get::<_, i64>(2)? != 0,
                        review_trigger: row.get(3)?,
                        retain_raw_conversation: row.get::<_, i64>(4)? != 0,
                        profile_version: row.get(5)?,
                        personal_learning_enabled: row.get::<_, i64>(6)? != 0,
                        learning_paused: row.get::<_, i64>(7)? != 0,
                        allow_remote_learning_llm: row.get::<_, i64>(8)? != 0,
                        user_scope_id: row
                            .get::<_, Option<String>>(9)?
                            .filter(|value| !value.trim().is_empty())
                            .unwrap_or_else(default_user_scope_id),
                        active_learning_version_id: row.get(10)?,
                    })
                },
            )
            .map_err(|error| error.to_string())
    }

    fn update_settings(&self, value: &Value) -> Result<EvolutionSettings, String> {
        let current = self.settings()?;
        let personal_learning_enabled = value
            .get("personal_learning_enabled")
            .and_then(Value::as_bool)
            .or_else(|| value.get("enabled").and_then(Value::as_bool))
            .unwrap_or(current.personal_learning_enabled);
        let enabled = value
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(personal_learning_enabled);
        let coach_mode = value
            .get("coach_mode")
            .and_then(Value::as_bool)
            .unwrap_or(personal_learning_enabled);
        let learning_paused = value
            .get("learning_paused")
            .and_then(Value::as_bool)
            .unwrap_or(current.learning_paused);
        let allow_remote_learning_llm = value
            .get("allow_remote_learning_llm")
            .and_then(Value::as_bool)
            .unwrap_or(current.allow_remote_learning_llm);
        let local_only = !allow_remote_learning_llm;
        self.connection
            .execute(
                "UPDATE evolution_settings SET enabled=?1,coach_mode=?2,
                 local_only=?3,review_trigger='explicit',retain_raw_conversation=0,
                 personal_learning_enabled=?4,learning_paused=?5,allow_remote_learning_llm=?6 WHERE id=1",
                params![
                    enabled as i64,
                    coach_mode as i64,
                    local_only as i64,
                    personal_learning_enabled as i64,
                    learning_paused as i64,
                    allow_remote_learning_llm as i64
                ],
            )
            .map_err(|error| error.to_string())?;
        self.settings()
    }

    fn rules(&self) -> Result<Vec<Value>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT rule_id,kind,statement,source_review_id,evidence_refs_json,
                    status,version,confirmed_at
             FROM evolution_rules
             WHERE status != 'deleted'
             ORDER BY confirmed_at DESC LIMIT ?1",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement.query_map([MAX_PROFILE_RULES as i64], |row| {
            let evidence_refs: String = row.get(4)?;
            Ok(json!({
                "rule_id": row.get::<_, String>(0)?,
                "kind": row.get::<_, String>(1)?,
                "statement": row.get::<_, String>(2)?,
                "source_review_id": row.get::<_, String>(3)?,
                "evidence_refs": serde_json::from_str::<Value>(&evidence_refs).map_err(|error| rusqlite::Error::FromSqlConversionFailure(4, Type::Text, Box::new(error)))?,
                "status": row.get::<_, String>(5)?,
                "version": row.get::<_, i64>(6)?,
                "confirmed_at": row.get::<_, i64>(7)?,
            }))
        }).map_err(|error| error.to_string())?;
        rows.map(|row| row.map_err(|error| error.to_string()))
            .collect()
    }

    fn active_rule_snapshots(
        &self,
        selected_rules: &[(String, i64)],
    ) -> Result<Vec<EvolutionRuleSnapshot>, String> {
        if selected_rules.is_empty() {
            return Ok(Vec::new());
        }
        if selected_rules.len() > MAX_PROFILE_RULES {
            return Err("too many selected research rules".to_string());
        }

        let unique_ids = selected_rules
            .iter()
            .map(|(id, _)| id)
            .collect::<HashSet<_>>();
        if unique_ids.len() != selected_rules.len() {
            return Err("selected research rule IDs must be unique".to_string());
        }

        let placeholders = (1..=selected_rules.len())
            .map(|index| format!("?{index}"))
            .collect::<Vec<_>>()
            .join(",");
        let query = format!(
            "SELECT rule_id,version,statement FROM evolution_rules \
             WHERE status='active' AND rule_id IN ({placeholders})"
        );
        let mut statement = self
            .connection
            .prepare(&query)
            .map_err(|error| error.to_string())?;
        let rule_ids = selected_rules.iter().map(|(id, _)| id).collect::<Vec<_>>();
        let rows = statement
            .query_map(rusqlite::params_from_iter(rule_ids), |row| {
                Ok(EvolutionRuleSnapshot {
                    rule_id: row.get(0)?,
                    version: row.get(1)?,
                    statement: row.get(2)?,
                })
            })
            .map_err(|error| error.to_string())?;

        let mut snapshots = HashMap::with_capacity(selected_rules.len());
        for row in rows {
            let snapshot = row.map_err(|error| error.to_string())?;
            snapshots.insert(snapshot.rule_id.clone(), snapshot);
        }
        if snapshots.len() != selected_rules.len() {
            return Err("one or more selected research rules are missing or inactive".to_string());
        }

        selected_rules
            .iter()
            .map(|(rule_id, expected_version)| {
                let snapshot = snapshots.remove(rule_id).ok_or_else(|| {
                    "one or more selected research rules are missing or inactive".to_string()
                })?;
                if snapshot.version != *expected_version {
                    return Err(
                        "one or more selected research rules changed after confirmation"
                            .to_string(),
                    );
                }
                Ok(snapshot)
            })
            .collect()
    }

    fn suppressed_kinds(&self) -> Result<Vec<String>, String> {
        let mut statement = self
            .connection
            .prepare("SELECT kind FROM evolution_suppressions ORDER BY created_at DESC LIMIT ?1")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([MAX_SUPPRESSED_KINDS as i64], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        rows.map(|row| row.map_err(|error| error.to_string()))
            .collect()
    }

    fn profile(&self) -> Result<Value, String> {
        let settings = self.settings()?;
        Ok(json!({
            "settings": settings,
            "profile_version": settings.profile_version,
            "rules": self.rules()?,
            "suppressed_kinds": self.suppressed_kinds()?,
        }))
    }

    fn reset_profile(&self) -> Result<Value, String> {
        self.connection
            .execute(
                "UPDATE evolution_rules SET status='deleted' WHERE status != 'deleted'",
                [],
            )
            .map_err(|error| error.to_string())?;
        self.connection
            .execute("DELETE FROM evolution_suppressions", [])
            .map_err(|error| error.to_string())?;
        self.connection
            .execute(
                "UPDATE evolution_settings SET profile_version=profile_version+1 WHERE id=1",
                [],
            )
            .map_err(|error| error.to_string())?;
        self.profile()
    }

    fn confirm_rule(&self, payload: &Value) -> Result<Value, String> {
        let statement = payload
            .get("statement")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.chars().count() <= MAX_RULE_CHARS)
            .ok_or("rule statement is empty or too long")?;
        let review_id = payload
            .get("source_review_id")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or("source_review_id is required")?;
        let kind = payload
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("research_process");
        if self.suppressed_kinds()?.iter().any(|item| item == kind) {
            return Err("this research rule kind is suppressed; resume suggestions first".into());
        }
        let evidence_refs = payload
            .get("evidence_refs")
            .cloned()
            .unwrap_or_else(|| json!([]));
        if !evidence_refs.is_array() || evidence_refs.as_array().map_or(true, Vec::is_empty) {
            return Err("confirmed evolution rules require evidence_refs".into());
        }
        let rule_id = payload
            .get("rule_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .ok_or("rule_id is required")?;
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let version: i64 = transaction
            .query_row(
                "SELECT profile_version+1 FROM evolution_settings WHERE id=1",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        transaction.execute(
            "INSERT OR REPLACE INTO evolution_rules
             (rule_id,kind,statement,source_review_id,evidence_refs_json,status,version,confirmed_at)
             VALUES(?1,?2,?3,?4,?5,'active',?6,?7)",
            params![rule_id,kind,statement,review_id,evidence_refs.to_string(),version,agent_ledger::current_epoch_millis()],
        ).map_err(|error| error.to_string())?;
        transaction
            .execute(
                "UPDATE evolution_settings SET profile_version=?1 WHERE id=1",
                [version],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
        self.profile()
    }

    fn edit_rule(&self, payload: &Value) -> Result<Value, String> {
        let rule_id = payload
            .get("rule_id")
            .and_then(Value::as_str)
            .ok_or("rule_id is required")?;
        let statement = payload
            .get("statement")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.chars().count() <= MAX_RULE_CHARS)
            .ok_or("rule statement is empty or too long")?;
        let evidence_refs = payload
            .get("evidence_refs")
            .cloned()
            .unwrap_or_else(|| json!([]));
        if !evidence_refs.is_array() || evidence_refs.as_array().map_or(true, Vec::is_empty) {
            return Err("edited rules require evidence_refs".into());
        }
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let version: i64 = transaction
            .query_row(
                "SELECT profile_version+1 FROM evolution_settings WHERE id=1",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        let changed = transaction.execute(
            "UPDATE evolution_rules SET statement=?1,evidence_refs_json=?2,version=?3,confirmed_at=?4 WHERE rule_id=?5",
            params![statement,evidence_refs.to_string(),version,agent_ledger::current_epoch_millis(),rule_id],
        ).map_err(|error| error.to_string())?;
        if changed == 0 {
            return Err("rule not found".into());
        }
        transaction
            .execute(
                "UPDATE evolution_settings SET profile_version=?1 WHERE id=1",
                [version],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
        self.profile()
    }

    fn set_rule_status(&self, rule_id: &str, status: &str) -> Result<Value, String> {
        if !matches!(status, "active" | "paused" | "never_suggested" | "deleted") {
            return Err("invalid rule status".into());
        }
        self.connection
            .execute(
                "UPDATE evolution_rules SET status=?1 WHERE rule_id=?2",
                params![status, rule_id],
            )
            .map_err(|error| error.to_string())?;
        self.connection
            .execute(
                "UPDATE evolution_settings SET profile_version=profile_version+1 WHERE id=1",
                [],
            )
            .map_err(|error| error.to_string())?;
        self.profile()
    }

    fn suppress_kind(&self, payload: &Value) -> Result<Value, String> {
        let kind = payload
            .get("kind")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("kind is required")?;
        let statement = payload
            .get("statement")
            .and_then(Value::as_str)
            .unwrap_or("");
        let review_id = payload
            .get("source_review_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        self.connection.execute("INSERT OR REPLACE INTO evolution_suppressions(kind,statement,source_review_id,created_at) VALUES(?1,?2,?3,?4)", params![kind,statement,review_id,agent_ledger::current_epoch_millis()]).map_err(|error| error.to_string())?;
        self.connection
            .execute(
                "UPDATE evolution_settings SET profile_version=profile_version+1 WHERE id=1",
                [],
            )
            .map_err(|error| error.to_string())?;
        self.profile()
    }

    fn unsuppress_kind(&self, kind: &str) -> Result<Value, String> {
        self.connection
            .execute("DELETE FROM evolution_suppressions WHERE kind=?1", [kind])
            .map_err(|error| error.to_string())?;
        self.connection.execute("UPDATE evolution_rules SET status='active' WHERE kind=?1 AND status='never_suggested'", [kind]).map_err(|error| error.to_string())?;
        self.connection
            .execute(
                "UPDATE evolution_settings SET profile_version=profile_version+1 WHERE id=1",
                [],
            )
            .map_err(|error| error.to_string())?;
        self.profile()
    }

    fn save_review(&self, id: &str, payload: &Value) -> Result<(), String> {
        let text = serde_json::to_string(payload).map_err(|error| error.to_string())?;
        if text.len() > MAX_REVIEW_CHARS * 4 {
            return Err("review payload is too large".into());
        }
        self.connection.execute("INSERT OR REPLACE INTO evolution_reviews(review_id,run_id,conversation_id,status,payload_json,created_at) VALUES(?1,?2,?3,'draft',?4,?5)", params![id,payload.get("run_id").and_then(Value::as_str).unwrap_or(""),payload.get("conversation_id").and_then(Value::as_str),text,agent_ledger::current_epoch_millis()]).map_err(|error| error.to_string())?;
        Ok(())
    }
}

const ALLOWED_SENTIMENT_STAGES: [&str; 5] = ["过热", "降温", "中性／分歧", "低迷", "修复"];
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

fn sentiment_validation_hash(stage: &str, changes: &[Value], criteria: &Value) -> String {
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

fn validate_sentiment_changes_and_criteria(
    stage: &str,
    changes: &[Value],
    baseline_criteria: Option<&Value>,
    candidate_criteria: &Value,
    allow_empty_changes_for_legacy_rollback: bool,
) -> Result<Value, String> {
    if !ALLOWED_SENTIMENT_STAGES.contains(&stage) {
        return Err(format!("invalid or insufficient-evidence sentiment stage: {stage}"));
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

fn evaluate_sentiment_backtest_gates(baseline: &Value, candidate: &Value) -> (bool, Vec<String>) {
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

impl EvolutionStore {
    fn record_sentiment_validation(
        &self,
        source_analysis_id: &str,
        market: &str,
        stage: &str,
        date_range: &str,
        baseline: &Value,
        candidate: &Value,
        criteria: &Value,
        changes: &[Value],
        passed: bool,
        gate_reasons: &[String],
    ) -> Result<Value, String> {
        let now = now_ms();
        let payload_hash = sentiment_validation_hash(stage, changes, criteria);
        let validation_id = format!("sv-{now}-{}", &payload_hash[..10]);
        let validation_tier = "research_candidate_only";
        let pit_notice = "当前本地缺少真实 PIT 历史情绪与历史行业成分快照；该验证仅用于情绪筛选研究候选，不改写正式评分权重。";
        self.connection
            .execute(
                "INSERT INTO sentiment_validations(
                    validation_id,source_analysis_id,market,payload_hash,stage,date_range,
                    baseline_json,candidate_json,criteria_json,changes_json,
                    passed,gate_reasons_json,validation_tier,formal_scoring_eligible,created_at
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,0,?14)",
                params![
                    validation_id,
                    source_analysis_id,
                    market,
                    payload_hash,
                    stage,
                    date_range,
                    baseline.to_string(),
                    candidate.to_string(),
                    criteria.to_string(),
                    json!(changes).to_string(),
                    passed as i64,
                    json!(gate_reasons).to_string(),
                    validation_tier,
                    now
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(json!({
            "validation_id": validation_id,
            "source_analysis_id": source_analysis_id,
            "market": market,
            "stage": stage,
            "period": date_range,
            "passed": passed,
            "gate_reasons": gate_reasons,
            "baseline": baseline,
            "candidate": candidate,
            "criteria": criteria,
            "changes": changes,
            "validation_tier": validation_tier,
            "formal_scoring_eligible": false,
            "pit_notice": pit_notice,
            "created_at": now,
        }))
    }
}

    impl EvolutionStore {
        fn save_strategy(&self, payload: &Value) -> Result<Value, String> {
            if payload.get("scoring_parameters").is_some() {
                return Err("sentiment strategies cannot write formal scoring_parameters".into());
            }
            let name = payload
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("strategy name is required")?;
            let stage = payload
                .get("stage")
                .and_then(Value::as_str)
                .unwrap_or("证据不足");
            if !ALLOWED_SENTIMENT_STAGES.contains(&stage) {
                return Err("insufficient-evidence or unknown sentiment stage cannot be saved".into());
            }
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
                return Err("strategies require non-empty string evidence_ids".into());
            }
            let changes = payload
                .get("changes")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let criteria_raw = payload.get("criteria").cloned().unwrap_or_else(|| json!({}));
            let criteria = validate_sentiment_changes_and_criteria(
                stage,
                &changes,
                None,
                &criteria_raw,
                false,
            )?;

            let validation_id = payload
                .get("validation_id")
                .and_then(Value::as_str)
                .or_else(|| {
                    payload
                        .get("backtest")
                        .and_then(|b| b.get("validation_id"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("server-authoritative validation_id is required; client passed=true is not accepted")?;
            let (stored_hash, stored_stage, stored_passed, stored_tier): (String, String, i64, String) =
                self.connection
                    .query_row(
                        "SELECT payload_hash,stage,passed,validation_tier FROM sentiment_validations WHERE validation_id=?1",
                        [validation_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .map_err(|_| "validation_id not found in server validation records".to_string())?;
            if stored_passed == 0 {
                return Err("server backtest validation did not pass".into());
            }
            let expected_hash = sentiment_validation_hash(stage, &changes, &criteria);
            if stored_stage != stage || stored_hash != expected_hash {
                return Err("strategy payload does not match the server-validated candidate".into());
            }

            let id = payload
                .get("strategy_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.len() <= 128)
                .ok_or("strategy_id is required")?;
            let mut persisted_payload = payload.clone();
            if let Some(obj) = persisted_payload.as_object_mut() {
                obj.insert("validation_id".to_string(), json!(validation_id));
                obj.insert("validation_tier".to_string(), json!(stored_tier));
                obj.insert("formal_scoring_eligible".to_string(), json!(false));
            }
            let transaction = self
                .connection
                .unchecked_transaction()
                .map_err(|error| error.to_string())?;
            let version: i64 = transaction.query_row(
                "SELECT COALESCE(MAX(version),0)+1 FROM sentiment_strategy_versions WHERE strategy_id=?1",
                [id], |row| row.get(0),
            ).map_err(|error| error.to_string())?;
            let now = agent_ledger::current_epoch_millis();
            transaction
                .execute(
                    "UPDATE sentiment_strategy_versions SET status='superseded' WHERE strategy_id=?1",
                    [id],
                )
                .map_err(|error| error.to_string())?;
            transaction.execute(
                "INSERT INTO sentiment_strategy_versions(strategy_id,version,payload_json,status,created_at) VALUES(?1,?2,?3,'active',?4)",
                params![id,version,persisted_payload.to_string(),now],
            ).map_err(|error| error.to_string())?;
            transaction.execute(
                "INSERT OR REPLACE INTO sentiment_strategies(strategy_id,name,stage,market_regime,payload_json,status,version,created_at,source_analysis_id) VALUES(?1,?2,?3,?4,?5,'active',?6,?7,?8)",
                params![id,name,stage,persisted_payload.get("market_regime").and_then(Value::as_str),persisted_payload.to_string(),version,now,persisted_payload.get("source_analysis_id").and_then(Value::as_str)],
            ).map_err(|error| error.to_string())?;
            transaction.commit().map_err(|error| error.to_string())?;
            Ok(json!({
                "strategy_id": id,
                "version": version,
                "status": "active",
                "validation_id": validation_id,
                "validation_tier": stored_tier,
                "formal_scoring_eligible": false
            }))
        }

    fn strategies(&self) -> Result<Value, String> {
        let mut statement = self.connection.prepare("SELECT strategy_id,name,stage,market_regime,payload_json,status,version,created_at,source_analysis_id FROM sentiment_strategies ORDER BY created_at DESC LIMIT ?1").map_err(|error| error.to_string())?;
        let rows = statement.query_map([MAX_STRATEGIES as i64], |row| { let payload: Value = serde_json::from_str::<Value>(&row.get::<_,String>(4)?).map_err(|error| rusqlite::Error::FromSqlConversionFailure(4, Type::Text, Box::new(error)))?; Ok(json!({"strategy_id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"stage":row.get::<_,String>(2)?,"market_regime":row.get::<_,Option<String>>(3)?,"payload":payload,"status":row.get::<_,String>(5)?,"version":row.get::<_,i64>(6)?,"created_at":row.get::<_,i64>(7)?,"source_analysis_id":row.get::<_,Option<String>>(8)?})) }).map_err(|error| error.to_string())?;
        let items = rows
            .map(|row| row.map_err(|error| error.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({"items":items}))
    }

    fn strategy_versions(&self, id: &str) -> Result<Value, String> {
        let mut statement = self.connection.prepare("SELECT version,payload_json,status,created_at FROM sentiment_strategy_versions WHERE strategy_id=?1 ORDER BY version DESC").map_err(|error| error.to_string())?;
        let rows = statement.query_map([id], |row| { let payload: Value = serde_json::from_str::<Value>(&row.get::<_,String>(1)?).map_err(|error| rusqlite::Error::FromSqlConversionFailure(1, Type::Text, Box::new(error)))?; Ok(json!({"version":row.get::<_,i64>(0)?,"payload":payload,"status":row.get::<_,String>(2)?,"created_at":row.get::<_,i64>(3)?})) }).map_err(|error| error.to_string())?;
        let items = rows
            .map(|row| row.map_err(|error| error.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({"strategy_id":id,"items":items}))
    }

    fn set_strategy_status(&self, id: &str, status: &str) -> Result<Value, String> {
        if !matches!(status, "active" | "disabled") {
            return Err("invalid strategy status".into());
        }
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let current_version: i64 = transaction
            .query_row(
                "SELECT version FROM sentiment_strategies WHERE strategy_id=?1",
                [id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        let changed = transaction
            .execute(
                "UPDATE sentiment_strategies SET status=?1 WHERE strategy_id=?2",
                params![status, id],
            )
            .map_err(|error| error.to_string())?;
        if changed == 0 {
            return Err("strategy not found".into());
        }
        let version_status = if status == "disabled" {
            "disabled"
        } else {
            "superseded"
        };
        transaction
            .execute(
                "UPDATE sentiment_strategy_versions SET status=?1 WHERE strategy_id=?2",
                params![version_status, id],
            )
            .map_err(|error| error.to_string())?;
        if status == "active" {
            transaction.execute("UPDATE sentiment_strategy_versions SET status='active' WHERE strategy_id=?1 AND version=?2", params![id,current_version]).map_err(|error| error.to_string())?;
        }
        transaction.commit().map_err(|error| error.to_string())?;
        self.strategies()
    }

    fn rollback_strategy(&self, id: &str, version: i64) -> Result<Value, String> {
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let payload_text: String = transaction.query_row(
            "SELECT payload_json FROM sentiment_strategy_versions WHERE strategy_id=?1 AND version=?2",
            params![id,version], |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        let payload: Value =
            serde_json::from_str(&payload_text).map_err(|error| error.to_string())?;
        let next: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(version),0)+1 FROM sentiment_strategy_versions WHERE strategy_id=?1",
            [id], |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        let mut rolled = payload.clone();
        let rolled_stage = rolled
            .get("stage")
            .and_then(Value::as_str)
            .unwrap_or("证据不足")
            .to_string();
        let rolled_changes = rolled
            .get("changes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let rolled_criteria = rolled.get("criteria").cloned().unwrap_or_else(|| json!({}));
        validate_sentiment_changes_and_criteria(&rolled_stage, &rolled_changes, None, &rolled_criteria, true)?;
        rolled["rolled_back_from"] = json!(version);
        let rolled_name = rolled
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
        let rolled_regime = rolled.get("market_regime").and_then(Value::as_str).map(str::to_string);
        let rolled_analysis = rolled.get("source_analysis_id").and_then(Value::as_str).map(str::to_string);
        let now = agent_ledger::current_epoch_millis();
        transaction
            .execute(
                "UPDATE sentiment_strategy_versions SET status='superseded' WHERE strategy_id=?1",
                [id],
            )
            .map_err(|error| error.to_string())?;
        transaction.execute(
            "INSERT INTO sentiment_strategy_versions(strategy_id,version,payload_json,status,created_at) VALUES(?1,?2,?3,'active',?4)",
            params![id,next,rolled.to_string(),now],
        ).map_err(|error| error.to_string())?;
        let changed = transaction.execute(
            "UPDATE sentiment_strategies
             SET name=COALESCE(?1,name), stage=?2, market_regime=?3, source_analysis_id=?4,
                 payload_json=?5, version=?6, status='active', created_at=?7
             WHERE strategy_id=?8",
            params![rolled_name, rolled_stage, rolled_regime, rolled_analysis, rolled.to_string(), next, now, id],
        ).map_err(|error| error.to_string())?;
        if changed == 0 {
            return Err("strategy not found".into());
        }
        transaction.commit().map_err(|error| error.to_string())?;
        self.strategies()
    }
}

fn with_store<T, F>(app: &AppHandle, operation: F) -> Result<T, String>
where
    F: FnOnce(&EvolutionStore) -> Result<T, String>,
{
    let store = EvolutionStore::open(evolution_path(app)?)?;
    operation(&store)
}

pub(crate) fn snapshot_active_rules(
    app: &AppHandle,
    selected_rules: &[(String, i64)],
) -> Result<Vec<EvolutionRuleSnapshot>, String> {
    if selected_rules.is_empty() {
        return Ok(Vec::new());
    }
    with_store(app, |store| store.active_rule_snapshots(selected_rules))
}

fn deterministic_review(payload: &Value, suppressed: &[String]) -> Value {
    let question = payload
        .get("question")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let answer = payload
        .get("answer")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let evidence = payload
        .get("evidence_ids")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tools = payload
        .get("tool_calls")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut blind = Vec::new();
    if evidence.is_empty() && !suppressed.iter().any(|kind| kind == "evidence_coverage") {
        blind.push(json!({"kind":"evidence_coverage","statement":"本次研究没有可确认的证据引用，不能把结论升级为长期规则。","evidence_refs":[]}));
    }
    if !answer.is_empty()
        && !answer.contains("失效")
        && !answer.contains("不确定")
        && !suppressed.iter().any(|kind| kind == "invalidation")
    {
        blind.push(json!({"kind":"invalidation","statement":"本次回答没有明确写出失效条件或不确定性。","evidence_refs":evidence}));
    }
    json!({"review_id":agent_ledger::next_run_id(),"run_id":payload.get("run_id").cloned().unwrap_or_else(||json!("")),"conversation_id":payload.get("conversation_id").cloned().unwrap_or_else(||json!(null)),"status":"draft","review_mode":"deterministic","research_goal":question,"evidence_and_process":{"evidence_ids":evidence,"tool_calls":tools},"conclusion_quality":{"answer":answer,"has_answer":!answer.is_empty()},"blind_spot_candidates":blind,"rule_candidates":[],"model_feedback":null})
}

fn is_loopback_host(host: Option<&str>) -> bool {
    let Some(host) = host else {
        return false;
    };
    let host = host.trim().trim_matches('[').trim_matches(']');
    host.eq_ignore_ascii_case("localhost")
        || host.ends_with(".localhost")
        || host
            .parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

#[tauri::command]
pub(crate) async fn api_evolution_review_enhance(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let llm = payload
        .get("llm")
        .cloned()
        .ok_or("local model configuration is required")?;
    let base_url = llm.get("base_url").and_then(Value::as_str).unwrap_or("");
    let url =
        reqwest::Url::parse(base_url).map_err(|_| "invalid local model endpoint".to_string())?;
    if !is_loopback_host(url.host_str()) {
        return Err(
            "model enhancement is local-only; configure a localhost model endpoint".to_string(),
        );
    }
    if llm
        .get("proxy_mode")
        .and_then(Value::as_str)
        .unwrap_or("none")
        != "none"
    {
        return Err(
            "model enhancement refuses proxy-routed endpoints; use a direct localhost model"
                .to_string(),
        );
    }
    let review = payload.get("review").cloned().ok_or("review is required")?;
    let review_text = serde_json::to_string(&review).map_err(|error| error.to_string())?;
    if review_text.len() > MAX_REVIEW_CHARS {
        return Err("review payload is too large".into());
    }
    let prompt = format!("请对下面这次股票研究复盘做研究过程层面的增强。只能评价问题定义、证据覆盖、反证、失效条件和下一步验证；不要做人格诊断、心理诊断、交易建议或收益承诺。不要改写证据事实。输出简洁中文反馈。\\n复盘 JSON：{review_text}");
    let run_id = format!("evolution-review-{}", agent_ledger::current_epoch_millis());
    let outcome = crate::rig_runtime::execute_with_app_and_event_sink(
        app.clone(),
        json!({"run_id": run_id, "mode": "research", "message": prompt, "llm": llm}),
        json!({}),
        |_| {},
    )
    .await?;
    if outcome
        .response
        .get("harness")
        .and_then(|value| value.get("model_used"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Err("local model did not produce an enhanced review".into());
    }
    let feedback = outcome
        .response
        .get("reply")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if feedback.is_empty() {
        return Err("local model returned an empty review".into());
    }
    let mut result = review;
    if let Some(object) = result.as_object_mut() {
        object.insert("review_mode".into(), json!("model"));
        object.insert("model_feedback".into(), json!(feedback));
        object.insert("model_used".into(), json!(true));
    }
    let review_id = result
        .get("review_id")
        .and_then(Value::as_str)
        .ok_or("review_id is required")?
        .to_string();
    with_store(&app, |store| {
        store.save_review(&review_id, &result)?;
        Ok(())
    })?;
    Ok(result)
}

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

fn now_ms() -> i64 {
    agent_ledger::current_epoch_millis()
}

pub(crate) fn is_loopback_url(raw: &str) -> bool {
    reqwest::Url::parse(raw)
        .ok()
        .is_some_and(|url| is_loopback_host(url.host_str()))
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
        let is_key_prefix = (lower.starts_with("sk-")
            || lower.starts_with("pk-")
            || lower.starts_with("ghp_")
            || lower.starts_with("xoxb-")
            || lower.starts_with("akia"))
            && token.len() >= 10;
        let is_secret_kv = ["api_key=", "apikey=", "token=", "secret=", "password=", "api_key:", "token:", "secret:", "password:"]
            .iter()
            .any(|prefix| lower.starts_with(prefix));
        if is_key_prefix {
            cleaned_tokens.push("[REDACTED]".to_string());
        } else if is_secret_kv {
            if let Some(pos) = token.find(['=', ':']) {
                cleaned_tokens.push(format!("{}=[REDACTED]", &token[..pos]));
            } else {
                cleaned_tokens.push("[REDACTED]".to_string());
            }
        } else if lower.contains("127.0.0.1") || lower.contains("localhost:") || lower.contains("192.168.") || lower.contains("10.") && lower.contains("http") {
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
    fn list_learning_samples(&self, user_scope_id: &str) -> Result<Vec<PersonalLearningSample>, String> {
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
                        tool_trajectory: serde_json::from_str(&traj_raw).unwrap_or_else(|_| json!([])),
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
            self.evaluate_and_maybe_apply_personal_learning(user_scope_id, profile_id, false, created_at)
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
        let citation_fact_ok =
            (method_body.contains("[E#]") || method_body.contains("[C#]"))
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
        if !val_labeled.is_empty() && (candidate_val_score < 0.5 || candidate_val_score < baseline_val_score) {
            gate_reasons.push(format!(
                "个人验证集得分未通过门槛（候选 {:.2}，基线 {:.2}，最低要求 0.50 且不低于基线）。",
                candidate_val_score, baseline_val_score
            ));
        }

        let gate_passed = gate_reasons.is_empty();
        let auto_apply = gate_passed && settings.personal_learning_enabled && !settings.learning_paused;
        let status = if auto_apply {
            "active"
        } else if gate_passed {
            "paused"
        } else {
            "rejected"
        };
        let existing_versions: i64 = self
            .connection
            .query_row("SELECT COUNT(*) FROM personal_learning_versions", [], |row| {
                row.get(0)
            })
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
        let scope = normalize_user_scope_id(user_scope_id.or(Some(settings.user_scope_id.as_str())));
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
        let scope = normalize_user_scope_id(user_scope_id.or(Some(settings.user_scope_id.as_str())));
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

#[tauri::command]
pub(crate) fn api_personal_learning_state(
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

#[tauri::command]
pub(crate) fn api_personal_learning_feedback(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    with_store(&app, |store| store.record_user_feedback(&payload))
}

#[tauri::command]
pub(crate) fn api_personal_learning_evaluate(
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
        store.evaluate_and_maybe_apply_personal_learning(&scope, profile_id, remote_llm_used, now_ms())
    })
}

#[tauri::command]
pub(crate) fn api_personal_learning_version_action(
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

#[tauri::command]
pub(crate) fn api_evolution_settings(
    app: AppHandle,
    payload: Option<Value>,
) -> Result<Value, String> {
    with_store(&app, |store| {
        Ok(json!(match payload
            .as_ref()
            .filter(|value| value.as_object().is_some_and(|object| !object.is_empty()))
        {
            Some(value) => store.update_settings(value)?,
            None => store.settings()?,
        }))
    })
}
#[tauri::command]
pub(crate) fn api_evolution_profile(app: AppHandle) -> Result<Value, String> {
    with_store(&app, EvolutionStore::profile)
}
#[tauri::command]
pub(crate) fn api_evolution_profile_reset(app: AppHandle) -> Result<Value, String> {
    with_store(&app, EvolutionStore::reset_profile)
}
#[tauri::command]
pub(crate) fn api_evolution_review(app: AppHandle, payload: Value) -> Result<Value, String> {
    with_store(&app, |store| {
        let review = deterministic_review(&payload, &store.suppressed_kinds()?);
        let id = review
            .get("review_id")
            .and_then(Value::as_str)
            .unwrap_or("review")
            .to_string();
        store.save_review(&id, &review)?;
        Ok(review)
    })
}
#[tauri::command]
pub(crate) fn api_evolution_confirm_rule(app: AppHandle, payload: Value) -> Result<Value, String> {
    with_store(&app, |store| store.confirm_rule(&payload))
}
#[tauri::command]
pub(crate) fn api_evolution_edit_rule(app: AppHandle, payload: Value) -> Result<Value, String> {
    with_store(&app, |store| store.edit_rule(&payload))
}
#[tauri::command]
pub(crate) fn api_evolution_rule_status(app: AppHandle, payload: Value) -> Result<Value, String> {
    let id = payload
        .get("rule_id")
        .and_then(Value::as_str)
        .ok_or("rule_id is required")?;
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .ok_or("status is required")?;
    with_store(&app, |store| store.set_rule_status(id, status))
}
#[tauri::command]
pub(crate) fn api_evolution_delete_rule(app: AppHandle, payload: Value) -> Result<Value, String> {
    let id = payload
        .get("rule_id")
        .and_then(Value::as_str)
        .ok_or("rule_id is required")?;
    with_store(&app, |store| store.set_rule_status(id, "deleted"))
}
#[tauri::command]
pub(crate) fn api_evolution_suppress_kind(app: AppHandle, payload: Value) -> Result<Value, String> {
    with_store(&app, |store| store.suppress_kind(&payload))
}
#[tauri::command]
pub(crate) fn api_evolution_unsuppress_kind(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let kind = payload
        .get("kind")
        .and_then(Value::as_str)
        .ok_or("kind is required")?;
    with_store(&app, |store| store.unsuppress_kind(kind))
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
        let Some(raw) = payload.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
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

#[tauri::command]
pub(crate) async fn api_sentiment_strategy_validate(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    if payload.get("scoring_parameters").is_some() {
        return Err("sentiment candidate validation cannot accept formal scoring_parameters".into());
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

#[tauri::command]
pub(crate) fn api_sentiment_strategy_save(app: AppHandle, payload: Value) -> Result<Value, String> {
    with_store(&app, |store| store.save_strategy(&payload))
}
#[tauri::command]
pub(crate) fn api_sentiment_strategies(app: AppHandle) -> Result<Value, String> {
    with_store(&app, EvolutionStore::strategies)
}
#[tauri::command]
pub(crate) fn api_sentiment_strategy_versions(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let id = payload
        .get("strategy_id")
        .and_then(Value::as_str)
        .ok_or("strategy_id is required")?;
    with_store(&app, |store| store.strategy_versions(id))
}
#[tauri::command]
pub(crate) fn api_sentiment_strategy_status(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let id = payload
        .get("strategy_id")
        .and_then(Value::as_str)
        .ok_or("strategy_id is required")?;
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .ok_or("status is required")?;
    with_store(&app, |store| store.set_strategy_status(id, status))
}
#[tauri::command]
pub(crate) fn api_sentiment_strategy_rollback(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let id = payload
        .get("strategy_id")
        .and_then(Value::as_str)
        .ok_or("strategy_id is required")?;
    let version = payload
        .get("version")
        .and_then(Value::as_i64)
        .ok_or("version is required")?;
    with_store(&app, |store| store.rollback_strategy(id, version))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    fn path(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("evolution-{name}-{stamp}.sqlite"))
    }
    #[test]
    fn rejects_newer_schema_versions() {
        let p = path("future-schema");
        let connection = Connection::open(&p).unwrap();
        connection.pragma_update(None, "user_version", 99).unwrap();
        assert!(EvolutionStore::open(&p).is_err());
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn defaults_are_disabled_and_local_only() {
        let p = path("settings");
        let s = EvolutionStore::open(&p).unwrap();
        let x = s.settings().unwrap();
        assert!(!x.enabled);
        assert!(x.local_only);
        assert_eq!(x.review_trigger, "explicit");
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn confirmed_rule_requires_evidence_and_increments_profile_version() {
        let p = path("rules");
        let s = EvolutionStore::open(&p).unwrap();
        assert!(s
            .confirm_rule(
                &json!({"statement":"always cite validity window","source_review_id":"r1"})
            )
            .is_err());
        let profile=s.confirm_rule(&json!({"rule_id":"rule-1","statement":"always cite validity window","source_review_id":"r1","evidence_refs":["doc-1"]})).unwrap();
        assert_eq!(profile["profile_version"], 1);
        assert_eq!(profile["rules"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn local_enhancement_endpoint_requires_direct_loopback() {
        assert!(is_loopback_host(Some("127.0.0.1")));
        assert!(is_loopback_host(Some("localhost")));
        assert!(!is_loopback_host(Some("api.example.com")));
    }
    #[test]
    fn strategy_save_requires_evidence_backtest_and_bounded_fields() {
        let p = path("strategy");
        let s = EvolutionStore::open(&p).unwrap();
        let changes = vec![json!({"field":"max_pe","before":25.0,"after":20.0,"relative_change":-0.2})];
        let criteria = json!({"max_pe": 20.0});
        // Client-forged passed:true without server validation_id must fail closed.
        let forged = json!({"strategy_id":"s1","name":"降温策略","stage":"降温","evidence_ids":["E1"],"criteria":criteria,"backtest":{"passed":true},"changes":changes});
        assert!(s.save_strategy(&forged).is_err());

        // Multi-metric server gate rejects empty holdings and return regressions.
        let (empty_pass, _) = evaluate_sentiment_backtest_gates(
            &json!({"returned": 10, "max_drawdown": -0.15, "total_return": 0.10, "excess_return": 0.02}),
            &json!({"returned": 0, "max_drawdown": 0.0, "total_return": 0.0, "excess_return": 0.0}),
        );
        assert!(!empty_pass);
        let (ret_drop_pass, _) = evaluate_sentiment_backtest_gates(
            &json!({"returned": 10, "max_drawdown": -0.15, "total_return": 0.12, "excess_return": 0.04}),
            &json!({"returned": 8, "max_drawdown": -0.10, "total_return": 0.05, "excess_return": -0.01}),
        );
        assert!(!ret_drop_pass);

        // Server-recorded passing validation succeeds and binds formal_scoring_eligible=false.
        let baseline_ok = json!({"returned": 10, "max_drawdown": -0.15, "total_return": 0.10, "excess_return": 0.02});
        let candidate_ok = json!({"returned": 8, "max_drawdown": -0.12, "total_return": 0.11, "excess_return": 0.03});
        let (ok, reasons) = evaluate_sentiment_backtest_gates(&baseline_ok, &candidate_ok);
        assert!(ok, "expected multi-metric pass: {reasons:?}");
        let validation = s
            .record_sentiment_validation(
                "analysis-1",
                "cn",
                "降温",
                "20260101—20260630",
                &baseline_ok,
                &candidate_ok,
                &criteria,
                &changes,
                ok,
                &reasons,
            )
            .unwrap();
        let vid = validation["validation_id"].as_str().unwrap().to_string();
        let valid = json!({"strategy_id":"s1","name":"降温策略","stage":"降温","evidence_ids":["E1"],"criteria":criteria,"validation_id":vid,"changes":changes});
        let saved = s.save_strategy(&valid).unwrap();
        assert_eq!(saved["formal_scoring_eligible"], false);
        assert_eq!(saved["validation_tier"], "research_candidate_only");

        // Integer field `limit` stays an integer (not float) so BacktestRequest/ScreenCriteria deserializes cleanly,
        // and validate->save hash matches even if client passes extra display fields in `changes`.
        let limit_changes = vec![json!({"field":"limit","before":20,"after":18,"relative_change":-0.1,"reason":"收紧"})];
        let limit_criteria = validate_sentiment_changes_and_criteria(
            "过热",
            &limit_changes,
            Some(&json!({"limit": 20})),
            &json!({"limit": 18}),
            false,
        )
        .unwrap();
        assert_eq!(limit_criteria["limit"], json!(18));
        assert!(serde_json::from_value::<stock_optimizer_core::ScreenCriteria>(limit_criteria.clone()).is_ok());
        let limit_val = s
            .record_sentiment_validation(
                "analysis-2",
                "cn",
                "过热",
                "20260101—20260630",
                &baseline_ok,
                &candidate_ok,
                &limit_criteria,
                &limit_changes,
                true,
                &[],
            )
            .unwrap();
        let save_with_extra_change_key = json!({
            "strategy_id": "s-limit",
            "name": "过热收紧",
            "stage": "过热",
            "evidence_ids": ["E1"],
            "criteria": {"limit": 18},
            "validation_id": limit_val["validation_id"],
            "changes": [{"field":"limit","before":20,"after":18,"relative_change":-0.1,"relativeChange":-0.1,"reason":"收紧"}]
        });
        assert!(s.save_strategy(&save_with_extra_change_key).is_ok());

        let mut bad = valid.clone();
        bad["changes"][0]["field"] = json!("market_scope");
        assert!(s.save_strategy(&bad).is_err());
        let mut bad_weights = valid.clone();
        bad_weights["scoring_parameters"] = json!({"modes": {}});
        assert!(s.save_strategy(&bad_weights).is_err());
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn strategy_versions_and_rollback_create_a_new_version() {
        let p = path("versions");
        let s = EvolutionStore::open(&p).unwrap();
        let changes = vec![json!({"field":"max_pe","before":25.0,"after":20.0,"relative_change":-0.2})];
        let criteria = json!({"max_pe": 20.0});
        let ok_metrics = json!({"returned": 10, "max_drawdown": -0.12, "total_return": 0.10, "excess_return": 0.02});
        let validation = s
            .record_sentiment_validation(
                "analysis-v1",
                "cn",
                "降温",
                "20260101—20260630",
                &ok_metrics,
                &ok_metrics,
                &criteria,
                &changes,
                true,
                &[],
            )
            .unwrap();
        let vid = validation["validation_id"].as_str().unwrap().to_string();
        let base = json!({"strategy_id":"s1","name":"v1","stage":"降温","evidence_ids":["E1"],"criteria":criteria,"validation_id":vid,"changes":changes});
        assert!(s.save_strategy(&base).is_ok());
        let mut next = base.clone();
        next["name"] = json!("v2");
        assert!(s.save_strategy(&next).is_ok());
        let versions = s.strategy_versions("s1").unwrap()["items"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0]["status"], "active");
        assert_eq!(versions[1]["status"], "superseded");
        assert!(s.rollback_strategy("s1", 1).is_ok());
        let strategies = s.strategies().unwrap();
        assert_eq!(strategies["items"][0]["name"], "v1");
        assert_eq!(
            s.strategy_versions("s1").unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn explicit_kind_suppression_is_persisted() {
        let p = path("rule-suppression");
        let s = EvolutionStore::open(&p).unwrap();
        s.suppress_kind(&json!({"kind":"invalidation","statement":"stop suggesting","source_review_id":"review"})).unwrap();
        assert!(s
            .suppressed_kinds()
            .unwrap()
            .contains(&"invalidation".to_string()));
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn suppressed_kind_is_not_suggested() {
        let p = path("suppression");
        let s = EvolutionStore::open(&p).unwrap();
        s.suppress_kind(
            &json!({"kind":"invalidation","statement":"stop suggesting","source_review_id":"r1"}),
        )
        .unwrap();
        let review = deterministic_review(
            &json!({"run_id":"run-1","question":"q","answer":"a","evidence_ids":["E1"],"tool_calls":[]}),
            &s.suppressed_kinds().unwrap(),
        );
        assert!(review["blind_spot_candidates"]
            .as_array()
            .unwrap()
            .is_empty());
        let _ = std::fs::remove_file(p);
    }
    #[test]
    fn insufficient_evidence_review_is_explicit() {
        let review = deterministic_review(
            &json!({"run_id":"run-1","question":"q","answer":"a","evidence_ids":[],"tool_calls":[]}),
            &[],
        );
        assert_eq!(review["review_mode"], "deterministic");
        assert!(!review["blind_spot_candidates"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn active_rule_snapshots_preserve_request_order_and_survive_profile_edits() {
        let p = path("active-rule-snapshot-order");
        let store = EvolutionStore::open(&p).unwrap();
        store
            .confirm_rule(&json!({
                "rule_id": "rule-b",
                "statement": "Check the original filing date.",
                "source_review_id": "review-b",
                "evidence_refs": ["evidence-b"]
            }))
            .unwrap();
        store
            .confirm_rule(&json!({
                "rule_id": "rule-a",
                "statement": "Compare profit with operating cash flow.",
                "source_review_id": "review-a",
                "evidence_refs": ["evidence-a"]
            }))
            .unwrap();

        let snapshots = store
            .active_rule_snapshots(&[("rule-b".to_string(), 1), ("rule-a".to_string(), 2)])
            .unwrap();
        store
            .edit_rule(&json!({
                "rule_id": "rule-b",
                "statement": "Edited after the run snapshot.",
                "evidence_refs": ["evidence-b"]
            }))
            .unwrap();

        assert_eq!(snapshots.len(), 2);
        assert_eq!(snapshots[0].rule_id, "rule-b");
        assert_eq!(snapshots[0].version, 1);
        assert_eq!(snapshots[0].statement, "Check the original filing date.");
        assert_eq!(snapshots[1].rule_id, "rule-a");
        assert_eq!(snapshots[1].version, 2);
        assert_eq!(
            snapshots[1].statement,
            "Compare profit with operating cash flow."
        );
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn active_rule_snapshots_reject_paused_and_unknown_rules() {
        let p = path("active-rule-snapshot-status");
        let store = EvolutionStore::open(&p).unwrap();
        store
            .confirm_rule(&json!({
                "rule_id": "rule-paused",
                "statement": "Review the source before concluding.",
                "source_review_id": "review-paused",
                "evidence_refs": ["evidence-paused"]
            }))
            .unwrap();
        store.set_rule_status("rule-paused", "paused").unwrap();

        assert!(store
            .active_rule_snapshots(&[("rule-paused".to_string(), 1)])
            .is_err());
        assert!(store
            .active_rule_snapshots(&[("missing-rule".to_string(), 1)])
            .is_err());
        assert!(store
            .active_rule_snapshots(&[
                ("rule-paused".to_string(), 1),
                ("rule-paused".to_string(), 1),
            ])
            .is_err());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn active_rule_snapshots_accept_an_empty_selection() {
        let p = path("active-rule-snapshot-empty");
        let store = EvolutionStore::open(&p).unwrap();

        let snapshots = store.active_rule_snapshots(&[]).unwrap();

        assert!(snapshots.is_empty());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn active_rule_snapshot_rejects_a_version_changed_after_selection() {
        let p = path("active-rule-stale-version");
        let store = EvolutionStore::open(&p).unwrap();
        store
            .confirm_rule(&json!({
                "rule_id": "rule-versioned",
                "statement": "Review the source before concluding.",
                "source_review_id": "review-versioned",
                "evidence_refs": ["evidence-versioned"]
            }))
            .unwrap();
        store
            .edit_rule(&json!({
                "rule_id": "rule-versioned",
                "statement": "Updated after selection.",
                "evidence_refs": ["evidence-versioned"]
            }))
            .unwrap();

        assert!(store
            .active_rule_snapshots(&[("rule-versioned".to_string(), 1)])
            .is_err());
        assert_eq!(
            store
                .active_rule_snapshots(&[("rule-versioned".to_string(), 2)])
                .unwrap()[0]
                .statement,
            "Updated after selection."
        );
        let _ = std::fs::remove_file(p);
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
            .evaluate_and_maybe_apply_personal_learning("user-a", "value_compounder_v1", false, 2500)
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
            .evaluate_and_maybe_apply_personal_learning("user-a", "value_compounder_v1", false, 4500)
            .unwrap();
        assert_eq!(passed["gate_passed"], true);
        assert_eq!(passed["status"], "active");
        assert_eq!(passed["eval_summary"]["leakage_free"], true);
        let body = passed["method_body"].as_str().unwrap();
        assert!(body.contains("先给现金流和资本开支对比"), "train correction must enter method_body: {body}");
        assert!(!body.contains("sk-secret1234567890"), "API key must be redacted from method_body: {body}");
        assert!(body.contains("[REDACTED]"), "redaction marker expected: {body}");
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
            .evaluate_and_maybe_apply_personal_learning("user-neg", "value_compounder_v1", false, 2500)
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
            .evaluate_and_maybe_apply_personal_learning("user-a", "value_compounder_v1", false, 4500)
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
}
