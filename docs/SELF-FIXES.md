# 自修复记录

本文件登记上游尚未修复的本地补丁，以及本包装包自有实现的适配与修复；两类来源分节标明，与 [SPEC.md](SPEC.md) 的稳定条款一一对应。「此前已有」不代表官方上游已有。合并、rebase、替换 vendor 或升级上游之前必须先读本文，逐条判断上游是否已经提供等价行为：

- **上游已提供等价实现**：删除对应的补丁步骤（锚点被上游改动时补丁器会直接失败，不会静默跳过），在 [MAINTENANCE.md](MAINTENANCE.md) 中把实现位置改为上游来源，并把下表对应行标为「已被上游 \`<提交>\` 替代」。保留审计记录，不删除本文。
- **上游仍未修复**：保留补丁步骤，按「合并时复核」列在候选构建上重新验证，并把新的上游基线写进本页。

2026-11-28 在固定上游 `191af192` 上复核。B25 和 B26 仍需本地补丁。B28 的上游差异与事故证据见 [191af192 合并审计](audits/2026-11-28-upstream-191af192.md)。2026-11-30 追加复核：B29 仍需本地补丁，证据见[折叠后渲染退回原文审计](audits/2026-11-30-fold-client-fallback.md)。2026-12-09 追加复核：B32 的快速路径续轮分支仍需本地补丁，0.8.8 修复已提交（未推送），证据见[快速路径续轮审计](audits/2026-12-09-model-switch-fastpath-replay.md)。2026-12-11 追加复核：B33 的大历史 fork 可比较性判定仍需本地补丁，证据见[大历史 fork 审计](audits/2026-12-11-fork-wire-comparability.md)。下表行号沿用 2026-11-24 基线 `3afa91562`。

| 编号 | 条款 | 症状 | 根因（上游位置，2026-11-24 基线） | 本地修复 | 上游状态 | 合并时复核 |
| --- | --- | --- | --- | --- | --- | --- |
| SF-01 | B25 | DSH 客户端拿到终止帧后立即断开，bili 把这类正常收尾记成 `client aborted mid-stream`，并对已完成的回合执行 `noteAbortedTurn` → `absorbAbortedTurnGrowth` 把 nudge 的 growth 参考点抬到最新 meter，growth 门长期为 0，提醒只剩 0.7 的 ESC 门在触发 | `src/plugin.ts` 的 catch 只用连接状态判断：`if(res.destroyed\|\|res.writableEnded){…;if(session)noteAbortedTurn(session);…}`（基线 :4156、:5243 两处）；另外 OpenAI 风格 SSE 只在 `[DONE]` 置 `sawTerminal`，`finish_reason` 帧只置 `isTerminal`（compare 中 `processOpenai` 与 `processGoogle` 不对称），客户端恰好在 `finish_reason` 帧后挂断时终止证据缺失 | 补丁步骤 24（catch 以 `sawTerminal` 分类，真 abort 仍记 `noteAbortedTurn`）+ 步骤 26（OpenAI `finish_reason` 帧同时置 `sawTerminal`，与 Google 路径对齐） | 未修。基线 master 两处仍是裸 `noteAbortedTurn`，无终止判定；相关 issue #4059 与 PR #4062（终止帧之后不再报 truncation）仍未合并 | 用下方命令确认两处 catch 已带终止判定、`processOpenai` 与 `processGoogle` 对称；上游若改用它自己的判定，删除步骤 24/26 并把 e2e 断言改为上游日志 |
| SF-02 | B26 | 上游/网络失败时 `armFailureShrink` 用字符数当作 token 数武装应急缩窗，约 3 倍放大（实测 659,983 vs 真实 217K），`lastInputTokens` 被抬到不可能的值，诊断与后续预检都按假基线工作 | `src/server.ts` 的 `outboundPayloadBreakdown`：`const armEstimate=Math.max(textEstimate,estimateCoreMessagesUpper(msgs))+overheadEstimate+imageTokens;`，而 `estimateCoreMessagesUpper` 在 `src/preflight.ts` 返回的是 `chars` 字符数（不是 token） | 补丁步骤 25：`Math.ceil(estimateCoreMessagesUpper(msgs)/3)`，把字符质量换算回 token 上界；CJK 由 `defaultCountTokens` 精确计价并已由 `textEstimate` 承载 | 未修。同一口径问题见上游 issue #7201（首个请求的压缩计量按字符计）；PR #5501 只是拒绝 estimate 级 arm，没有换口径 | 用下方命令确认 `armEstimate` 仍以字符为界且未自带 token 换算；上游若改为 token 口径或增加证据等级，删除步骤 25 并核对 `armFailureShrink` 的门槛语义 |
| SF-03 | B26 附属 | 自修复的测试替身（mock 网关的 `hold` 计划）只用于本地 e2e，不改变产品行为 | — | `scripts/fixtures/e2e-mock/gateway.mjs` 的 `hold` 步骤 + `scripts/check-e2e-mock.mjs` 的 `clientCloseChecks()` 三个用例 | 不适用 | 上游 e2e 若覆盖同类场景，优先复用上游用例并删除本地替身 |
| SF-05 | B29 | 宿主重渲染后，折叠视图与全量原文出站交替出现（本机 136–245 KiB 与 793–870 KiB 交替 8 个周期） | `loadTranscriptBase` 找不到块覆盖 ID 后返回 `block-unanchored`，sticky 也失效时 `legacyFor` 返回客户端原文。该渲染早于折叠对账 | 步骤 9c 在 HTTP 折叠对账后按 `effectiveMessageIds` 从客户端重建，证据不足时继续原降级 | 固定上游 `191af192` 无此兜底 | 复跑 `check-client-fold.mjs` 和 `check-fold-seam.mjs`。上游若提供等价重建，移除步骤 9c 并登记等价来源 |
| SF-04 | B28 | 引用有编号，但 SQLite 无正文、无摘要覆盖也无明确历史移除状态 | 增量保存可跳过通过首尾检测的整个历史段，引用按完整账本独立写入。上游正文检查为正文到引用的单向检查 | 校验跳过位置、改走完整保存，并检查每条引用的正文状态 | 固定上游 `191af192` 无等价保护 | 复跑 `check-storage.mjs`，确认历史段中间变化、完整重存和缺口告警 |
| SF-06 | B31 | 压缩引用已有稳定 ID，但出站仍携带大量已覆盖历史 | 固定上游 `191af192` 中，OpenAI watermark 的 SQLite 窗口以协议消息计数判断核心消息 ID 能否沿用。助手拆为推理与工具调用后两种计数不同 | 按原解析窗口的核心消息数量，从 Stage 0 已绑定的列表取尾段落库 | 固定上游 `191af192` 无等价实现 | 用 `check-e2e-mock.mjs` 校验拆分消息在压缩前即可按引用找回，及两次压缩后实际出站。上游提供等价实现时保留回归并登记来源 |
| SF-07 | B32 | 切换供应商后首轮出站带旧推理；续轮命中快速路径时误标宿主压缩并裁剪引用，留下 active 块仍覆盖但引用缺失的半清理状态 | 固定上游 `191af192` 的快照按尾部拼接，推断式边界只用 ID 重合率，未消费有序历史连续性；快速路径续轮跳过已存历史核验，重锚出的新宿主 ID 未进入引用映射，边界清理也不保护活动块 | 0.8.7 起：OpenAI 全量重发比较已存历史并证明仅移除旧推理，渲染、覆盖对账和边界判断共用证明。0.8.8 补充：快速路径续轮同样核验，`reasoningOnlyResidual` 作为已解释结果；重放宿主 ID 以别名进入 `messageRefs.byRaw`，`byRef` 仍指向稳定 ID；重放行继承稳定时间戳；`applyCompactionArchive` 保留活动块引用的 ID。补丁器整体替换 0.8.7 注入，避免旧返回行和重复参数 | 固定上游 `191af192` 无等价实现；0.8.8 仍为本地补丁 | 用 `check-fold-seam.mjs --reasoning-replay` 与 [B32 审计](audits/2026-12-01-openai-reasoning-replay.md)、[快速路径续轮审计](audits/2026-12-09-model-switch-fastpath-replay.md) 复核；候选须覆盖再次整体重分配 ID 与真实改写负向用例。上游若提供等价实现，保留回归并登记来源 |
| SF-08 | B33 | 大历史 fork 首轮重新发送全部原文，输入从约 67k 暴涨到 657k token；普通压缩随后重新恢复 | 固定 `191af192` 的全量重发优化将 `messages` 暂置 null，`preparePluginWireMetadata` 却在物化前检查该占位；`messages ?? input ?? contents` 得到 undefined，被当成不支持文本比较并写入父会话。相同请求哈希让旧错误判定继续保留 | 0.8.9：proxy/native 共用 `patch-fork-wire.mjs`，延迟路径按真实消息跨度逐条核验，证明版本触发同哈希旧判定刷新及持久化；不放宽真实不支持内容和 fork 完整性门 | 固定上游 `191af192` 无等价实现 | `check-fork-wire.mjs` 验证两种解析及旧构建对照；`check-e2e-mock.mjs --fork-only` 验证完整 native 收养、首轮摘要/体积、HIT/MISS、重启/孙 fork/旧判定更新、分叉与附件/冲突拒绝。上游替代须保留同等首轮出站回归 |

## 2026-12-14：0.9.2 的独立宿主适配修复

固定来源仍为 bili npm `0.1.219`（构建 `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`）及 accelerator `2.3.0`。宿主样本为本机 ASAR 的 DSH `0.3.0-rc.1`，没有替换上游基线；下列缺口在该固定产物上确认，未宣称查询了最新上游主线。

| 编号 | 条款 | 症状与根因 | 独立修复入口 | 升级时复核 |
| --- | --- | --- | --- | --- |
| SF-09 | W9 | 外部 Node 代理不在 Electron ASAR 的包目录；初次 null 被永久缓存 | `patch-dsh-runtime.mjs`：宿主读真实 manifest，经 env/watcher/heartbeat 传递，未知可恢复、存活冲突为未知 | `check-dsh-runtime.mjs`；保留 ASAR 分离与旧 helper 对照，不扩大精确名单 |
| SF-10 | W5 | 0.3 fork 改走 createFromData，且 header 已在此前持久化；旧 shim 只包 create | `lib/fork-lineage.js`：双 AgentRegistry 入口和可选 sessionData.create 前置补齐 | `check-runtime.mjs`、`check-fork-host.mjs`；真实冷恢复、并发/嵌套与已有字段不得丢失 |
| SF-11 | W3 | 未注入上下文查 agentPresets 的异常被吞，一次失败后不再包 runtime register；Cordis 方法代理还会改变调用者归属 | `patch-bili-compaction-gate.mjs`：可选服务注入、原始 registry、保留 this 的 function wrapper、生命周期恢复 | `check-compaction-gate.mjs`、`check-compaction-host.mjs`；直接/嵌套、迟到/重载及 native off |
| SF-12 | W10 | 合并客户端仍用 billion-context 作为 bundle config key，管理器按实际包名查不到 | `patch-bili-client.mjs`：唯一注册锚点改为 bili-context-patch | `check-wrapper-compat.mjs` 执行实际 apply 与真实 manager ledger；旧 key 必须复现失败 |
| SF-13 | W3 | 组合层完整覆盖 retryableCodes，丢失 0.3 默认 INVALID_TOOL_ARGUMENTS | `patch-wrapper-layer.mjs`：保留全部来源码，补新默认和 MALFORMED_RESPONSE | `check-wrapper-compat.mjs`：真实 resolver、未来码保留、用户覆盖和旧层对照 |
| SF-14 | IMG-10a | 预算、备份和删除逻辑只识别旧 PI dict，独立 provider 行得到零操作 | `lib/defaults.js`：由真实运行插件/schema/provider 证明独立行身份，再按根路径预算 | `check-image-budget.mjs`、`check-image-budget-host.mjs`；dict/独立行、删除、重启、用户后改、冲突隔离和非 PI 拒绝 |

这些是本项目的独立适配，不记作上游新增功能；用户授权的独立 PI 行扩展已登记 SPEC 决策记录。每次更新须判断宿主/上游是否提供等价实现，替代时保留同等回归和证据。详细验证、安装及未覆盖范围见 [0.9.2 适配审计](audits/2026-12-14-dsh-030-compat-fixes.md)。

## 2026-12-15：自有实现的生命周期与首次迁移修复

本节六项均来自本包装包自己的代码，不是官方 bili/accelerator 的既有缺陷。SF-15、SF-16 是 SF-14 独立 PI 行扩展的遗漏；其余是自有代码此前已存在的边界问题。版本保持 0.9.2，实际验证与构建标识见 [本轮记录](audits/2026-12-15-own-lifecycle-fixes.md)。

| 编号 | 条款 | 自有问题与修复范围 | 回归入口 |
| --- | --- | --- | --- |
| SF-15 | IMG-10a | 独立 PI 行暂时不可见/disabled 被当成删除；改为区分删除证据与活动快照缺失，保留原预算恢复记录 | `check-image-budget.mjs`、`check-image-budget-host.mjs` |
| SF-16 | IMG-10a | 第二个 writer 误删本 context 看不到的 root 备份；按稳定 writer 身份与活实例 claim 管理归属，保留其他 writer 记录 | 两个 image-budget 入口；真实隔离 host 与冷恢复 |
| SF-17 | IMG-10a | read/merge/rename 没有全程互斥，并发提交丢不同键；完整事务持锁、唯一临时文件、异常回收 | `check-image-budget.mjs` 内的实际 Node worker 回归 |
| SF-18 | W5 | fork shim 多 owner FIFO 销毁留下失活前驱；共享 owner 与描述符恢复，中途安装失败撤销已装包装 | `check-fork-host.mjs --unit-only` 及显式真实 host |
| SF-19 | I3 | 跟随表达式只按包含包名判断，误删用户附加条件；只识别本包精确历史生成式 | `check-wrapper.mjs`、`check-runtime.mjs` |
| SF-20 | I3 | 只拒绝 package-moved，忽略 module-comparison/pending；按真实 HMR 结果保留未完成状态，要求包装 entry 已生效 | `check-runtime.mjs` |

官方固定 `billion-context@0.1.219` 的后端 `fallback` 与客户端 `viaFallback` 字段错配及归属判断已在原包中存在，本 fork 详情 WebView 接入放大其可见影响；上一轮按「只修自有」授权不修改，当轮仍是已知未修问题；后续单独授权与本地修复见下方 SF-21，不追溯改写上一轮范围。未核查官方最新主线的修复状态，不宣称整包无缺陷或可发布。

## 2026-12-15：官方 fallback/viaFallback 错配与会话串页（SF-21）

这是上一轮「只修自有」范围之外的后续授权，不是 SF-15–SF-20 的来源改判。固定官方 bili npm `0.1.219` / build `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b` 中，后端 `handlePluginStatus` 的 latest fallback 返回 `fallback: true`，官方 parser 只读 `viaFallback`，官方 `sessionOurs` 也已存在；本 fork 的完整详情 WebView 接入使同用户其他会话详情可见。主线程进一步核实真实 route 在 latest session 缺 conversation 反向索引时，`conversationIdForSession(latest.id) ?? conversationId` 可把请求 host 写回响应，故 fallback 声称同 host 也不证明归属。本轮未查询官方 latest、未升级 vendor，不能据此推断官方最新修复状态。

| 编号 | 条款 | 官方既有问题与本地修复 | 永久回归与当前状态 |
| --- | --- | --- | --- |
| SF-21 | W8 | 在 `scripts/patch-bili-client.mjs` 将 parser 规范化为 `viaFallback = o.fallback === true \|\| o.viaFallback === true`；宿主 ID 已知时只接受有效 `status.ok === true`、`status.viaFallback !== true` 且 conversationId 严格等于宿主；所有 latest fallback（含声称同 host）均拒绝，不改后端 wire；无 host 保留全局 latest。framed 另要求有效 status 且 `status.sessionId === sessionId`，失败不可显示陈旧 guest；无数据/首包等待/旧代理/外链/lease 导航边界不变 | `scripts/check-upstream-ux.mjs`：真实 route 输出 → 真实 parser → 实际 contextPanel，foreign/已知 host fallback guest 0 / 非 fallback 同 conversation guest 1；真实后端无 conversation mapping 回填 host 和声称同 host fallback 负向、missing/malformed/false/legacy/conflicting flags、坏 conversationId、无 host、sessionId 不一致、切换/刷新晚到和失败；exact old migration、最终字节幂等、partial/duplicate fail-closed 和固定旧行为动态负向。永久 fixture 为 `scripts/fixtures/context-session-ownership.mjs`；最终构建与隔离验证结果见下方独立审计 |

用户已授权本地修复，官方提供等价实现后切换；不是按版本号自动删除本地补丁。替代必须固定官方版本及完整 commit/build 来源，移除本地块后在最终产物上通过同等 route → parser → contextPanel 动态正反检查及幂等门禁，并保留 SF-21 编号、来源和 test 映射；anchor 漂移、already patched 或版本变化不能证明等价。版本保持 0.9.2，仅限仓库和隔离测试，不安装、重启、提交、推送或发布；真实 UI、长期和断电尚未完整验收。计划、后续证据与未覆盖项见 [会话 fallback 修复审计](audits/2026-12-15-session-fallback-fix.md)；[上一轮审计](audits/2026-12-15-own-lifecycle-fixes.md) 的未修结论保留为当轮历史事实。

## 2026-12-15：0.9.2 发布前边界复核

三项来自本包装包自有实现，发布前复核以定向 probe 确认；不把此前门禁通过解释为这些遗漏已覆盖。修复和永久回归完成后再更新本轮审计，不修改上游来源，也不替换历史验证事实。

| 编号 | 条款 | 自有问题与修复要求 | 回归入口 |
| --- | --- | --- | --- |
| SF-22 | IMG-10a | 已有备份后用户修改设置，本次预算重应用但备份提交失败；重读旧磁盘记录丢失 pending 最新恢复基线，卸载恢复到更旧设置。保留且核验失败提交的最新基线，不覆盖其他存活实例的新记录 | `check-image-budget.mjs`：已有备份 → 用户后改 → 写失败 → 恢复 I/O → 卸载，以及旧行为负向 |
| SF-23 | W5 | fork 已开始才加入新 owner，再销毁原 owner；原 ALS 被 disable，新 owner 没有该在途父上下文，子会话丢父关系。仍有 owner 时在途父上下文须保留，最后 owner 销毁后停止注入 | `check-fork-host.mjs --unit-only` 与真实 host；owner 迟加入、交接、并发/嵌套和末 owner 销毁 |
| SF-24 | W9 | 正常 heartbeat worker 固定首次 workerData 版本，首次未知之后不能恢复。宿主重新探测并更新同一 worker，不让普通 Node worker读取 ASAR | `check-dsh-runtime.mjs`：同 worker 未知 → 已知、已知 → 无效、原注册/重试与生命周期及旧补丁迁移 |

这些是既定用户后改保护、在途血缘与未知可恢复要求的补全，不扩大插件支持版本或真实 UI/模型验收范围。实现与实际验证见 [W9 与发布复核记录](audits/2026-12-13-upstream-driven-compat-warning.md)。

## 2026-12-16：PI 数量漏同步与字节超限逐张退役（0.9.3）

来源固定为本仓库 0.9.2 的包装代码，以及本机 DSH `0.3.0-rc.1` 的 PI、共享图片预算和原生退役模块；未升级 bili/accelerator。两个问题须分开归因：只同步三项是本包装包自己的遗漏，纯体积只卸最少数量则是宿主现有策略，按用户授权在插件层扩展批次。

| 编号 | 条款 | 根因与修复 | 永久回归及后续复核 |
| --- | --- | --- | --- |
| SF-25 | IMG-10a | `piImageBudgetOps` 只写字节/像素三项，漏了 PI 已支持的 `maxRequestImages` / `imageOffloadCountQuantum`，所以本机全局 20 / 15 没进入 PI。扩成五项，旧 dict 和独立 provider 都同步；默认总量改为 3.5 MiB，旧三项备份按原顺序迁移，显式配置及用户后改恢复保护保留 | `check-image-budget.mjs` / `check-image-budget-host.mjs`；新 DSH 必须验证真实 schema、20 / 15 写入与五项恢复，不只看键名 |
| SF-26 | IMG-10a | 宿主共享预算仅在数量超限时按 `countQuantum` 取整；纯字节超限仍只报最少 N=1，原生错误处理按 N 精确退役。`lib/image-offload.js` 在两类宿主错误 waterfall 前置把 N 按当前配置批次取整、按可卸 occurrence 封顶，一次写标准 `image/offload` 后重试；不修改 frozen failure 或再调用默认处理 | 永久 `check-image-offload.mjs` 及每个 host 样本的 `check-image-offload-host.mjs`，覆盖真实 PI 请求/错误/projection、原生 N=1 对照、15 / 30 / 不足一批、摘要、取消、连续追加、冷重放与 owner 销毁；上游等价替代必须保持同等回归 |

未来 DSH 版本先在其精确真实模块执行上述宿主回归，接口变化须修复后再登记支持，不得跳过场景或仅更新版本名单。模拟中的附件编码、模型传输、事件存储是隔离替身；没有宣称真实模型缓存命中率或完整应用 UI 已验证。最终构建、完整门禁、本机安装与生效边界见 [0.9.3 图片批次审计](audits/2026-12-16-pi-image-offload-0.9.3.md)。

更新 bili 或 accelerator 基线同样必须复核 SF-25 / SF-26，规则以 SPEC 第 7 节为准，操作入口见 [上游升级操作](MAINTENANCE.md#3-上游升级操作)。包装模块、installer 复制与卡片补丁均属于本地维护内容，不随 vendor 替换自动重建；等价替代保留稳定编号和永久测试。

## 2026-12-17：后台默认设置继承 HMR 事务（SF-27）

本包装包的 `lib/defaults.js` 在首次启用和 settings/adapter 事件后安排微任务，继承宿主 HMR 的 AsyncLocalStorage 标记。DSH 0.3 的 ConfigEditor 为 Settings 写入另取 `runExclusive`，于是压缩默认与 PI 图片预算均报 `HMR transactions cannot be nested`；即使原事务结束，旧异步标记也不会自动消失。这是自有后台任务排队的遗漏，已有配置编辑替身没有执行 HMR 队列，未覆盖该失败。

本机安装触发真实重载后进一步确认，旧实例的 PI 恢复在当前 HMR 事务中执行，另开 Settings 事务同样被拒绝；若直接退出标记后等待写入，又会与正在等待该卸载钩子的 HMR 互相等待。HMR 卸载先交还事务，将等待在途写入和恢复作为后续任务；正常卸载仍 await，原备份和新实例 claim 保护不变，不新增定时器。

真实模块再次重载还复现了同进程备份锁超时：新旧模块各自尝试文件锁，慢写入超过两秒后新实例提前放弃，claim 不能可靠保留。完整备份事务现在先进入同进程共享队列，跨 ESM 实例使用同一队列；空队列及时清理，跨进程仍执行原文件锁与接管证明。

| 编号 | 条款 | 修复与保留边界 | 永久回归 |
| --- | --- | --- | --- |
| SF-27 | I4 / IMG-10a | 安排两个默认 flush 时退出可选 `hmr.executing` 上下文；HMR 卸载先交还事务，再等在途写入并按原备份恢复；同进程新旧模块共享备份事务队列。Settings / ConfigEditor 的事务、跨进程文件锁与版本核对保留；显式关闭/gzip、PI 五项默认、普通卸载等待和新实例 claim 保护不变 | 显式 0.3 `check-settings-hmr-host.mjs`：固定真实 HMR 队列、ConfigEditor 独占写入、SettingsForms/Loader/PI；旧 defaults 双项报错、仅排队修复的恢复报错、同进程锁超时，首次启用、HMR 事件新增渠道、显式值与冲突、活配置 br、五项预算、普通/HMR 卸载、在途写入、实例交接、跨模块慢写入与队列清理、真正嵌套仍拒绝；接入完整 rc.1 host / CI |

来源固定为本包装包当前 0.9.3 修改与本机精确 `0.3.0-rc.1` 宿主，没有升级 bili/accelerator 或改宿主代码。后续宿主改变事务接口时必须保留同等初始化和事件回归，不能把 `queueMicrotask` 或延迟执行等同于退出异步上下文。修复和实测边界见 [本轮审计](audits/2026-12-17-settings-hmr-defaults.md)。

## 2026-12-17：已恢复 ID 适配误报与时间戳读取遗漏（SF-28 / SF-29）

来源固定为官方 bili npm `0.1.219` / build `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b` 与本仓库当前 0.9.3 候选，没有升级上游。用户明确授权修复正常使用时的误报并排查同会话其他问题。两个问题分别复现，不把横幅误报解释为存储损坏或第二压缩器。

| 编号 | 条款 | 根因与本地修复 | 永久回归及后续替代 |
| --- | --- | --- | --- |
| SF-28 | B32 | 官方横幅 `bili_conflictSeverity` 将全部残差事件计作 `signalN`，没有排除已恢复的 `id-churn-adoption`；本地此前只改了诊断建议，头部仍描述外部改写。`patch-conflict-adaptation.mjs` 将两种已恢复适配计入静默分类，纯适配诊断说明已恢复、无需处置，真实混合信号保留 | `check-upstream-ux.mjs` / `fixtures/conflict-adaptation.mjs`：用户形状的 20 条、两种适配、已处理原生记录、兄弟/查看器/名称猜测、混合真实信号、旧分类动态误报、完整迁移与幂等及残缺/重复拒绝；官方等价替代后仍须通过同等用例 |
| SF-29 | I1 / B7 | `serializeForStore` 将 `ts` 从正文移到 SQLite 独立列，但 `BatchedViewVerification` 只解析正文；已有时间在校验时消失，持续漂移导致全量重存与 JSON 副本冻结。`patch-storage-timestamps.mjs` 在校验读取器恢复有限列值，输入缺省时间只与已有首见时间对齐；不改格式、哈希、writer 默认或 digest 归一化，正式恢复保留 B7 的时间证明 | `check-storage.mjs` / `fixtures/storage-timestamps.mjs`：真实 SQLite 列/正文往返、0/无值/旧嵌入值、冷重开和实际盖戳节点、50 轮有时间戳/25 轮无时间戳追加及旧冻结解除、真实 digest 与正文变化检出、整体迁移和残缺/重复拒绝；不得以跳过抽样或一律忽略 ts 作为替代 |

本机只读证据、修复前后的隔离验证、最终构建与未覆盖项见 [本轮审计](audits/2026-12-17-conflict-adaptation-storage-timestamps.md)。固定版本存在缺陷不代表已核查官方最新主线状态；后续等价替代须固定完整来源并保留 SF 编号和行为回归。

## 2026-12-18：首次显示时间的跨秒续轮（SF-30）

SF-30（2026-12-18，B7 / B32）：发布 CI 的 Windows reasoning replay 发现保留消息的时间从 02:53:39 变成 02:53:40，完整前缀断言失败。可见证明此前只登记 fork pending 的首次时间，普通消息在初始高水位内实际显示后没有登记；续轮转换器的新时间因此无法恢复。`fork-timestamps.block.js` 对启用时输出中与已记录 stamp 一致的时间统一登记证明，仍不向未显示的旧消息赋时。完整旧 helper 精确迁移，未知或残缺 helper 拒绝。`check-views.mjs` 固定 1000 → 2000 和裸输入正反验证；`check-fold-seam.mjs` 强制跨秒后仍检查完整字节前缀，不删除时间或放宽断言。结果见 [0.9.3 发布核验](audits/2026-12-18-release-0.9.3.md)；后续替代须保留同等证明和跨秒回归。

## 2026-12-20：多图/重复附件还原失效与删除后的压缩块衔接（SF-31）

SF-31（IMG-12 已删除；B28/B29/B32）：固定 0.9.3 自有还原块以每张图独立的 `array.slice()` 保存消息，却要求多图匹配共用数组对象；同会话、协议、SHA 的键也不能区分重复附件所在消息，会被后一次覆盖。这两项由真实旧产物复现，不能推定它们解释了事故的全部低缓存命中。用户明确要求删除还原，所以整体移除像素缓存与发送接线，不能把扩大缓存或恢复旧字节当作修复。

`patch-host-image-retirement.mjs` / 两个 `host-image-retirement` 块以完整有序历史证明当前退役投影，按同消息的附件身份和 occurrence 保留 core/ref；原说明 core 空置，原图 core 承载当前占位，四协议出站过滤空行。只在证明成功且覆盖完整时复用原压缩块摘要；未证明、真实编辑或工具变化交回当前内容与原有严格对账，不能绕过 B10/B28。`check-host-image-retirement.mjs` 验证最终函数的多图/重复/部分退役、四协议、冷恢复、真实变化拒绝、完整迁移与幂等；`check-e2e-mock.mjs --images-only` 验证真实代理/SQLite 的现存块、续轮/重启/再次压缩，以及旧配置不能还原。后续上游提供等价投影时仍须固定来源并保留这些功能回归；历史还原正向不恢复。详见 [跟随宿主退役审计](audits/2026-12-20-follow-host-image-retirement.md)。

SF-31 的实际代理回归还固定了两项衔接问题：纯图片消息部分退役会重用宿主 ID，原 core/ref 不能被改作另一图片的别名；短会话首次压缩未必生成 `foldAnchorOrder`，完整有序 live 行仍可用于证明，不能误判为丢历史。两项均由最终函数检查及隔离 SQLite 的实际压缩/发送验证，坏顺序、缺行和真实改写继续拒绝。

原事故 ZIP 的 PI 转换又复现了初版遗漏的工具路径：工具图片在后续独立 `user` 载体中，全部退役使载体消失和 wire 序号前移；追加的新载体会重用已保留空行的生成 ID。联合证明工具 run 与载体，仅补偿已证明的消失，并为新追加 occurrence 分配无冲突 ID，旧 core/ref 和活动块覆盖保持原值。`check-host-image-retirement.mjs` 与实际代理 `--images-only` 固定部分/全部退役、重用生成 ID、纯追加、冷恢复、后续压缩和真实变化拒绝。外部 ZIP 回放按 MAINTENANCE 的两个显式入口执行，不把缺失原库的结构重放当作历史引用与真实缓存的一比一重现。

SF-31 的补验同时发现新增宿主别名只写入 `byRaw`、没有独立正文行，会产生 B28 的缺行告警。退役证明直接返回原 canonical ID，取消额外别名写入，保留旧映射和冲突拒绝。定向函数检查完整 `messageRefs` 不被修改，实际代理与原日志回放查询 `bili_ref_body_status` 无新增缺行，并检查没有 `ref-body gap` / `DIGEST DRIFT`；不通过修改 SQL 分类、删引用或隐藏告警获得通过。

补验还发现初版新增的 `byRaw` alias 没有独立正文行，导致 B28 的 `ref-body gap` 告警；实际工具载体回归在原候选上复现 `h_d2ce1f99fef2aaa4 → m00003` 为 `missing`。衔接已经返回保留的 canonical core ID，无需新增这些别名；取消新 alias 写入，保留已有 ref 和冲突核验，不放宽 B28 或删除旧引用。实际代理、冷恢复和原 ZIP 回放检查存储视图无新增缺行及相应日志无告警。

## 2026-12-21：SF-31 的退役衔接边界复核

用户再次要求检查剩余 bug。本轮在上一轮本地 0.9.4 候选上确认两处自有遗漏：PI 的 `requiresAssistantAfterToolResult` 在工具结果与图片载体间插入固定纯文本助手消息，旧联合证明没有消费它；图片全部退役时过渡消息可能一并消失。另一处是以第一个 `]` 截断占位，合法本地路径含 `]` 时证明失败，同时任意非原生后缀也可能被当作退役。

`host-image-retirement.block.js` 仅在完整工具/载体证明中匹配固定的纯文本过渡消息，按当前 PI 投影保留或空置原 core/ref；普通助手、额外侧车与错误位置仍拒绝。用户与工具路径共用完整原生占位解析，识别 JSON 引号内路径、尺寸/格式/扩展名及固定无路径说明，非原生或截断后缀拒绝。均属本地衔接实现的修复，PI 的过渡消息和原生路径格式本身不是 DSH bug，没有升级官方来源。

最终函数回归覆盖部分/全部退役、过渡消息保留/消失/再次出现、连续分批和冷恢复、括号/转义引号路径与真实编辑拒绝；真实代理/SQLite 验证带过渡消息的完整生命周期及非原生覆盖编辑不能借旧摘要。原事故 ZIP 和完整 offline 在同一候选上重跑，来源、具体结果与未覆盖项见 [边界复核](audits/2026-12-21-retirement-edge-review.md)。保留 SF-31 和现有 B28/B29/B32 编号、原有缺行检查及图片还原已删除的要求。

同日后续复核又发现证明过宽的两处遗漏：旧用户图片说明只识别 preview 前缀，删除其后普通文字也会获退役证明；Responses 文本侧车仅检查 type/text 值，未知字段会在 canonical 行构造时丢失。完整核验原说明及 Responses item/part 字段，证据不足交回当前请求与严格对账。原身份按 SHA 出现次数判断还误拒名称含 SHA 的合法附件，现按规范 JSON 名称与末尾附件 ID 分界。异常生成 ID 的巨大 occurrence 可使数字递增不再变化并卡住，增加安全整数拒绝；正常宿主 occurrence 在历史上限内，不声称原日志发生过这种异常。永久函数检查和原说明/Responses 真实代理负向、最终原 ZIP 回放及完整 offline 见 [证明复核](audits/2026-12-21-retirement-proof-review.md)。上述均为 SF-31 本地衔接实现问题，不升级上游或改变宿主事件。

SF-31 后续连续复核发现固定 bili 的 Responses 拆段转换先丢掉附加字段，使本地退役证明误接受。仅收紧转换仍不足：`patchTextParts` 的后续文本合并会删除后段侧车，两阶段由实际代理分别复现。字段不完整时使用原有 whole-item 转换；带侧车的原始段保持完整，附加标签作为独立文本段，无法唯一映射的改写按原有错误路径降级。完整门禁进一步确认单段 part 绑定直接改写带侧车原段，位置可能错位；绑定仅接受完整原生字段，单段侧车也走 whole-item 路径。普通字段完整的拆段/合并保持。实际导入最终转换和序列化函数、单段/拆段/未知 item 的代理负向及全部有序退役子集矩阵见 [连续复核](audits/2026-12-21-retirement-continuity-review.md)，不把固定版本缺陷外推为已核查最新上游状态。

## 复核命令

在候选上游检出里执行（路径相对上游仓库根目录）：

```sh
# SF-01：两处 catch 是否仍无条件记 abort；OpenAI 路径是否仍只在 [DONE] 置终止
grep -n 'client aborted mid-stream' src/plugin.ts
grep -n 'noteAbortedTurn' src/plugin.ts
grep -n 'sawTerminal=true' src/plugin.ts

# SF-02：失败 arm 的估算口径
grep -n 'const armEstimate' src/server.ts
grep -n 'function estimateCoreMessagesUpper' -A 6 src/preflight.ts

# SF-01/02 的最终行为（在打补丁后的产物上）
grep -c 'client closed after terminal' dist/index.js
grep -c 'Math.ceil(estimateCoreMessagesUpper(msgs)/3)' dist/index.js

# SF-07：快速路径续轮证据、宿主 ID 别名与活动块引用保护
grep -c 'reasoningOnlyResidual' dist/index.js
grep -c '__biliAdoptOpenaiReplayRefs' dist/index.js
grep -c 'active-block ref id(s) retained' dist/index.js
```

SF-08 的检查在本补丁仓库根目录、对最终候选运行：

```sh
node scripts/check-fork-wire.mjs
node scripts/check-e2e-mock.mjs --fork-only
# 保存的 0.8.8 两产物应复现延迟解析误判：
node scripts/check-fork-wire.mjs /path/to/old/index.js /path/to/old/dsh-native.js --expect-regressed
```

SF-08 不能仅确认 snapshot 返回成功；须确认完整 native 从子会话首个模型请求前已继承摘要，已覆盖原文不再出站，旧判定更新落盘，真实附件与冲突仍拒绝。

判定标准：SF-01 需要「catch 里先判断终止事件再决定是否 `noteAbortedTurn`」且「OpenAI `finish_reason` 帧被视为终止」两点同时成立；只满足其一仍会漏判（本次修复第一版就是只改了 catch，e2e 立即暴露 `sawTerminal` 仍为 false）。SF-02 需要 `armEstimate` 的字符质量以 token 上界参与比较，不能只是把字符数直接当成 token。

## 与补丁器的关系

两个修复都由 `scripts/patch-bili-build.mjs` 的步骤 24–26 重打；上游移动了锚点会直接报错退出，不会生成半成品。`node scripts/check-e2e-mock.mjs` 的 `clientCloseChecks()` 在最终构建上验证三类行为：终止帧后关闭不记 abort、终止帧前关闭仍记 abort、失败 arm 的估算落在 token 空间。SF-07 的 B32 补丁同样由 `scripts/patch-bili-build.mjs` 重打，`check-fold-seam.mjs --reasoning-replay` 在最终构建上验证快速路径续轮、宿主 ID 别名、活动块引用保护与真实改写负向用例。SF-08 由 `scripts/patch-fork-wire.mjs` 统一修改 proxy/native 的 metadata 函数，并校验已有助手块字节；`check-fork-wire.mjs` 进入 installer 替换前门禁与完整离线门禁，八组 fork 集成场景进入完整 mock E2E。审计与实测证据见 [2026-11-24 自修复审计](audits/2026-11-24-self-fix-abort-arm.md)、[快速路径续轮审计](audits/2026-12-09-model-switch-fastpath-replay.md) 与 [大历史 fork 审计](audits/2026-12-11-fork-wire-comparability.md)。
