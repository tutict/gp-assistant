export interface StockItem {
  code: string;
  name: string;
  industry?: string;
  price?: number;
  change_pct?: number;
  pct?: number;
  pe?: number;
  pb?: number;
  eps?: number;
  latest_eps?: number;
  latest_bps?: number;
  roe?: number;
  market_cap_billion?: number;
  market_cap?: number;
  circulating_market_cap_billion?: number;
  total_shares?: number;
  circulating_shares?: number;
  dividend_yield?: number;
  deducted_net_profit_billion?: number;
  deducted_net_profit_margin?: number;
  deducted_net_profit_growth_rate?: number;
  institution_buy_ratio?: number | null;
  institution_sell_ratio?: number | null;
  is_st?: boolean;
  quote_time?: string;
  quote_currency?: string;
  [key: string]: unknown;
}

export interface HkSecurity {
  code: string;
  name: string;
  name_zh?: string;
  currency: string;
  board_lot?: number;
  security_type: string;
  classification_status: "unverified" | "exchange_listed_equity" | "verified_ordinary_share" | "user_confirmed_ordinary_share";
}

export interface HkQuote {
  code: string;
  name: string;
  name_zh?: string | null;
  price: number;
  price_semantics_version?: number;
  previous_close?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  change?: number | null;
  change_pct?: number;
  volume_shares?: number;
  turnover_hkd?: number;
  currency: string;
  quote_time?: string;
  source: string;
  fetched_at?: string | null;
  last_error?: string | null;
  pe?: number | null;
  pb?: number | null;
  dividend_yield_percent?: number | null;
  market_cap_hkd?: number | null;
  total_shares?: number | null;
  circulating_shares?: number | null;
}

export interface HkDailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume_shares?: number;
}

export interface HkObserveResult {
  market: "hk";
  security: HkSecurity;
  quote?: HkQuote | null;
  quote_capability: import("../lib/marketDomain").MarketCapability;
  history: HkDailyBar[];
  financial?: HkFinancialSnapshot | null;
  fx_rate?: HkFxRate | null;
  official_disclosure?: HkDisclosureMetadata | null;
  quarterly_update?: HkQuarterlyUpdate | null;
  quarterly_update_checked_at?: string | null;
  quarterly_update_error?: string | null;
  candidate_updated_at?: string | null;
  fx_updated_at?: string | null;
  official_checked_at?: string | null;
  financial_notes?: string[];
  financial_field_errors?: Record<string, string>;
  financial_stale?: boolean;
  quote_updated_at?: string | null;
  history_source?: string | null;
  history_updated_at?: string | null;
  provider_readiness_error?: string | null;
  quote_error?: string | null;
  history_error?: string | null;
  refresh_error?: string | null;
  notes: string[];
  stale: boolean;
}

export interface HkFinancialMetric {
  value?: number | null;
  currency: string;
  unit: string;
  source: string;
  reason?: string | null;
}

export interface CnCompanyProfile {
  code: string;
  name: string;
  industry: string;
  business_summary: string;
  company_summary: string;
  source: string;
  fetched_at: string;
}

export interface CnCompanyProfileResult {
  code: string;
  profile: CnCompanyProfile | null;
  stale: boolean;
  error: string | null;
}

export interface HkCompanyProfile {
  code: string;
  name: string;
  name_zh?: string | null;
  industry: string;
  business_summary: string;
  source: string;
  fetched_at: string;
}

export interface HkFinancialSnapshot {
  code: string;
  currency: string;
  raw_report_period: string;
  normalized_period: string;
  report_date?: string | null;
  disclosed_at?: string | null;
  candidate_source: string;
  candidate_fetched_at: string;
  company_profile?: HkCompanyProfile | null;
  supplemental_source?: string | null;
  supplemental_fetched_at?: string | null;
  official_source_url?: string | null;
  official_source_name?: string | null;
  verification_status: string;
  verification_conflicts?: string[];
  official_values?: Record<string, HkFinancialMetric>;
  additional_metrics?: Record<string, HkFinancialMetric>;
  field_errors?: Record<string, string>;
  revenue?: HkFinancialMetric | null;
  net_profit?: HkFinancialMetric | null;
  eps?: HkFinancialMetric | null;
  roe?: HkFinancialMetric | null;
  pe?: HkFinancialMetric | null;
  pb?: HkFinancialMetric | null;
  dividend_yield?: HkFinancialMetric | null;
  market_cap?: HkFinancialMetric | null;
  total_shares?: HkFinancialMetric | null;
  circulating_shares?: HkFinancialMetric | null;
}

export interface HkFxRate {
  pair: "HKD/CNY";
  rate: number;
  source: string;
  fetched_at: string;
  observed_at: string;
  last_error?: string | null;
}

export interface HkDisclosureMetadata {
  source_url?: string | null;
  source_name: string;
  report_period?: string | null;
  disclosed_at?: string | null;
  checked_at: string;
  status: string;
  error?: string | null;
}

export interface HkQuarterlyUpdate {
  code: string;
  period: string;
  period_end: string;
  disclosed_at: string;
  title: string;
  source_name: string;
  source_url: string;
  currency: string;
  unit: string;
  audit_status: "audited" | "unaudited" | "unspecified" | string;
  fetched_at: string;
  quarterly_revenue?: number | null;
  quarterly_revenue_yoy_percent?: number | null;
  quarterly_revenue_qoq_percent?: number | null;
  nine_month_revenue?: number | null;
  nine_month_revenue_yoy_percent?: number | null;
  quarterly_net_profit?: number | null;
  quarterly_net_profit_yoy_percent?: number | null;
  quarterly_net_profit_qoq_percent?: number | null;
  nine_month_net_profit?: number | null;
  nine_month_net_profit_yoy_percent?: number | null;
  quarterly_total_comprehensive_income?: number | null;
  quarterly_total_comprehensive_income_yoy_percent?: number | null;
  quarterly_total_comprehensive_income_qoq_percent?: number | null;
  nine_month_total_comprehensive_income?: number | null;
  nine_month_total_comprehensive_income_yoy_percent?: number | null;
}

export interface HkFinancialResult {
  market: "hk";
  code: string;
  snapshot?: HkFinancialSnapshot | null;
  fx_rate?: HkFxRate | null;
  official_disclosure?: HkDisclosureMetadata | null;
  quarterly_update?: HkQuarterlyUpdate | null;
  quarterly_update_checked_at?: string | null;
  quarterly_update_error?: string | null;
  candidate_updated_at?: string | null;
  fx_updated_at?: string | null;
  official_checked_at?: string | null;
  notes: string[];
  stale: boolean;
  field_errors: Record<string, string>;
}

export interface ScreenCriteria {
  min_roe?: number;
  max_pe?: number;
  max_pb?: number;
  min_market_cap_billion?: number;
  min_deducted_net_profit_billion?: number;
  min_deducted_net_profit_margin?: number;
  min_deducted_net_profit_growth_rate?: number;
  industry?: string;
  market_scope?: string;
  require_institution_buy_ratio_gt_sell_ratio?: boolean;
  include_st?: boolean;
  limit?: number;
  sort_by?: string;
  sort_dir?: string;
  score_profile?: "balanced" | "quality" | "trend" | "rotation" | string;
}

export interface ScoringMetadata {
  metric_contract_version?: number;
  scoring_revision?: string;
  parameter_set_id?: string;
  implementation_fingerprint?: string;
  algorithm_version?: string;
}

export interface ScreenedStock {
  stock: StockItem;
  score: number;
  reasons: string[];
  quality_score?: number;
  trend_score?: number;
  risk_score?: number;
  balanced_score?: number;
  factor_scores?: Record<string, number>;
  score_breakdown?: ScoreContribution[];
  score_explanation?: string;
  reason_tags?: string[];
  risk_tags?: string[];
  suitable_periods?: string[];
  concept?: string | null;
  theme_category?: string | null;
  industry_sample_count?: number | null;
}

export interface ScreenResultGroup {
  key: string;
  title: string;
  description?: string;
  total?: number;
  returned?: number;
  items: ScreenedStock[];
}

export interface ScreenResult extends ScoringMetadata {
  total: number;
  returned: number;
  items: ScreenedStock[];
  groups?: ScreenResultGroup[];
  notes?: string[];
  algorithm_version?: string;
  market_regime?: AdaptiveMarketRegime;
  rollout?: {
    adaptive_available: boolean;
    adaptive_default_enabled: boolean;
    reason: string;
  };
}

export type AdaptiveScreenMode = "auto" | "range" | "trend" | "defensive";

export interface AdaptiveScreenRequest extends ScoringMetadata {
  dataset_id?: string;
  criteria: ScreenCriteria;
  mode: AdaptiveScreenMode;
  horizon: "swing_10_30d";
  primary_limit: number;
  exploration_limit: number;
  run_id: string;
}

export interface AdaptiveRegimeEvidence {
  key: string;
  label: string;
  value: number;
  summary: string;
}

export interface AdaptiveMarketRegime {
  detected: "range" | "trend" | "defensive" | "transition" | string;
  effective: "range" | "trend" | "defensive" | "transition" | string;
  confidence: number;
  overridden: boolean;
  as_of_date?: string | null;
  evidence: AdaptiveRegimeEvidence[];
  coverage: {
    candidate_requested: number;
    candidate_usable: number;
    candidate_ratio: number;
    benchmark_requested: number;
    benchmark_usable: number;
    breadth_usable: boolean;
    breadth_requested: number;
    breadth_observed: number;
    breadth_coverage_ratio: number;
  };
}

export interface SectorScreenRequest {
  criteria: ScreenCriteria;
  per_sector_limit: number;
  max_sectors: number;
  min_sector_candidates: number;
  group_by: "concept" | "board" | "market" | "market_board";
}

export interface SectorScreenGroup {
  sector: string;
  total: number;
  returned: number;
  average_score: number;
  items: ScreenedStock[];
}

export interface SectorScreenResult {
  total: number;
  returned: number;
  sector_count: number;
  groups: SectorScreenGroup[];
  notes?: string[];
}

export interface StockRelation {
  source_code: string;
  target_code: string;
  relation_type: string;
  weight: number;
  description?: string | null;
}

export interface ScoreContribution {
  key: string;
  label: string;
  value?: number | null;
  contribution?: number | null;
  tone?: string;
}

export interface SelectionExplanation {
  basis?: string[];
  score_breakdown?: ScoreContribution[];
  risk_checks?: string[];
  verification?: string[];
}

export interface GraphStockSignal {
  stock: StockItem;
  base_score: number;
  relation_score: number;
  final_score: number;
  suggested_weight: number;
  reasons: string[];
  related?: StockRelation[];
  explanation?: SelectionExplanation;
}

export interface GraphScreenResult {
  total: number;
  returned: number;
  relation_count: number;
  items: GraphStockSignal[];
  center_context?: { mode?: string; label?: string; codes?: string[] };
  notes?: string[];
}

export interface TrendIndicatorPoint {
  date: string;
  close: number;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  volume?: number | null;
  swl?: number | null;
  sws?: number | null;
  k?: number | null;
  d?: number | null;
  j?: number | null;
  red_hold?: boolean;
  cyan_watch?: boolean;
  short_buy?: boolean;
  white_exit?: boolean;
  [key: string]: unknown;
}

export interface TrendIndicatorSignal {
  code: string;
  date: string;
  close: number;
  previous_close?: number | null;
  close_change?: number | null;
  close_change_pct?: number | null;
  swl?: number | null;
  sws?: number | null;
  k?: number | null;
  d?: number | null;
  j?: number | null;
  kdj_overbought?: boolean;
  kdj_oversold?: boolean;
  kdj_golden_cross?: boolean;
  kdj_dead_cross?: boolean;
  risk_flags?: string[];
  quality_score?: number;
  support?: number | null;
  resistance?: number | null;
  quant_score?: number;
  quant_score_max?: number;
  pattern_score?: number;
  pattern_score_max?: number;
  pattern_signals?: string[];
  status?: string;
  reasons?: string[];
  notes?: string[];
  [key: string]: unknown;
}

export interface TrendIndicatorResult {
  stock: StockItem;
  signal: TrendIndicatorSignal;
  series: TrendIndicatorPoint[];
  chip_distribution?: Record<string, unknown> | null;
}

export interface TrendStockSignal {
  stock: StockItem;
  base_score: number;
  trend_score: number;
  final_score: number;
  signal: TrendIndicatorSignal;
  reasons?: string[];
  explanation?: SelectionExplanation;
}

export interface TrendScreenResult {
  total: number;
  returned: number;
  items: TrendStockSignal[];
  screen_style?: string;
  notes?: string[];
}

export interface FinancialIndicatorItem {
  metric_key?: string;
  label?: string;
  value?: string | number | null;
  raw_value?: string | number | null;
  period?: string | null;
  tone?: string;
  reason?: string | null;
}

export interface FinancialIndicatorSection {
  title?: string;
  period?: string | null;
  latest_disclosure_period?: string | null;
  latest_disclosure_date?: string | null;
  report_date?: string | null;
  disclosed_at?: string | null;
  updated_at?: string | null;
  supplemental_source?: string | null;
  supplemental_updated_at?: string | null;
  source?: string | null;
  verification_status?: string | null;
  fx_reference?: { rate: number; source: string; observed_at: string } | null;
  items?: FinancialIndicatorItem[];
  quarterly_eps?: FinancialIndicatorItem[];
  notes?: string[];
}

export interface CapitalEvidenceSeat {
  seat_code?: string | null;
  name?: string;
  trade_date?: string | null;
  buy_amount?: number | null;
  sell_amount?: number | null;
  net_amount?: number | null;
  buy_ratio?: number | null;
  sell_ratio?: number | null;
  direction?: "buy" | "sell" | "both" | "unknown";
  change_rate?: number | null;
  reason?: string | null;
  three_day_rise_probability?: number | null;
  three_day_activity_count?: number | null;
}

export interface CapitalEvidenceItem {
  category?: string;
  source?: string;
  title?: string;
  date?: string | null;
  metrics?: Record<string, unknown>;
  sentiment?: string;
  weight?: number;
  confidence?: string;
  url?: string | null;
  score?: number | null;
  note?: string | null;
  seats?: CapitalEvidenceSeat[];
  seat_detail_status?: string;
  seat_detail_note?: string | null;
}

export interface CapitalEvidenceSection {
  key: string;
  title: string;
  score?: number | null;
  weight?: number;
  available?: boolean;
  summary?: string | null;
  items?: CapitalEvidenceItem[];
}

export interface CapitalEvidenceResult {
  stock_code: string;
  generated_at?: string;
  composite_score?: number | null;
  confidence?: string;
  model_used?: boolean;
  as_of_trade_date?: string | null;
  freshness?: string;
  contributions?: Record<string, unknown>;
  summary?: string | null;
  sections?: CapitalEvidenceSection[];
  items?: CapitalEvidenceItem[];
  notes?: string[];
}

export interface MarketActiveBrokerage {
  rank: number;
  code?: string | null;
  name: string;
  buy_appearances: number;
  sell_appearances: number;
  total_appearances: number;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  stock_count: number;
}

export interface MarketActiveBrokerageBoard {
  status: "available" | "unavailable";
  source: string;
  trade_date?: string | null;
  checked_on: string;
  total_departments: number;
  items: MarketActiveBrokerage[];
  note?: string | null;
}

export interface InstitutionalHolding {
  rank: number;
  name: string;
  type: string;
  shares: number;
  ratio: number;
  change: string;
  change_ratio?: number | null;
}

export interface InstitutionalHoldingsSnapshot {
  status: "available" | "no_institutional_holders" | "unavailable";
  source: string;
  checked_on: string;
  report_period?: string | null;
  report_date?: string | null;
  disclosed_at?: string | null;
  items: InstitutionalHolding[];
  note?: string | null;
}

export interface ObserveResult {
  market?: "cn" | "hk";
  security_kind?: "ordinary_share" | "listed_equity";
  source: string;
  stock: StockItem;
  financial_indicators?: FinancialIndicatorSection | null;
  trend?: TrendIndicatorResult | null;
  capital_evidence?: CapitalEvidenceResult | null;
  market_active_brokerages?: MarketActiveBrokerageBoard | null;
  institutional_holdings?: InstitutionalHoldingsSnapshot | null;
  order_book?: Record<string, unknown> | null;
  notes?: string[];
  data_metadata?: ObserveDataMetadata;
  observation_metadata?: import("../lib/marketDomain").ObservationMetadata[];
}

export interface ObserveDataMetadata {
  data_policy: "cache_only" | "refresh" | string;
  source?: string;
  quote_as_of?: string | null;
  history_as_of?: string | null;
  coverage_count?: number;
  coverage?: Array<{
    kind?: string;
    sufficient?: boolean;
    start_date?: string;
    end_date?: string;
    first_date?: string | null;
    as_of?: string | null;
    required_bars?: number;
    available_bars?: number;
    code?: string;
  }>;
  freshness_note?: string;
}

export interface BacktestMetrics {
  annualized_turnover?: number;
  total_return: number;
  annualized_return?: number | null;
  max_drawdown?: number | null;
  num_stocks: number;
  benchmark_total_return?: number | null;
  benchmark_annualized_return?: number | null;
  benchmark_max_drawdown?: number | null;
  excess_return?: number | null;
  total_transaction_cost?: number;
  total_turnover?: number;
  rebalance_count?: number;
  oos_fold_count?: number;
  evaluated_selection_count?: number;
  selection_hit_count?: number;
  precision_at_n?: number | null;
  strategy_mode?: string;
}

export interface WalkForwardFold {
  signal_date?: string | null;
  selection_date: string;
  evaluation_end_date?: string | null;
  selected_symbols: string[];
  eligible_symbol_count: number;
  evaluated_selection_count: number;
  hit_count: number;
  precision_at_n?: number | null;
  average_forward_return?: number | null;
  benchmark_forward_return?: number | null;
  average_excess_return?: number | null;
}

export interface EquityPoint {
  date: string;
  equity: number;
}


export interface AtrSnapshot {
  period: number;
  value: number;
  percent_of_close: number;
}

export interface BollingerBandsSnapshot {
  period: number;
  multiplier: number;
  upper: number;
  middle: number;
  lower: number;
  bandwidth_percent?: number | null;
  percent_b?: number | null;
}

export interface DonchianChannelSnapshot {
  period: number;
  upper: number;
  middle: number;
  lower: number;
  width_percent?: number | null;
  position_percent?: number | null;
}

export interface KeltnerChannelSnapshot {
  ema_period: number;
  atr_period: number;
  multiplier: number;
  upper: number;
  middle: number;
  lower: number;
  width_percent?: number | null;
  position_percent?: number | null;
}

export interface ChaikinVolatilitySnapshot {
  ema_period: number;
  roc_period: number;
  value: number;
}

export interface RviSnapshot {
  period: number;
  value: number;
}

export interface IndicatorUnavailable {
  indicator: string;
  reason: string;
}

export interface VolatilitySnapshot {
  symbol: string;
  name?: string | null;
  date: string;
  close?: number | null;
  atr?: AtrSnapshot | null;
  bollinger_bands?: BollingerBandsSnapshot | null;
  donchian_channel?: DonchianChannelSnapshot | null;
  keltner_channel?: KeltnerChannelSnapshot | null;
  chaikin_volatility?: ChaikinVolatilitySnapshot | null;
  rvi?: RviSnapshot | null;
  unavailable?: IndicatorUnavailable[];
}

export interface BacktestResult extends ScoringMetadata {
  pit_evaluation_report?: unknown;
  metrics: BacktestMetrics;
  equity_curve: EquityPoint[];
  benchmark_curve?: EquityPoint[];
  symbols: string[];
  benchmark_symbols?: string[];
  rebalance_dates?: string[];
  walk_forward_folds?: WalkForwardFold[];
  volatility_snapshots?: VolatilitySnapshot[];
  volatility_message?: string | null;
  strategy_mode?: string;
  notes?: string[];
  legacy_balanced_backtest?: BacktestResult;
  adaptive_release_gate?: {
    passed: boolean;
    checks: {
      key: string;
      passed: boolean;
      actual?: number | null;
      requirement: string;
    }[];
  };
}

export interface LlmClientConfig {
  api_key?: string;
  base_url?: string;
  model?: string;
  api_format?: LlmApiFormat;
  endpoint_mode?: LlmEndpointMode;
  custom_user_agent?: string;
  temperature?: number;
  timeout_seconds?: number;
  json_mode?: boolean;
  organization?: string;
  project?: string;
}

export interface NewsEvidence {
  title: string;
  summary?: string | null;
  source: string;
  source_tier?: string;
  event_type?:
    | "order_contract"
    | "capacity_production"
    | "financial_performance"
    | "policy_regulation"
    | "risk_incident"
    | "corporate_action"
    | "market_sentiment"
    | "unknown";
  event_confidence?: "高" | "中" | "低";
  published_at?: string | null;
  url?: string | null;
  stock_codes?: string[];
  relation_types?: string[];
  sentiment?: string;
  scope_type?: "macro" | "industry" | "region" | "company" | string;
  scope_tags?: string[];
  mapped_stock_codes?: string[];
}

export interface NewsImpactFinding {
  target: string;
  direction: string;
  confidence: string;
  evidence_confidence?: "高" | "中" | "低";
  impact_chain: string;
  evidence?: NewsEvidence[];
  pending_checks?: string[];
}

export interface NewsSentimentGroups {
  mode?: string;
  positive?: NewsEvidence[];
  negative?: NewsEvidence[];
  mixed?: NewsEvidence[];
  uncertain?: NewsEvidence[];
}

export interface NewsRagResult {
  scope_codes?: string[];
  relation_count?: number;
  message_count?: number;
  findings?: NewsImpactFinding[];
  sentiment_groups?: NewsSentimentGroups;
  us_market_brief?: Record<string, unknown>;
  notes?: string[];
  refresh?: NewsRefreshReport;
}

export type ResearchSourceTier =
  | "policy_official"
  | "news_media"
  | "filing"
  | "financial_snapshot"
  | "news"
  | "research_report"
  | "community"
  | string;

export interface ResearchMessage {
  id: string;
  document_id: string;
  stock_code?: string | null;
  title: string;
  summary: string;
  sentiment: string;
  source_tier: ResearchSourceTier;
  source_name: string;
  published_at?: string | null;
  fetched_at_epoch_ms?: number | null;
  article_summary_fetched_at_epoch_ms?: number | null;
  summary_kind?: "article_summary" | "excerpt" | "unavailable";
  url?: string | null;
  unread: boolean;
  scope_type?: "macro" | "industry" | "region" | "company" | string;
  scope_tags?: string[];
  mapped_stock_codes?: string[];
  citations?: ResearchCitation[];
}

export interface NewsSourceRefresh {
  source_id: string;
  source_name: string;
  successful_requests: number;
  failed_requests: number;
  fetched_count: number;
  errors: string[];
}

export interface NewsRefreshReport {
  status: "success" | "partial" | "failed" | "empty";
  fetched_count: number;
  summary_count: number;
  completed_at_epoch_ms?: number;
  sources: NewsSourceRefresh[];
}

export interface ResearchCitation {
  unavailable?: boolean;
  citation_id: string;
  document_id: string;
  chunk_id: string;
  title: string;
  excerpt: string;
  source_tier: ResearchSourceTier;
  source_name: string;
  published_at?: string | null;
  url?: string | null;
  page_number?: number | null;
  lexical_score: number;
  vector_score?: number | null;
  retrieval_score: number;
  remote_export_allowed?: boolean;
}

export interface ResearchAnswer {
  id?: string;
  thread_id?: string | null;
  mode: "evidence_only" | "model" | string;
  question: string;
  answer: string;
  citations: ResearchCitation[];
  created_at_epoch_ms?: number;
  model_warning?: string;
  vector_warning?: string;
  evidence_status?: EvidenceStatusSummary | null;
  remote_evidence_policy?: {
    remote_safe_only?: boolean;
    private_evidence_egress_allowed?: boolean;
    warning?: string;
  } | null;
}

export interface ResearchThread {
  id: string;
  title: string;
  stock_code?: string | null;
  created_at_epoch_ms: number;
  updated_at_epoch_ms: number;
}

export interface KnowledgeDocumentStatus {
  document_id: string;
  title: string;
  source_tier: ResearchSourceTier;
  chunk_count: number;
  embedding_count: number;
  indexed: boolean;
  updated_at_epoch_ms: number;
}

export interface ResearchOverview {
  schema_version: number;
  database_path?: string;
  document_count: number;
  chunk_count: number;
  unread_count: number;
  unread_by_stock?: Record<string, number>;
  updated_at_epoch_ms?: number;
  last_refresh_at?: string | null;
  last_updated_at?: string | null;
  source_counts?: { source_tier: ResearchSourceTier; count: number }[];
  messages: ResearchMessage[];
  retrieval?: {
    lexical?: string;
    vector?: Record<string, unknown>;
    rrf_k?: number;
    citation_limit?: number;
  };
}

export interface ResearchQueryResult extends ResearchAnswer {
  query: string;
  community_only?: boolean;
  fact_supported?: boolean;
  retrieval_mode?: "bm25" | "hybrid_rrf" | string;
}

export interface ResearchIndexStatus {
  schema_version: number;
  document_count: number;
  chunk_count: number;
  fts_count: number;
  embedding_count: number;
  database_bytes: number;
  healthy: boolean;
  fts_healthy?: boolean;
  integrity_healthy?: boolean;
  hybrid_ready?: boolean;
  fts_missing_count?: number;
  fts_orphan_count?: number;
  embedding_pending_count?: number;
  embedding_stale_count?: number;
  embedding_orphan_count?: number;
  embedding_invalid_count?: number;
  vector?: Record<string, unknown>;
  documents?: KnowledgeDocumentStatus[];
}

export interface RagPackBuildResult {
  path?: string;
  document_count?: number;
  chunk_count?: number;
  content_hash?: string;
  embedding_model?: string;
  embedding_backend?: string;
  embedding_quantization?: string;
  embedding_dim?: number;
  notes?: string[];
}

export interface RagPackHit {
  chunk_id?: string;
  document_id?: string;
  score?: number;
  title?: string;
  text?: string;
  source?: string;
  source_tier?: string;
  published_at?: string | null;
  url?: string | null;
  stock_codes?: string[];
  relation_types?: string[];
  sentiment?: string;
}

export interface RagPackQueryResult {
  hits?: RagPackHit[];
  manifest?: Record<string, unknown>;
  notes?: string[];
}

export interface UpstreamRagBuildResult {
  pack_path?: string;
  manifest_path?: string;
  manifest?: Record<string, unknown>;
  quality?: { errors?: string[]; warnings?: string[]; [key: string]: unknown };
  notes?: string[];
}

export interface UpstreamRagTransferResult {
  manifest_url?: string;
  pack_url?: string;
  token?: string;
  expires_at?: string;
  qr_svg?: string | null;
  descriptor_json?: string;
  notes?: string[];
}

export interface AgentIntent {
  kind?: string;
  query?: string;
  symbols?: string[];
  window?: string | null;
  depth?: string;
  mode?: string;
}

export interface AgentToolCall {
  id?: string;
  tool?: string;
  label?: string;
  status?: string;
  input?: Record<string, unknown> | null;
  output_summary?: string | null;
  warnings?: string[];
}

export interface AgentEvidenceItem {
  id?: string;
  citation_id?: string;
  document_id?: string;
  chunk_id?: string;
  title?: string;
  source?: string;
  level?: string;
  summary?: string;
  excerpt?: string;
  summary_kind?: "article_summary" | "excerpt" | string;
  source_tier?: string;
  published_at?: string | null;
  url?: string | null;
  report_period?: string | null;
  period_end?: string | null;
  currency?: string | null;
  unit?: string | null;
  verification_status?: string | null;
  audit_status?: string | null;
  stock_codes?: string[];
  remote_export_allowed?: boolean;
  unavailable?: boolean;
  data_status?: "valid" | "stale" | "unavailable" | "missing" | string;
  metadata?: Record<string, unknown>;
}

export interface AgentTaskPlan {
  task_type: string;
  market: string;
  securities: string[];
  time_range?: {
    start_date?: string | null;
    end_date?: string | null;
    as_of?: string | null;
    label?: string;
  };
  required_tools: string[];
  evidence_requirements: string[];
  uncertainties: string[];
  needs_clarification: boolean;
  clarification_prompt?: string | null;
}

export interface EvidenceStatusSummary {
  status: "ready" | "missing" | "stale" | "community_only" | "unavailable" | "partial_unavailable" | string;
  reason?: string;
  citation_count?: number;
  unavailable_count?: number;
  stale_count?: number;
  community_only?: boolean;
  fact_supported?: boolean;
  as_of?: string | null;
}

export interface AgentPersonalLearningMeta {
  enabled: boolean;
  paused?: boolean;
  applied: boolean;
  version_id?: string | null;
  source_kind?: string | null;
  remote_sent?: boolean;
  reason?: string | null;
}

export interface AgentResearchContext {
  market: "hk";
  source_run_id?: string;
  stock_code: string;
  snapshot_at_epoch_ms: number;
  evidence: AgentEvidenceItem[];
  data_gaps: string[];
  reused?: boolean;
}

export interface AgentAnswerSection {
  title?: string;
  bullets?: string[];
  provenance?: "model_inference" | string;
  evidence_basis?: string;
}

export interface AgentHarnessMeta {
  prompt_version?: string;
  policy_version?: string;
  profile_id?: "deterministic_v1" | "quick_agent_v1" | "hot_money_early_v1" | "value_compounder_v1" | string;
  model_used?: boolean;
  model?: string | null;
  model_outcome?: string;
  api_format?: string;
  personal_learning?: AgentPersonalLearningMeta | null;
}

export interface AgentResult {
  reply?: string;
  action?: string;
  intent?: AgentIntent | null;
  task_plan?: AgentTaskPlan | null;
  evidence_status?: EvidenceStatusSummary | null;
  remote_evidence_policy?: {
    remote_safe_only?: boolean;
    private_evidence_egress_allowed?: boolean;
    warning?: string;
  } | null;
  community_only?: boolean;
  fact_supported?: boolean;
  shared_retrieval_contract?: string;
  tool_calls?: AgentToolCall[];
  evidence_summary?: AgentEvidenceItem[];
  answer_sections?: AgentAnswerSection[];
  model_answer_sections?: AgentAnswerSection[];
  warnings?: string[];
  next_actions?: string[];
  criteria?: ScreenCriteria | null;
  backtest?: Record<string, unknown> | null;
  news_rag?: Record<string, unknown> | null;
  observe?: Record<string, unknown> | null;
  sector_screen?: Record<string, unknown> | null;
  graph_screen?: Record<string, unknown> | null;
  trend_screen?: Record<string, unknown> | null;
  data?: Record<string, unknown> | null;
  harness?: AgentHarnessMeta | null;
  research_context?: AgentResearchContext | null;
}

export interface AgentStreamEvent {
  run_id?: string;
  type?: "status" | "result" | "error" | string;
  stage?: string;
  label?: string;
  percent?: number;
  action?: string;
  response?: AgentResult;
  message?: string;
  payload?: unknown;
}

export interface DataStatus {
  market?: "cn" | "hk";
  source?: string;
  cache_dir?: string;
  cache_bytes?: number;
  cache_limit_bytes?: number;
  cache_usage?: number;
  universe_count?: number;
  universe_cache_path?: string | null;
  universe_updated_at?: string | number | null;
  quote_generated_at?: string | number | null;
  quote_trade_date?: string | null;
  current_trade_date?: string | null;
  history_updated_at?: string | number | null;
  financial_updated_at?: string | number | null;
  industry_options?: string[];
  generated_at?: string | number | null;
  universe_age_hours?: number | null;
  stale?: boolean;
  policy?: Record<string, unknown>;
  notes?: string[];
  external_data?: {
    available?: boolean;
    schema_version?: number;
    database_path?: string;
    database_bytes?: number;
    warning_threshold_bytes?: number;
    capacity_warning?: boolean;
    record_count?: number;
    sources?: Array<Record<string, unknown>>;
    migrations?: Array<Record<string, unknown>>;
    pending_foreground_retries?: number;
    needs_user_retry?: number;
    automatic_cleanup?: boolean;
  };
}

export interface WatchlistItem {
  code: string;
  name?: string;
  industry?: string;
  province?: string;
  region?: string;
  city?: string;
  added_at?: string;
  source?: string;
  screenCriteriaSummary?: string;
}

export interface LlmSettings {
  active_provider_id?: string;
  providers?: LlmProviderSettings[];
}

export type LlmApiFormat = "openai_chat" | "openai_responses" | "anthropic_messages";
export type LlmEndpointMode = "base_url" | "full_url";

export interface LlmProviderSettings {
  id?: string;
  name?: string;
  provider?: string;
  api_key?: string;
  base_url?: string;
  model?: string;
  api_format?: LlmApiFormat;
  endpoint_mode?: LlmEndpointMode;
  custom_user_agent?: string;
  temperature?: number;
  timeout?: number;
  json_mode?: boolean;
  remember_key?: boolean;
}

export interface LlmModelOption {
  id: string;
  name?: string | null;
  owned_by?: string | null;
}

export interface LlmModelListResult {
  provider?: string;
  endpoint?: string;
  count?: number;
  models?: LlmModelOption[];
}

export interface LlmConnectionTestResult {
  ok: boolean;
  endpoint?: string;
  status?: number;
  elapsed_ms?: number;
  api_format?: LlmApiFormat;
}

export interface StockRowView {
  code: string;
  name: string;
  isSt?: boolean;
  industry?: string;
  price?: number;
  quoteTime?: string;
  quoteCurrency?: string;
  quoteSource?: string;
  hkFinancial?: HkFinancialSnapshot;
  hkFinancialError?: string;
  trendSignal?: TrendIndicatorSignal;
  analysisEndDate?: string;
  change_pct?: number | null;
  pe?: number;
  pb?: number;
  eps?: number;
  roe?: number;
  market_cap_billion?: number;
  score?: number;
  scoreLabel?: string;
  reasons?: string[];
  concept?: string;
  qualityScore?: number;
  trendScore?: number;
  riskScore?: number;
  balancedScore?: number;
  factorScores?: Record<string, number>;
  industrySampleCount?: number;
  scoreBreakdown?: ScoreContribution[];
  reasonTags?: string[];
  riskTags?: string[];
  suitablePeriods?: string[];
  explanation?: SelectionExplanation | null;
  raw?: unknown;
}

export type PanelKey =
  | "screen"
  | "sectorScreen"
  | "boardScreen"
  | "graph"
  | "trendScreen"
  | "backtest"
  | "newsRag"
  | "ragPackBuild"
  | "ragPackQuery"
  | "upstreamScan"
  | "upstreamImport"
  | "agent"
  | "observe";

export { isMarketCapability, parseSecurityId } from "../lib/marketDomain";
export type {
  CapabilityFreshness,
  CapabilityId,
  CapabilitySourceEvidence,
  CapabilityStatus,
  CoverageSummary,
  CurrencyCode,
  MarketCapability,
  MarketId,
  Money,
  Quantity,
  SecurityId,
  SecurityKind,
} from "../lib/marketDomain";
