# 股选优 v0.6.5

v0.6.5 在保持研究定位与冻结架构契约的前提下，完成了 Agent/RAG 路由与证据契约收敛、真实对话个人学习与 GEPA 治理、服务端权威情绪参数验证、财经信息抓取模块并发/安全/存储优化、桌面研究工作区易用性升级以及低风险工具链与依赖更新。

## 更新内容

### 1. Agent 与 RAG 路由收敛及共享证据契约
- 引入结构化 `AgentTaskPlan` 与歧义/指代澄清门禁，消除关键词路由与模型重规划之间的重复调用；`quick` 模式迁移至 `quick_agent_v1`（配置可用模型时走受限工具循环，未配置或回退时返回本地确定性基线）。
- 抽出共享取证入口 `research::query_research_evidence_shared`（契约 `research-evidence-v2`），Agent 与消息页研究问答共用统一的 `as_of` 时间过滤、`remote_safe_only` 隐私边界、社区线索拦截、`[E#]`/`[C#]` 引用校验与 `ready`/`missing`/`stale`/`community_only`/`unavailable` 状态语义。
- 修复 `agent_ledger.rs` 与前端类型对 `quick_agent_v1` 的归桶对齐，并同步更新 `docs/rag-agent-governance.md`。

### 2. 真实对话个人学习与 GEPA 治理
- 移除独立的“研究画像”产品入口，在 `evolution/self-evolution.sqlite` 中完成可恢复 `v2 → v3` 迁移，保留既有历史规则与复盘记录。
- 开启个人学习后按当前用户（`user_scope_id`）严格隔离采集真实对话、工具轨迹、引用与明确反馈/纠偏样本，按会话与时间切分训练/验证集防止泄漏，仅在安全、引用/事实保留与带标签验证门禁全通过后自动应用到当前用户的普通 Agent，支持版本暂停、恢复、回滚与两步确认删除。
- 默认仅本地存储与使用（`allow_remote_learning_llm = false`），远程端点判定 fail-closed，写入或发送前统一脱敏 API 密钥、凭据与私网/本地端点（含 `172.16-31.*`、`[::1]`、无端口 `localhost/` 及 `.local`/`.internal`）。
- 明确标注内置 GEPA 评测集（`agent-gepa-eval-v1`）为 `synthetic_benchmark`，仅作离线回归基线，不作为真实对话效果证明。

### 3. 情绪参数服务端权威验证与临时应用
- 情绪参数候选由后端基于动态历史区间运行同快照基线/候选对比回测（入选数、收益、超额、回撤与 10bps 交易成本）并签发权威 `validation_id`，拒绝客户端自填 `passed: true` 及任何改写正式 PIT `ScoringParameters` 权重的请求。
- 明确标注 `validation_tier: "research_candidate_only"` 与 `formal_scoring_eligible: false`；前端支持中文指标与单位展示、基线/候选对照表、一键临时应用至自定义选股并自动切换标签页，以及一键还原应用前条件。
- 修复前端 `parseSentimentStrategySaveResponse` 保留服务端权威字段，并为个人学习状态与情绪校验响应补齐嵌套契约校验。

### 4. 财经信息抓取模块优化与安全加固
- **传输与并发**：Windows 财经抓取改为 **reqwest-first**（复用连接池并遵循 `network_proxy_mode` / `proxy_mode` 代理配置），对瞬态 `429`/`503`/`504` 增加有界重试；Windows PowerShell 回退移入 `run_transport_bound` 并改用 `spawn`/`try_wait` 硬截止强杀，防止阻塞 Tokio 线程或泄漏子进程。
- **SSRF 与重定向边界**：Rust 与 PowerShell 双重限制仅允许 `http/https`（封堵 `file://`），禁止重定向模式下拒绝非 2xx 响应体；公开源与 `GP_NEWS_GUBA_URLS` 分别使用逐跳校验重定向客户端，拦截 IPv4-mapped/compatible IPv6、CGNAT、本机尾点域名及内网跳转。
- **解析、去重与时间戳**：四个按股抓取器改为有限并发并保留单股部分成功，个股源/公开源/美股简报三阶段并行且美股简报透传代理；消除同花顺/股吧 fallback URL 与规范 URL 导致的 SQLite `UNIQUE` 冲突并保留多股代码并集；修复 HTML 列表祖先越界伪造日期、`<![CDATA[...]]>` 被删空及字面量 `<` 被截断；打通 RFC 2822 与偏移时间戳在研究检索、情绪快照与 365 天保留期清理（含 `news_media`）中的一致解析。
- **摘要补全与研究库性能**：文章摘要补全增加 6 小时不可用冷却、批内同 URL 去重、代理维度客户端缓存、HTTP 字符集解码、`run_cpu_bound` 异步抽取并在 `news_evidence` 透出；全仓共享唯一 `runtime::shared_jieba()`；修复 `api_news_rag` 港股异步入库、HK 研究库水印+写纪元防重复全量同步、精确 `mutated` 控制 `VECTOR_CACHE` 失效、`entities` FTS 刷新及 `policy_official` 检索多样性优先级。

### 5. 工作区易用性升级、9 项核心缺陷修复与架构治理
- 修复跨市场自选覆盖、龙虎榜机构净买条件未贯通选股/趋势/回测、回测参数跨页传递、趋势选股 MA120/60 日预热不足、新闻证据三栏布局与简报样式、主候选上限 50→100 单调池容量、自定义选股排序被覆盖及选股模式并发锁冲突等 9 项缺陷。
- 升级桌面端研究工作区与交互提示：统一“复盘”入口展示个人学习实时状态，Agent 回答新增可点击 `next_actions` 快捷填充、未生效原因说明及直达管理按钮，消息问答透出证据状态与远程外发策略提示，选股页支持后台运行标签指示。
- 完成 Tauri 组合根与 God Module 架构治理：拆分 `news_rag/{transport,llm}.rs`（`news_rag.rs` 降至 4,153 / 4,835 行），迁移 `financial_period_rank` 打破 `market_domain -> observe` 14 模块环并在 `scripts/rust-architecture/policy.rs` 加固叶子层守卫，留档 `docs/adr/ADR-001-pre-065-news-fetch-and-architecture-governance.md`。

### 6. 工具链与低风险依赖更新
- 前端：TypeScript `7.1.1-rc → 7.1.2`（正式版）、Vite `8.4.2 → 8.4.6`、`@vitejs/plugin-react 6.3.1 → 6.4.0`、`lucide-react 1.90.0 → 1.96.0`、`@types/react 19.3.3 → 19.3.4`；Playwright 保持固定在已验证的 `1.64.1`。
- 桌面与 Rust：`@tauri-apps/cli 2.13.0 → 2.13.1`、`tauri 2.13.0 → 2.13.1`、`tauri-build 2.8.0 → 2.8.1`、`tokio 1.54.1 → 1.55.0`、`rustls 0.23.46 → 0.23.49`、`aws-lc-rs 1.19.0 → 1.20.0`、`hyper 1.12.0 → 1.13.1` 等兼容补丁更新；`fastembed` 保持 `7.7.0`（规避 `7.8.2` 在 `default-features=false` 下导致 `tokenizers` 缺少 `onig` 的编译问题），`dsrust-gepa` 保持锁定 `=0.1.0-alpha.3`。

## 自动化验证记录

- 版本一致性与发布门禁：`node scripts/check-version-consistency.mjs` 与 `npm --prefix desktop/frontend run test:version` 通过（`0.6.5` / Android `versionCode: 605`）。
- 架构与契约门禁：`scripts/check-tauri-composition-root.test.mjs`（6/6，153 冻结 IPC 命令与文件行上限不变）、`scripts/rust-architecture`（37/37 AST 守卫自测、`compare public-contracts.json` 与 `check all`）全部通过。
- Rust 测试与编译：`native/gp-core` 137 passed / 1 ignored；`native/gp-research` 78 passed；`desktop/src-tauri` 885 passed / 8 ignored、两条精确检索 CI 门禁及 `--features eval-replay` / `--features gepa-lab` 均通过。
- 前端与视觉回归：`npm audit` 0 漏洞；`build:app`（主入口 gzip 约 96.3KiB）、Vitest 117 文件 / 1,007 项单测、CSS/颜色/主题/密度/未样式类审计，以及桌面 Playwright 回归（82 组新闻 + 4 组 Agent + 6 组回测截图与交互检查）与 GitHub Actions CI 均已通过。

## 已知边界

- `adaptive_swing_v1` 严格样本外发布门槛仍缺少全市场点时（PIT）历史因子快照数据，本版本不宣称该严格门槛已通过；情绪参数候选同样保持 `research_candidate_only`，不改写正式评分权重。
- 内置 GEPA 评测集（`agent-gepa-eval-v1`）为合成基线集，不作为真实用户对话效果证明。
- 已完成 Windows x64 NSIS 安装包与 Android ARM64 签名 APK 的正式构建，并核验版本元数据、Android APK 签名与 SHA-256。尚未执行 Windows 或 Android 真机安装与升级验收。

## 发布产物

| 平台 | 目标附件名 | 版本元数据 | 状态 |
| --- | --- | --- | --- |
| Windows x64 | `guxuanyou_0.6.5_windows_x64_setup.exe` | 34.56 MiB；`0.6.5`；Authenticode `NotSigned` | SHA-256 `E9F90320E4FACBD64707086FF0570DB6A42817FDAC33CC72E8B22270432BD453` |
| Android ARM64 | `guxuanyou_0.6.5_android_aarch64_release_signed.apk` | 40.71 MiB；`applicationId=com.tutict.stockoptimizer`；`versionName=0.6.5`；`versionCode=605` | SHA-256 `DB1A22F783137F00D7FC4422E689C50BCEB33C2A04FC59DF036A3FF6389F2995`；APK v2/v3 签名通过，证书 SHA-256 `9413a80ba4bf90ef051f3528fbf273ac99cd28e16e386f844889b967929fb191` |
