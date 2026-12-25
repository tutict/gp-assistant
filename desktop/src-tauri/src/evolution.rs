use rusqlite::{params, types::Type, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

use crate::agent_ledger;

#[path = "evolution_personal_learning.rs"]
mod personal_learning;
#[path = "evolution_sentiment_validation.rs"]
mod sentiment_validation;

use personal_learning::now_ms;
pub(crate) use personal_learning::{
    is_loopback_url, record_real_conversation_sample_for_app, resolve_personal_learning_for_agent,
};
#[cfg(test)]
use sentiment_validation::evaluate_sentiment_backtest_gates;
use sentiment_validation::{
    sentiment_validation_hash, validate_sentiment_changes_and_criteria, ALLOWED_SENTIMENT_STAGES,
};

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
        let criteria_raw = payload
            .get("criteria")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let criteria =
            validate_sentiment_changes_and_criteria(stage, &changes, None, &criteria_raw, false)?;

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
        validate_sentiment_changes_and_criteria(
            &rolled_stage,
            &rolled_changes,
            None,
            &rolled_criteria,
            true,
        )?;
        rolled["rolled_back_from"] = json!(version);
        let rolled_name = rolled
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
        let rolled_regime = rolled
            .get("market_regime")
            .and_then(Value::as_str)
            .map(str::to_string);
        let rolled_analysis = rolled
            .get("source_analysis_id")
            .and_then(Value::as_str)
            .map(str::to_string);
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
        let changed = transaction
            .execute(
                "UPDATE sentiment_strategies
             SET name=COALESCE(?1,name), stage=?2, market_regime=?3, source_analysis_id=?4,
                 payload_json=?5, version=?6, status='active', created_at=?7
             WHERE strategy_id=?8",
                params![
                    rolled_name,
                    rolled_stage,
                    rolled_regime,
                    rolled_analysis,
                    rolled.to_string(),
                    next,
                    now,
                    id
                ],
            )
            .map_err(|error| error.to_string())?;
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

#[tauri::command]
pub(crate) fn api_evolution_settings(
    app: AppHandle,
    payload: Option<Value>,
) -> Result<Value, String> {
    if let Some(op) = payload
        .as_ref()
        .and_then(|value| value.get("op"))
        .and_then(Value::as_str)
    {
        return match op {
            "personal_learning_state" => {
                personal_learning::handle_personal_learning_state(app, payload)
            }
            "personal_learning_feedback" => personal_learning::handle_personal_learning_feedback(
                app,
                payload.unwrap_or_else(|| json!({})),
            ),
            "personal_learning_evaluate" => {
                personal_learning::handle_personal_learning_evaluate(app, payload)
            }
            "personal_learning_version_action" => {
                personal_learning::handle_personal_learning_version_action(
                    app,
                    payload.unwrap_or_else(|| json!({})),
                )
            }
            _ => Err(format!("unknown evolution op: {op}")),
        };
    }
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
#[tauri::command]
pub(crate) async fn api_sentiment_strategy_save(
    app: AppHandle,
    payload: Value,
) -> Result<Value, String> {
    if payload.get("op").and_then(Value::as_str) == Some("validate") {
        return sentiment_validation::validate_sentiment_strategy(app, payload).await;
    }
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
        let changes =
            vec![json!({"field":"max_pe","before":25.0,"after":20.0,"relative_change":-0.2})];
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
        let limit_changes = vec![
            json!({"field":"limit","before":20,"after":18,"relative_change":-0.1,"reason":"收紧"}),
        ];
        let limit_criteria = validate_sentiment_changes_and_criteria(
            "过热",
            &limit_changes,
            Some(&json!({"limit": 20})),
            &json!({"limit": 18}),
            false,
        )
        .unwrap();
        assert_eq!(limit_criteria["limit"], json!(18));
        assert!(
            serde_json::from_value::<stock_optimizer_core::ScreenCriteria>(limit_criteria.clone())
                .is_ok()
        );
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
        let changes =
            vec![json!({"field":"max_pe","before":25.0,"after":20.0,"relative_change":-0.2})];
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
}
