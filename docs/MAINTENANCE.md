# 维护与接手指南

独立修改及验收要求的唯一清单是 [SPEC.md](SPEC.md)。本文只记录来源、环境、实现与检查映射及维护操作；实现理由和历史见 [PATCHES.md](PATCHES.md)，用户变化见 [CHANGELOG.md](../CHANGELOG.md)，交付步骤见 [RELEASING.md](RELEASING.md)。代码偏离 SPEC 时须修复偏差，不能只改说明。

全部路径和命令相对于本仓库根目录；不依赖外层工作区、旧检出或聊天记录。`scripts/patch-bili-compaction-gate.mjs` 通过可选注入跟踪 `agentPresets` 的迟到与重载，兼容 inject-only 上下文；对原始共享 registry 保留注册者的 this 与资源归属。未激活 native 时不改 compaction 行，仍提供 `biliBasicCompactionPolicy`，不阻塞 preset。

## 1. 两个来源分别锁定

| 来源 | 当前版本 / 提交 | 本仓库的关系 |
| --- | --- | --- |
| [billion-context](https://github.com/ranxianglei/billion-context) | manifest 0.1.219，官方 npm 构建提交 `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b` | 以官方 npm 包为基线，完整保留 `dist/chunks/` 拆分产物；补丁器按官方新代码形状重打仍适用的 B1–B33 与 WAL 文件头修复，官方已重做的路径保留官方实现。native shared chunks 保留 WS 请求头、fork wire 和图片配置桥接，合并后的客户端移除横幅 |
| [dsh-plugin-model-request-accelerator](https://github.com/No-ni/dsh-plugin-model-request-accelerator) | 2.3.0，`e8c30af1f2b5cffa6749d032f0f296e17d4e26d0` | 来源未升级；2026-11-12 在 lib/index.js、lib/ledger.js 加本地账本生命周期与依赖寻址补丁，其余文件保留基线。补丁由 scripts/patch-accelerator.mjs 重打，客户端仍只改三个字面量 |
| [yaml](https://github.com/eemeli/yaml) | 2.9.1，ISC | 从 2026-11-11 审计的 DSH settings 随附版本复制 Node runtime，仅清除 Document.js 一处行末空格；CLI 与运行期共用解析器，来源范围见 `vendor/yaml/SOURCE.md` |
| [zod](https://github.com/colinhacks/zod) | 4.4.3，MIT | 原加速器清单里的嵌套依赖不会由根包装包自动安装。自带 Node ESM runtime，账本显式用相对路径导入，管理器与 CLI 均不依赖原版或 profile 残留；范围见 vendor/zod/SOURCE.md |

bili 的短提交记在 `vendor/billion-context/dist/build-info.json`。相同 manifest 版本可以对应不同主线提交。当前来源、适配、检查与边界见 [0.1.219 基线审计](audits/2026-12-12-upstream-0.1.219.md)。此前基线见 [191af192 合并审计](audits/2026-11-28-upstream-191af192.md)。

## 2. 实现与检查映射

下表按稳定 ID 定位实现和验证。R1 和 B1–B33 的代理改动由 `scripts/patch-bili-build.mjs` 重打。上游复核方法见 [SELF-FIXES.md](SELF-FIXES.md)。B20、W8–W10 由 `scripts/patch-bili-client.mjs` 在构建时施加。`scripts/patch-bili-agent.mjs` 修正 B7/W5 的 WS 会话身份请求头，并登记 B16 的五项图片预算键；`imageRestoreHostOffload` 仅作已忽略的旧配置键识别。

### bili：B1–B33

| ID | 实现位置 | 检查与覆盖边界 |
| --- | --- | --- |
| R1 | `patch-bili-build.mjs` 中的 rollout 默认 | `check-maintenance.mjs` 验证最终构建缺省关闭、配置可开启、环境变量优先 |
| B1 | 步骤 1；`patches/outbound-encoding.block.js`、明文头投影和重发入口 | `smoke.mjs`、`check-outbound-encoding.mjs` 的真实本地传输、缺失/无效指令默认 off、显式算法、重复编码、请求头所有权、回执与旧 helper 迁移；mock E2E 检查实际代理回执；网关需真机 |
| B2 | 步骤 2；`__biliPluginLaneSnapshot` | 标记与 live/shadow 开关联动需真机 |
| B3 | 步骤 3；`__biliForkTranscriptSource` | `check-e2e-mock.mjs` 的真实代理 fork、保存和重启；DSH 操作仍需真机 |
| B4 | 步骤 4，最终函数体由步骤 10 提供 | `check-views.mjs`；B2/B3 联动需真机 |
| B5 | 步骤 5；`__biliDumpBody` | 标记控制的实际写盘需人工验证 |
| B6 | 步骤 6；`__biliForkPck` | `check-views.mjs`；实际盖钥匙与缓存命中需真实网关 |
| B7 | 步骤 7；`patches/fork-timestamps.block.js`、真实 stamping node、sync/fold clone 与存储字段白名单 | `check-views.mjs` 的多轮裸输入、父高水位、首见、开关、孙 fork、克隆与 JSON/KV 持久化，另固定时钟检查初始高水位内已显示时间及未显示旧值；`check-fold-seam.mjs` 跨秒核对完整 reasoning replay 前缀；native 身份用 mock E2E，DSH 页面标签需人工 |
| B8 | 步骤 8，最终函数体由步骤 10 提供；sticky 成功后重新登记 pin | `check-views.mjs` 连续多轮推进、单轮上限及推进后编辑/摘要变化拒绝；真实存储降级需集成验证 |
| B9 | 步骤 9；`loadTranscriptBase` | `check-views.mjs` 最新/老块/单块与缺行拒绝 |
| B10 | 步骤 10 与 10b；`patches/view-safety.block.js`、两种拼接点、摘要占位去重与共享 identitySig 的 toolCallId | `check-views.mjs` 覆盖实际签名、连续相同工具结果、完整前缀、摘要生命周期状态指纹、尾部覆盖、同 ID 摘要去重、两轮拼接视图前缀与 WS/增量路径。`check-fold-seam.mjs` 通过真实代理和回环网关比较读到同 ID 摘要行前后的 OpenAI Chat 消息字节，并检查旧工具对和摘要位置。`check-fold-matrix.mjs` 覆盖 fold 后两轮、fastpath、fork、流式中断、重启、重复摘要位置、多块与退役、纯追加/编辑（候选须全绿，0.8.2 须核心场景失败）。`check-incident-replay.mjs` 用本机原库与宿主会话一比一重放事故三次请求（本地核验，不进入离线门禁）。`check-e2e-mock.mjs` 校验 retire/restore/rewrite 后的实际出站。真实缓存命中需真机 |
| B11 | 步骤 11；`parsePromptCacheRouting` 与设置页 | `check-views.mjs`、`check-wrapper.mjs`；另按 SPEC 的 PCK-01–PCK-05 核对优先级与重打幂等 |
| B12 | 已删除（0.7.5，2026-11-21）：折叠、重复-ref 解析与 `image-egress.block.js` 全部移除 | 不再有 `check-image-retention.mjs`；旧行为不得恢复，历史见 [PATCHES 第 20 节](PATCHES.md#20-图片只发一次与图像约定060-起b12b16) |
| B13 | 已删除（0.7.5）：首次上送本地压缩与三平台编码器调用移除 | 上游 `imageRescale` 保持原样；不再有本地压缩检查 |
| B14 | 已删除（0.7.5）：两处提示 seam 与 `imagePrompt` 移除 | 系统提示不再注入插件约定 |
| B15 | 已删除（0.7.5）：回执、finalize 与工具/JSON 后续发送改写移除；保留 B1 的明文头所有权 | `check-outbound-encoding.mjs` 仍覆盖重试/辅助发送的明文头与重签 |
| B16 | 代理步骤 16 与 `scripts/patch-bili-agent.mjs`；两个构建登记五项预算键，只为兼容识别已忽略的 `imageRestoreHostOffload` | `check-upstream-ux.mjs` 执行两端实际告警函数，验证这些键不告警、未知键仍告警且去重；代理/native 旧白名单迁移、幂等与坏锚点拒绝均在 installer 和 wrapper 检查；还原不能被旧键重新启用 |
| B17 | 步骤 17；IMG-10/IMG-10a 五项预算卡；`patches/image-card.*.block.js`、`lib/defaults.js`；IMG-12 控件已删除 | `check-image-card.mjs` 页面解析与假 DOM、五项默认值/边界/重置、旧开启/关闭均无还原控件，重置清理旧键；`check-image-budget.mjs` 与显式 0.3 `check-image-budget-host.mjs` 保持 API-key/account、PI dict/可信独立行、非 PI 拒绝、卸载/用户后改恢复、provider 新增/删除、暂缺/disabled、旧备份迁移、owner 交接及跨进程锁/实际 worker 并发回归；真实页面保存/重载需浏览器 |
| B18 | 步骤 18；内核默认、页面常量及中英文提示 | `check-views.mjs` 检查默认值及估算/真实用量的中断提醒处理 |
| B19 | 步骤 19 删除本地熔断；步骤 22 补预检分支 | `check-upstream-ux.mjs`、`check-preflight.mjs`、mock E2E 的反复连接失败与健康重试；真实 DSH 退避与上限需集成验证 |
| B20 | `scripts/patch-bili-client.mjs`；installer 合并客户端 | `check-upstream-ux.mjs`；实际 shell 无横幅需人工 |
| B21 | 步骤 21 的中文构造器、`stream-errors.block.js`；步骤 22 的预检、入口/出站大小限制、辅助请求超窗、WS 本地错误与模型隧道 DNS 拒绝 | `check-upstream-ux.mjs`、`check-preflight.mjs` 执行真实编译 HTTP/四协议/loop/completion/WS sink、reader/decoder/ingest/side guard、完整 WS session/history/upstream 和隧道响应；mock E2E 检查实际 HTTP/WS 拒绝及健康续接；receive socket reset 与 WS prewarm 边界见审计 |
| B22 | 步骤 22；`patches/preflight.block.js`；当前渲染 attempt、四协议 kernel/post-processing guard、共用预检入口及零新增范围的已有块 fit 重建 | `check-preflight.mjs` 的 fresh miss、持续降级、完整性、超时/取消、实际内层 fit、二次校正 probe 的四种结束状态与持久化计数、重建图片预算；mock E2E 一次真实 SQLite 读失败后保存/重渲染、块/原文/ref 保留及 gateway 只发送一次；DSH 冷加载/切模型未由自动检查证明 |
| B23 | 步骤 18 的 nudge transient generation 与 `applyConfiguredCompression` 模型工具包装；只认领调用开始时仍有有效 credit 的提醒，成功/partial 消费该 generation | `check-e2e-mock.mjs` 真实 T1 注入、零 block 与异常重试、partial 成功后拒绝、跨轮锁、跨 generation 并发、新提醒重置及过期提醒隔离；`check-preflight.mjs` 保证自动预检路径不受模型工具 gate 限制 |
| B24 | 步骤 23 在响应侧插入 `[stream-trace]` 三行轨迹（`end()`、`finish`、`close`），正常 debug、未结束关闭 warn | `check-e2e-mock.mjs` 在真实断流与正常结束的响应上读取 `bili.log` 的三行轨迹；只读响应对象、不改写字节、不新增计时器 |
| B25 | 步骤 24 的 catch 终止判定 + 步骤 26 的 OpenAI `finish_reason` 终止证据；真 abort 仍调用 `noteAbortedTurn` | `check-e2e-mock.mjs` 的 `clientCloseChecks()`：终止帧后关闭不记 abort、不触发 growth 吸收且 `[stream-trace]` 仍在；终止帧前关闭仍记 abort；上游 `issue5293`/`issue5415` 覆盖真 abort 路径不变 |
| B26 | 步骤 25：失败 arm 的字符上界换算为 token（`Math.ceil(chars/3)`）后再与 `textEstimate` 比较 | `check-e2e-mock.mjs` 连续 500 的失败 arm 日志：N < 核心字符数/2 且 N ≥ `ceil(chars/3)`；真实 usage 到达后清除临时基线 |
| B27 | 步骤 9b：`loadTranscriptBase` 在常驻尾巴被裁剪（`lastMessagesFolded` 或指针明显短于行数）时改用全量统一记录行；base id 比较保留 | `check-views.mjs` 折叠尾巴与裁剪指针两种情况渲染全量、未覆盖尾巴保留、`#` 后缀按 base 口径；`check-fold-seam.mjs`（真实代理 + 回环网关，注入裁剪尾巴）端到端断言下一轮仍发折叠视图且无回退；mock E2E 的真实压缩续轮断言首条请求已折叠；真实网关缓存命中需真机 |
| B28 | `patches/ref-integrity.block.js` 与代理补丁器。事务内校验增量跳过的带引用行及其正文哈希（旧候选的仅存在性探针按迁移替换）。可查 `bili_ref_body_status` 获取单条引用状态，`bili_ref_integrity_alert` 获取当前检测到的缺失引用 | `check-storage.mjs` 用候选产物和真实 SQLite 验证首尾相同的中段改写、完整重存、历史删除、缺失诊断、原文重现和告警解除；`check-ref-integrity.mjs` 覆盖中段插入/删除/重排、同 ID 正文改写按哈希拒绝、前缀逐项核对、折叠尾巴、写失败回滚、跨会话隔离与告警去重 |
| B29 | 步骤 9c，`patches/client-fold.block.js`。四个 HTTP 入口在折叠对账后、出站估算前，以实际覆盖 ID 重建客户端视图 | `check-client-fold.mjs` 验证边界、重锚和原降级；`check-fold-seam.mjs` 验证实际摘要、工具结果与前缀字节；`check-preflight.mjs`、`check-views.mjs` 验证既有路径；真实网关缓存命中需真机 |
| B30 | `patches/fold-trace.block.js` 和 `patches/fold-archive.block.js`，由 `patch-bili-build.mjs` 接入压缩、视图、工具入口和共享转发。使用原有调试开关，本地 SQLite 归档独立保留正文 | `check-fold-seam.mjs` 验证关闭开关、完全与部分匹配缺失、出站逐项 SHA-256、工具配对与用量，以及原文字节、重试、头遮盖、容量淘汰、过期和失败隔离 |
| B31 | `patch-bili-build.mjs` 的 OpenAI watermark 持久化窗口。从 Stage 0 已绑定的核心列表取与解析窗口同长度的尾段 | `check-e2e-mock.mjs` 验证压缩前逐分段 SQLite 引用匹配、两次独立提醒后的出站缩小和工具配对。旧构建在压缩前的断言即失败 |
| B32 | `patches/openai-reasoning-replay.block.js` 从本会话统一记录核对 OpenAI 全量重发，向 `planReconciliation` 和 `detectUnannouncedHistoryRewrite` 传递证据，沿用 `assembleView`；快速路径续轮同样执行核验，`reasoningOnlyResidual` 作为已解释结果，重放的宿主 ID 以别名进入引用映射，重放行继承稳定时间戳；`applyCompactionArchive` 保留活动块引用的 ID；`patch-conflict-adaptation.mjs` 同步横幅与诊断的已恢复适配分类 | `check-fold-seam.mjs` 的合成事故进入离线门禁，`--incident-archive` 可对照回放本地原始入站；`--reasoning-replay` 覆盖宿主 ID 重分配、续轮 `fastpath HIT`、再次整体重分配 ID、前缀字节、引用别名和工具身份/正文缺失/整段替换负向用例，`--expect regressed-087` 在保存的 0.8.7 构建上复现假边界。检查实际出站与 SQLite 中的块、引用、边界。`check-upstream-ux.mjs` 另覆盖纯适配静默、混合真实信号、旧误报动态对照、完整迁移、幂等和残缺拒绝。详见 [B32 审计](audits/2026-12-01-openai-reasoning-replay.md) 与 [快速路径续轮审计](audits/2026-12-09-model-switch-fastpath-replay.md) |
| B33 | `patches/fork-wire-comparability.block.js`、`scripts/patch-fork-wire.mjs`；proxy 补丁器与 native 补丁器共用真实消息跨度校验，`rememberPluginMessages` 按证明版本更新同哈希旧判定 | `check-fork-wire.mjs` 的实际函数/旧构建对照/幂等；`check-e2e-mock.mjs --fork-only` 的完整 native 收养和回环出站、HIT/MISS、旧判定冷迁移、续聊/重启/孙 fork、完整与跨块边界、附件与冲突拒绝。两者进入离线门禁，函数检查也进入替换前门禁；真实 DSH/模型仍须单独验证 |

IMG-01–IMG-09、IMG-11 已随 B12–B15/B17 的行为删除（0.7.5）；IMG-12 的出站还原在 2026-12-20 按用户要求删除。`scripts/patch-host-image-retirement.mjs` 精确识别 0.9.3 旧 helper 并删除首次/重试调用与跨 chunk 接线，未知/残缺旧块拒绝。旧配置键识别后忽略，不保留运行时缓存或可启用开关。`patches/host-image-retirement.block.js` / `host-image-retirement-view.block.js` 在四协议 HTTP prepare 中以完整有序历史证明当前投影，保留 core/ref 和活动块摘要覆盖；空 handle core 内部保留、四协议出站过滤，未证明时禁止特殊摘要视图。B9/B10/B28 的真实编辑与工具身份拒绝保持。`check-host-image-retirement.mjs` 执行最终产物的证明/视图/四协议序列化，检查多图、重复、部分退役、冷恢复、完整前缀、负向历史变化、迁移与幂等；`check-e2e-mock.mjs --images-only` 的真实代理/SQLite 检查原配置不能还原、旧块/引用保留、续轮/重启/再次压缩。IMG-13 从旧还原块独立为 `patches/upload-limit.block.js`，上传 413 四种实进程与回滚回归继续保留；不引入软限额学习。两项新衔接检查进入完整 offline，定向检查进入 installer 替换前门禁；原 `check-image-restore.mjs` 以删除后的负向与衔接检查替代。旧 `check-image-retention.mjs`、`check-host-image-fallback.mjs` 已删除，历史审计仍可读。设计及验收见 [跟随宿主退役审计](audits/2026-12-20-follow-host-image-retirement.md)。

0.9.3 的 IMG-10a 增补由 `lib/defaults.js` 同步 PI 的全部五项预算，默认总量为 3.5 MiB / 3584 KiB，显式全局数量/批次覆盖 PI；旧版三字段备份继续按固定旧顺序迁移。`lib/image-offload.js` 在正常与摘要错误 waterfall 前置处理已核实的 PI 预算失败，把最少数量按当前批次向上取整，以一次标准 `image/offload` 记录交给宿主 projection；不修改 PI 文件或冻结 failure。`check-image-offload.mjs` 是永久离线模拟，精确旧宿主预算/选择器负向 fixture 位于 `scripts/fixtures/dsh-image-offload-030.mjs`；`check-image-offload-host.mjs` 则执行所选宿主的真实 PI 适配器、预算、Cordis 恢复与原生 projection，只有附件编码、模型传输和会话存储使用隔离替身。两者覆盖纯字节 N=1 → 15、数量/混合超限、两批与不足一批、摘要顺序、冻结错误、取消、连续追加、冷重放和卸载。配置备份、用户后改与 owner 回归仍由两个 image-budget 入口验证。来源区分、最终结果和本机安装见 [0.9.3 图片批次审计](audits/2026-12-16-pi-image-offload-0.9.3.md)。

退役衔接另须覆盖原 ID 的 ref 归属：宿主在部分退役后重用 ID 不能改指另一 occurrence。首次压缩后的短会话即使没有 `foldAnchorOrder`，仍可由完整有序 live 行证明；过滤活动摘要载体，缺行、重复和显式坏顺序继续拒绝。对应定向回归及 `--images-only` 实进程回归包含纯图片消息、部分重复退役和短会话首次压缩。

OpenAI PI 工具图片须同时核对工具正文和紧随其后的标准 `user` 图片载体。`check-host-image-retirement.mjs` 固定部分/全部退役、载体消失、后续 wire 序号、追加新载体重用生成 ID，以及真实工具/正文/图片变化拒绝；`--images-only` 以实际代理和 SQLite 覆盖原块/引用、纯追加、冷恢复与新载体再次压缩。首次退役前仍在摘要前发送的图片可以改变请求前缀，不把这种当前投影变化当作块重建。

退役证明直接返回保留的 canonical core ID，不另写只有引用映射却无正文行的 alias。定向函数检查完整 `messageRefs` 不被制造别名，实际代理和原日志回放须查询 `bili_ref_body_status` 并断言没有新增 `missing`，日志同时拒绝 `ref-body gap` / `DIGEST DRIFT`。不能通过放宽 B28 的视图分类或删旧引用来隐藏问题。

PI 的固定纯文本助手过渡消息由工具/载体联合证明处理，部分退役保留，全部退役按当前 PI 投影保留或空置；普通助手及额外侧车仍拒绝省略。占位匹配使用完整原生后缀和 JSON 引号内的路径，路径含 `]`、引号或反斜线也须保持完整；任意改写或截断后缀不能获得退役证明。`check-host-image-retirement.mjs` 固定保留/消失/再出现、连续分批、冷恢复及非原生文本负向；`--images-only` 的真实代理/SQLite 加入带过渡消息和括号路径的完整周期，以及真实覆盖编辑不得借旧摘要。发现过程与本轮候选结果见 [边界复核](audits/2026-12-21-retirement-edge-review.md)。

进一步的证明复核要求退役前的完整原生说明和规范 JSON 名称/末尾附件 ID，不能删除说明里的普通文字，也不以名称中 SHA 出现次数误拒合法图片。`check-host-image-retirement.mjs` 加入旧说明改写、名称内 SHA/preview 文本、Responses 未知 item/part 字段与生成 ID 安全整数拒绝；`--images-only` 增补原说明文字删除和 Responses 文本侧车的真实代理负向，原摘要不能隐藏改写。最终候选、旧行为失败证据与原 ZIP 复测结果见 [证明复核](audits/2026-12-21-retirement-proof-review.md)。

外部事故 ZIP 的结构回放使用 [prepare-session-log-replay.py](../scripts/prepare-session-log-replay.py) 与 [check-session-log-replay.mjs](../scripts/check-session-log-replay.mjs)，不纳入依赖私有文件的 offline 门禁。前者接受 `--zip`、`--app-asar` 和全新临时目录 `--out`，核对附件 SHA 并有限提取实际宿主模块；后者接受该目录的 `--input input.json`、`--host-modules host/node_modules` 和 `--out report.json`，按原生 projection 与 PI 转换执行独立退役对照及同会话连续回放。可用 `--source-seq N` / `--limit N` 定位，默认覆盖全部退役点。只执行日志数据，不运行记录的工具代码，不启动应用或请求外部模型。每次均回收代理/回环网关及隔离数据库，准备目录由维护者收尾删除。原 bili DB、真实出站体和历史 PI 图片重编码缺失时，不能宣称原 8 个压缩块、历史 DEAD ref 或真实缓存命中已一比一重放。

继续复核补齐 Responses 拆段转换与 `patchTextParts` 的字段丢失：`patch-host-image-retirement.mjs` 仅对字段完整的原生内容保留拆段，未知字段走原有 whole-item 路径；Responses 单段 part 绑定也只接受完整原生字段，不能绕过 whole-item 路径；带侧车的原段在前后附加文本时完整保留，无法唯一映射时拒绝改写并使用原有降级。`check-host-image-retirement.mjs` 增至 37 组，实际导入最终转换/序列化函数，另加四张图片的全部有序退役子集、两个工具 run 的分批与桥接矩阵；`--images-only` 同时覆盖单段、拆段文本侧车和拆段 item 字段的真实代理负向。最终候选与本轮验证见 [连续复核](audits/2026-12-21-retirement-continuity-review.md)。

### 包装包：W1–W10

| ID | 实现位置 | 检查与覆盖边界 |
| --- | --- | --- |
| W1 | `lib/index.js`、生成的 `lib/upstream.js` | `check-runtime.mjs`；单卡与两组真实设置需 DSH |
| W2 | `lib/client.template.js`、installer 的 extractFactory/rewriteOnce | 构建时工厂解析与唯一锚点检查；真实客户端需 DSH |
| W3 | vendor 上游层、installer 与 `patch-wrapper-layer.mjs`；`patch-bili-compaction-gate.mjs` 的可选 registry 注入 | `check-wrapper-compat.mjs` 保留默认/未来重试码；`check-compaction-gate.mjs` 和显式 0.3 `check-compaction-host.mjs` 检查直接/嵌套 preset、迟到/重载、this 与销毁；升级仍比较 inject/config/preset/retryPolicy |
| W4 | `lib/startup.js`、`lib/merge.js`、组合层与 accelerator 补丁 | `check-wrapper.mjs`、`check-runtime.mjs`、`check-ledger-runtime.mjs`；完整热重载需真机 |
| W5 | `lib/fork-lineage.js` 的 create/createFromData 与可选 sessionData.create 持久化前接线、共享 owner 和安装事务清理 | `check-wrapper.mjs`、`check-runtime.mjs`；`check-fork-host.mjs --unit-only` 验证多 owner FIFO/LIFO、属性描述符、第三方包装和中途失败清理；显式 0.3 host 验证真实 controller/data/store/registry、落盘冷恢复、并发/嵌套和旧实现负向；真实用户压缩继承另验 |
| W6 | `lib/index.js`、`lib/version.js` 与 installer 的 patchBuild | `check-wrapper.mjs` 版本判断与幂等；实际更新接口需集成验证 |
| W7 | 与 B17 同一实现，不另建配置接口 | `check-image-card.mjs`；真实浏览器保存与重载需人工 |
| W8 | `scripts/patch-bili-client.mjs` 保留官方会话详情路由，并以 DSH `dshDesktop.browser` lease 创建受宿主批准的隔离 webview；显式铺满会话视口宽高，生成客户端由 installer 合并，vendor 上游输入保持干净。SF-21 在同一补丁器规范化 fallback 字段、严格核对宿主 conversationId 和 framed 的有效 status/sessionId，不手改生成物 | `check-upstream-ux.mjs` 检查真实合并客户端的会话路由与 ID、每会话隔离 partition、lease 申请/释放、标记和 inert bootstrap、宿主测量高度、挂载点及 webview 的 flex 布局（内部页面高度伸展）、外链、导航失败/无 bridge 时摘要回退、等待/空数据/旧代理状态、轮询清理、申请超时/卸载后迟到 lease 和事件、ready 后主框架导航失败的单次释放、精确旧 helper 迁移、无普通 iframe 与幂等/残缺拒绝；SF-21 由永久 fixture 执行真实 route → parser → contextPanel 动态正反回归及迁移/幂等/partial/duplicate fail-closed，见下方映射；本次实测见 SF-21 审计，真实 DSH 视觉布局与目标服务在 webview 分区的加载需人工 |
| W9 | `scripts/patch-bili-client.mjs` 保留手动说明，按上游公开验证与本定制版本地测试的精确版本并集判定提示；当前仅 `0.2.3-alpha.2`、`0.2.3-alpha.4`、`0.3.0-rc.1`，来源和覆盖边界见第 5 节。`scripts/patch-dsh-runtime.mjs` 由 native launcher 从宿主入口读取真实内核 manifest，经启动环境和 watcher 注册/心跳传给代理，有限 CLI 查找降级，无永久负缓存；`patch-bili-agent.mjs` 接线并迁移旧 helper | `check-dsh-runtime.mjs` 验证实际 getter/sender、ASAR/目录分离、启动及 attach 重试、心跳、未知恢复、坏版本与存活/死亡/冲突宿主、迁移和幂等；同步 runtime 接入候选门禁。`check-upstream-ux.mjs` 须覆盖三个精确版本不提示、alpha.3/rc.2/正式版等未列版本与未知版本可关闭非阻断提示、版本及支持清单变更后的确认失效、刷新、统一中英文文案、不额外强调来源和不称官方认证、原说明/链接及幂等/残缺拒绝；本轮文档更新不证明这些检查已通过，真机读数与视觉另验 |
| W10 | `scripts/patch-bili-client.mjs` 将共享 `settings.section` / `plugins.bundle.config` 的官方 loopback UI 从普通 iframe 改为复用 `ContextWebview`；两个 slot 使用不同 lease workspace key，bundle config 按包装包名注册，保留官方页面路由、导航、标题差异及外部回退入口；vendor 上游文件不改 | `check-upstream-ux.mjs` 对生成客户端实际渲染两种 panel、检查 route/config 切换/导航/外部入口/失败提示/独立 key，并全局拒绝普通 iframe；缺失 key 的部分补丁必须失败；lease 生命周期由同检查覆盖。实际 DSH 两页重新打开与视觉显示需人工 |

### W8 / SF-21：固定官方 fallback 串页的永久映射（2026-12-15）

来源固定为 bili npm `0.1.219` / build `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`：官方 `handlePluginStatus` 返回 `fallback: true`，官方 parser 只读 `viaFallback`，官方 `sessionOurs` 归属判定也已存在。主线程另确认 route 的 `conversationIdForSession(latest.id) ?? conversationId` 在缺反向索引时会回填请求 host，即使 latest 属于另一会话；声称同 host 的 fallback 也不是归属证明，已知 host 必须全部拒绝 latest fallback，不改后端 wire。本 fork WebView 使同用户其他会话详情可见；这是后续授权修复的官方既有问题，不并入 SF-15–SF-20 的自有来源。本轮未查询 latest、未升级 vendor。

| 映射 | 主线程实现与检查要求 |
| --- | --- |
| `scripts/patch-bili-client.mjs` → installer 合并的 `lib/client.js` | parser 使用 `o.fallback === true \|\| o.viaFallback === true`；已知 host 仅接受有效 `status.ok === true`、`status.viaFallback !== true` 且 conversationId 严格等于 host，任何 latest fallback（含声称同 host）都拒绝，未知 host 保留全局 latest；framed 另要求有效 status 且 `status.sessionId === sessionId`，失败不保留陈旧 guest。不改后端 wire；只修改补丁入口，不手改 vendor client 或生成物 |
| `scripts/check-upstream-ux.mjs` / `scripts/fixtures/context-session-ownership.mjs` | 固定官方真实 `handlePluginStatus` route 输出 → 最终客户端真实 parser → 实际 `contextPanel` 动态检查；foreign/已知 host fallback guest 0、非 fallback 同 conversation guest 1；真实后端无 conversation mapping 回填 host 和声称同 host fallback 的负向、missing/malformed/false/legacy/conflicting flags、缺失/畸形 conversationId、无 host latest、status/sessionId 不一致、会话切换/刷新晚到/失败，保留无数据/首包等待/旧代理/外链/lease 导航与释放用例 |
| 补丁与最终产物门禁 | exact old migration、重复应用字节一致、partial/duplicate 输入 fail-closed；同一动态链路的固定旧行为负向必须复现串页。不能用单一正则、already patched、手写简化替身或预设 parser 输出冒充覆盖 |
| 官方等价替代 | 固定官方版本及完整 commit/build 来源，去掉本地块后在最终产物通过同等动态正反及幂等门禁；保留 SF-21、W8、来源与 test 映射，不凭版本号或 anchor 漂移认等价 |

实现、实际验证与后续本地安装证据见 [会话 fallback 修复审计](audits/2026-12-15-session-fallback-fix.md)。版本仍为 0.9.2：修复轮完成候选、离线与真实宿主模块检查，不安装或重启；随后用户另行授权本地安装供自行测试，不自动重启、提交、推送或发布。真实 UI/长期/断电尚未完整验收。上一轮 [自有生命周期审计](audits/2026-12-15-own-lifecycle-fixes.md) 的未修结论保留为历史事实。

### 安装与运维：I1–I5

| ID | 实现位置 | 检查与覆盖边界 |
| --- | --- | --- |
| I1 | installer 的来源选择、自带 vendor/解析器与 build/out/profile；补丁器的 SQLite WAL 头修复与 512 层消息 JSON 深度保护；`patch-storage-timestamps.mjs` 在抽样校验读取 ts 列并只对齐输入缺省的首见时间 | `check-wrapper.mjs`；`check-storage.mjs` 的深层消息诊断、真实 WAL/rollback、100 字节有限读取、异常关闭与配置优先级、每 20 次写入的 PASSIVE checkpoint 节拍与读者阻塞时保存不失败；独立时间戳列往返、0/缺失/旧正文、冷重开与实际盖戳节点、50 轮有时间戳/25 轮无时间戳追加和历史冻结解除、真实 digest/正文变化、整体迁移与残缺拒绝；mock E2E 的默认 SQLite 冷恢复；升级核对七文件同基线 |
| I2 | installer 的临时候选、检查后替换和清理 | `check-wrapper.mjs` 坏候选不覆盖；不宣称整个多文件安装有事务原子性 |
| I3 | `lib/profile.js`、`lib/merge.js` 与 installer；精确历史跟随表达式、HMR required entry 与未完成结果保护 | wrapper 检查 CLI 迁移、用户附加条件/自定义表达式保留与幂等；runtime 检查锁/并发/回滚，以及 module-comparison、package-moved、pending 和重试成功；完整管理器安装需真机 |
| I4 | `lib/defaults.js`、`lib/profile.js` 与 installer；后台写入退出继承的 HMR 上下文，HMR 卸载交还事务后恢复 PI 预算，同进程新旧模块共享备份事务队列 | wrapper 检查纯规则/CLI，runtime 检查实际 SettingsForms；显式 0.3 `check-settings-hmr-host.mjs` 执行真实 HMR 队列、ConfigEditor 独占写入和 SettingsForms，覆盖首次启用、事件新增渠道、五项 PI 预算、显式 false/gzip、版本冲突、活配置 br、普通/HMR 卸载、在途写入、实例交接、跨模块慢写入及 claim 保护、队列清理与真正嵌套拒绝；真实 br 回执需网关 |
| I5 | `scripts/restart.mjs` 与每个检查的资源清理 | `check-restart.mjs` 动态端口与实例替换；备用启动、看护和实际停机需真机 |

0.1.219 的读取与运行时导入由 `scripts/read-bili-build.mjs` 区分：文本读取包含完整 chunks，实际导入复制完整模块树；不能将拼接文本当作单文件 ESM 运行时。代理补丁器在所有 helper 插入后统一接线编码回执、上传重试、fork 时钟、trace/归档与 reasoning 元数据，全部文件语法检查通过后再写回。跨 chunk 的 fork timestamp 与 fold-trace 接线统一规范化 host 路径分隔符；`check-wrapper.mjs` 直接执行实际接线函数，验证 POSIX/Windows 产物一致、复用已有 import、字节幂等及旧 Windows 重复 import 负向对照。首次干净构建、重复补丁字节一致与检查调整的等价依据见 [0.1.219 基线审计](audits/2026-12-12-upstream-0.1.219.md)。

自动检查从最终构建提取函数或加载实际代码，存储、模型、路由等仍有替身。补丁标记和检查通过不能证明真实 DSH 的所有边界已覆盖。加速器保留按渠道使用 HTTP/2；没有全局禁用 HTTP/2 的定制要求。机器上的标记、代理、窗口、日志、配置和历史命中率不作为项目默认值。

## 3. 上游升级操作

1. 按根 [AGENTS.md](../AGENTS.md) 和 SPEC 第 7 节完整读规范，记录工作树、当前来源、候选完整提交与全部稳定条款。选定两个来源各自的版本，不直接覆盖唯一 vendor。
2. 在独立目录检出选定 bili 提交，按其流程执行 `npm ci`、`npm run build`，记录提交、Node/npm 和构建命令。先看上游差异，再对候选运行 `node scripts/patch-bili-build.mjs <新目录>/dist/index.js` 和 `node scripts/patch-bili-agent.mjs <新目录>/dist/agent/dsh-native.js`。保留干净来源以便块修改后重新应用，客户端由 installer 合并时修改。
3. 逐项核对 B1–B33 和 IMG-01–IMG-13，包括已废弃的图片行为以及仍受支持的图片预算、跟随宿主退役的压缩块衔接与 413 处理；旧 IMG-12 还原不得恢复。IMG-10a 的 SF-25 / SF-26 按 SPEC 第 7 节单独核对包装代码、随包复制、3.5 MiB 默认/重置与批次回归，不能只审 vendor 差异。排查每项跳过、缺锚点或行为变化。上游等价替代须记录对应提交及输入、配置、降级边界，保留稳定编号。
4. 若升级加速器，显式选定提交并传 `--accelerator <目录>`；省略优先本仓库 vendor，不等于自动升级。不得把来源功能记成本项目新增。
5. 选定来源完整复制后构建候选：

   ```sh
   node scripts/install.mjs --build --bili /path/to/new-bili --accelerator /path/to/accelerator
   node scripts/check-all.mjs --offline
   node scripts/check-all.mjs --host --host-modules /path/to/dsh/node_modules
   node scripts/check-all.mjs --host --host-modules /path/to/dsh-030/node_modules --host-version 0.3.0-rc.1
   node scripts/check-e2e-mock.mjs --bili /path/to/new-bili
   git diff --check
   ```

   显式 bili 输入须满足 installer 的兼容补丁/文件检查；不改输入目录。核对清单、build-info、agent、client、层和 dist 属于同一基线。重打后比较最终字节并再次应用验证幂等，检查独立 `--out` 结果与根产物一致。修改模板/组合层规则也须重建。

   历史故障回归按 SPEC 第 7 节保留。[连续空工具结果故障](audits/2026-11-15-snapshot-tool-seam.md) 对应 B8/B10/B22，检查入口为 `scripts/check-views.mjs` 和 `scripts/check-preflight.mjs`，均已纳入 `check-all.mjs --offline`。[PR 检查](../.github/workflows/check.yml) 和 [发布工作流](../.github/workflows/release.yml) 在构建后运行同一入口；后续合并须核对这些用例仍覆盖最终产物。

   [PI 图片批次故障](audits/2026-12-16-pi-image-offload-0.9.3.md) 对应 IMG-10a / SF-25 / SF-26。每次更新任一来源都要确认 `check-image-budget.mjs`、`check-image-offload.mjs`、真实宿主的 image-budget/image-offload 检查仍覆盖最终候选，installer 仍复制 `lib/image-offload.js` 并计入构建标识，包装入口仍安装恢复监听器，卡片默认及重置仍为 3584 KiB。当前精确 host 基线分别为 alpha.4 和 rc.1，上述两个目录须分别准备真实模块；不得拿同一目录冒充两版，缺依赖须记为未运行。候选的纯字节 N=1 → 15、数量/混合与两批、不足一批、摘要、连续追加/冷重放、备份迁移/卸载恢复必须通过。更新 DSH 自身时还须执行 [新版功能复核](#后续-dsh-版本的图片功能复核)，再登记支持。上游等价替代先固定提交并完成同等功能验证，不能以字段存在、锚点命中或版本变化删除本地修复和回归。

   I1 的 SQLite WAL 头修复及 Node 版本兼容的存储深度保护须保留实际产物回归：`check-storage.mjs` 对最终 dist 执行 6000 层消息诊断，再在有写事务的真实 WAL 数据库、rollback 数据库、大文件、短文件、读失败和不存在文件上执行 WAL helper，限制单次只读 100 字节并核对句柄关闭；配置表及 mock E2E 分别验证默认、显式选择与冷恢复。该检查同时接入 installer 的替换前验收。
6. 按全部 B/W/I/IMG/PCK 条款记录保留、等价替代、需求变更或偏差。先修复已知偏差，再提交；同步本文来源、实现历史、用户更新记录及审计。发布执行 [RELEASING.md](RELEASING.md)。
7. 安装与真机验证须在任务授权范围内，见 [USAGE.md](USAGE.md)。普通续聊、fork 首轮/后续轮、重启首轮、历史编辑、开关、禁用/重启、重复上游条目、压缩回执和缓存命中不能用自动检查冒充。清理本轮临时资源。

## 4. 修改文件时的来源规则

| 内容 | 修改入口 | 后续动作 |
| --- | --- | --- |
| bili 代理 | `scripts/patch-bili-build.mjs`、`patches/*.block.js` | 重打/迁移后生成最终 dist，不能手改 dist |
| bili native agent | `scripts/patch-bili-agent.mjs`、`patches/native-ws-headers.block.js` | 完整 factory 唯一锚点及语法/幂等校验后由 installer 生成；保留 WS init/protocol 形状 |
| 包装宿主/血缘/配置 | `lib/index.js`、`fork-lineage.js`、`startup.js`、`merge.js`、`profile.js`、`defaults.js`、`image-offload.js`、`version.js` | 构建、offline、相关 host；装机后宿主重载 |
| 合并客户端 | `lib/client.template.js`、installer 的重写规则 | 构建生成 `lib/client.js`，不手改生成物 |
| 组合层 | 选定 vendor 层与 installer 生成规则 | 重建并核对合并语义 |
| 加速器账本兼容 | `scripts/patch-accelerator.mjs`、`patches/accelerator-ledger.*.js` | 保留精确旧片段，不兼容即拒绝；host ledger 检查 |
| 加速器其他能力 | 第二来源仓库选定提交 | 更新来源及全部条款核对 |
| 维护/发布工具 | `scripts/check-*.mjs`、`release.mjs`、`package-release.mjs`、`.github/workflows/` | 验证成功与失败路径，更新维护/发布说明 |

`already patched` 只表示已有标记，不证明块文件与 dist 一致。补丁器不是通用反向补丁工具；不能改源块后看到该输出就直接发布。

## 5. 环境与新电脑接手

需要 Git 和 Node.js（精确支持范围见根 `package.json#engines`）；维护脚本使用 Node 标准库及仓库自带解析器，无需安装根 npm 依赖。GitHub 推送需要相应凭据，查看/发布使用已登录用户自己的 `gh`，CI 使用仓库令牌，不把凭据写进 Git。首次提交前在该电脑配置 Git 的 user.name/user.email，可用 GitHub 提供的 noreply 地址；不把特定电脑的账户配置作为项目依赖。

### 上游支持声明与本项目验证范围

上游 `ranxianglei/billion-context` 的 manifest 只声明 Node `>=20`，并未声明最低、最高或固定的 DSH Desktop/host 版本，也没有 `peerDependencies` 形式的 DSH 版本约束。上游文档把 DSH 列为 native plugin 客户端，说明安装方式和 transport，但不能据此推导连续的 DSH 版本范围。按 SPEC 第 9 节 2026-12-15 的用户需求变更，0.9.2 的已验证支持范围改为「上游公开验证通过的精确版本 ∪ 本定制版本地测试通过的精确版本」，当前仅有下列三个版本；旧的“仅采用上游名单”策略已被取代，历史审计仍保留原结论。

| 精确 DSH 版本 | 验证来源 / 测试映射 | 覆盖边界 |
| --- | --- | --- |
| `0.2.3-alpha.2`、`0.2.3-alpha.4` | dsh.so 市场矩阵截至 2026-12-12 对上游 `billion-context@0.1.219` 的公开 L5 通过记录，见 [W9 历史审计](audits/2026-12-13-upstream-driven-compat-warning.md)；其中 alpha.4 另为默认 host 门禁基线 | 公开记录只证明上游原包的相应实测，不等于本定制包全部行为已验证，更不称官方认证 |
| `0.3.0-rc.1` | 本定制版已有本地测试通过记录，见 [0.3 适配审计](audits/2026-12-14-dsh-030-compat-fixes.md)、[自有生命周期审计](audits/2026-12-15-own-lifecycle-fixes.md) 和 [会话 fallback 修复审计](audits/2026-12-15-session-fallback-fix.md)；显式 host 门禁执行 runtime/ledger、image-offload-host、wrapper-compat、fork-host、compaction-host、image-budget-host、settings-hmr-host | 真实宿主模块与隔离 I/O 回归不等于完整 DSH 应用、真实模型/网关或全部 UI 验收；既有安装记录也不证明本次新策略已安装，真实 UI、长期和断电恢复仍未完整验收 |

命中该精确并集不显示版本提示；未知或未列入本插件已验证支持范围的版本显示“尚未验证/无法确认，不代表不兼容”的可关闭、非阻断提示，不拦截安装、启动或使用。UI 统一表达本插件已验证支持范围，不额外强调两类来源区别；来源与覆盖边界留在本维护记录。不外推 `0.2.3-alpha.3`、`0.3.0-rc.2`、`0.3.0` 正式版或连续区间。本次文档更新只登记策略和验收映射，不声称新增检查通过或安装完成。

W9 由 native 所在宿主从实际入口解析并只读检查 `@deepseek-ai/dsh/package.json`，经子进程环境与既有 watcher 注册/心跳传给代理状态服务旁的只读 compatibility endpoint；CLI 保留有限本地查找降级。首次读取失败可恢复，存活宿主版本冲突时为未知，死亡宿主报告清除；不用 User-Agent、Electron 版本或产品版本猜测。用户确认按精确 DSH 版本与支持清单标识记住，清单变化须使旧确认失效并重新判定。SF-24 要求正常 heartbeat worker 同实例的首次未知可恢复：宿主重新读取真实 manifest 并更新 worker 报告，不依赖普通 Node worker 读取 ASAR；由 `check-dsh-runtime.mjs` 保留动态恢复、坏值保护和原生命周期回归。

本插件根 `package.json#engines` 要求 Node `^22.19.0 || >=24.0.0`。支持并集变化不扩大维护命令的默认接受范围：`check-all.mjs --host` 默认精确基线仍为 `0.2.3-alpha.4`；仅显式 `--host-version 0.3.0-rc.1` 接受该精确样本，并追加 fork、preset、PI 独立预算、配置槽/重试码的真实宿主模块回归。未指定参数不会自动接受 rc.1 或其他版本；alpha.2 属于产品支持并集也不意味着默认 host 门禁接受它。0.3 的既有实际结果与未覆盖边界见 [适配审计](audits/2026-12-14-dsh-030-compat-fixes.md) 及上表后续记录。默认 host 门禁固定验证 `@deepseek-ai/dsh@0.2.3-alpha.4` 与 Cordis `~4.2.0-alpha.3`（既有审计实际解析为 `4.2.0`），这是维护基线，不是支持并集的最高版本或连续范围声明，也不称官方认证。门禁必须固定精确版本，不能跟随会漂移的 npm `latest`；新增本地支持点前须明确精确版本、完成相应测试并记录覆盖边界，再同步 SPEC、提示清单和检查映射。GitHub Actions 的 host matrix 固定 `0.2.3-alpha.4` 与 `0.3.0-rc.1`，逐项显式传入 `--host-version`，均执行图片批次回归，后者共 8 个宿主入口；默认命令仍保持 alpha.4。真实 DSH UI/整机行为仍需另行验收。

`check-all.mjs --host` 的版本检查只保护维护者误用旧缓存或错误宿主模块，服务于审计和 CI，不参与插件商店安装或 `scripts/install.mjs` 的普通安装路径。

0.9.2 发布前补充 SF-22 / SF-23 永久回归：`check-image-budget.mjs` 验证已有备份、用户后改与失败提交后的最新恢复基线；`check-fork-host.mjs` 验证在途 fork 开始后新增 owner、销毁原 owner 的交接，以及末 owner 停止注入。实现与当时实际结果见 [发布复核记录](audits/2026-12-13-upstream-driven-compat-warning.md)。当时 `check-wrapper.mjs` 的 Windows installer 子检查有界上限为 120 秒，其他平台为 45 秒。

SF-27 让同进程备份事务按队列完成。2026-12-17 的完整候选构建耗时 43.4 秒，安装器还需复制和迁移，非 Windows 的 45 秒总时限两次在候选编码自检期间超时。当次将该安装器总时限设为 90 秒，Windows 保持 120 秒；全部候选检查、分项时限和外层 20 分钟门禁保留。实际重跑结果见 [HMR 审计](audits/2026-12-17-settings-hmr-defaults.md)。

2026-12-20 的退役衔接补验调整复合检查的父时限：UX 包含三次各限 30 秒的迁移，encoding 也包含多次完整迁移，两项 installer 父检查各限 120 秒；wrapper 的完整安装子检查统一限 300 秒，内层分项与外层 20 分钟限制保留。失败输出增加 status/signal/error 和末段 stdout，不能将超时算通过。最终干净候选构建耗时 29.15 秒；字节一致、重复应用和未知形态拒绝仍执行，见 [退役衔接审计](audits/2026-12-20-follow-host-image-retirement.md)。

本机系统睡眠也会使墙钟时限跨过截止点，不能以增加时限代替排查。macOS 长回归若遇到此情形，先只读检查电源日志；确认后可用 `caffeinate -i -s node scripts/check-all.mjs --offline` 仅包裹当前检查，进程结束释放，不改变系统设置。此运行方式不进入插件、installer 或 CI 默认行为；失败结果保留，完整重跑通过后才验收。

首次接手：

```sh
git clone https://github.com/No-ni/billion-context-patched.git
cd billion-context-patched
# 阅读 AGENTS.md、docs/SPEC.md、本文及相关历史后再修改
git status --short --branch
git remote -v
git log -5 --oneline
git fetch origin --tags
node --version
node scripts/install.mjs --build
node scripts/check-all.mjs --offline
```

可将本目录放在任意工作区；无需 dsh-next 或桌面仓库。普通更新用 `git pull --ff-only`，遇本地分叉先查差异。`main` 随提交即可被插件管理器安装，未准备交付的改动放功能分支；同版构建标识也能触发更新，不能把 main 当草稿区。

### 检查分层

| 入口 | 范围 | 环境要求 |
| --- | --- | --- |
| `node scripts/check-all.mjs --offline` / `npm run check` | 24 个入口（含 DSH 内核版本、launcher 传递、包装包配置寻址/重试码、fork 独立单元和图片批次回归），覆盖文档/条款、版本、views、大历史 fork 证明及继承、折叠续轮、折叠边界矩阵、客户端折叠兜底、压缩闸门、图片及宿主退役兜底、图像卡与宿主预算、UX、preflight、storage、引用完整性、smoke、outbound-encoding、restart、wrapper 和完整 mock E2E | 无用户 profile/真实模型/外网访问；会开本机端口、临时 SQLite/配置和模拟 HTTP/SSE/WS 网关，并使用系统编码器 |
| `node scripts/check-all.mjs --host --host-modules /path/to/dsh/node_modules` | runtime、ledger-runtime、image-offload-host，共 3 个入口 | 固定使用 `@deepseek-ai/dsh@0.2.3-alpha.4`（Cordis 声明 `~4.2.0-alpha.3`，历史审计解析 `4.2.0`，实际复核版本另记）；入口会先核对 `@deepseek-ai/dsh/package.json`，版本不符会立即报错；真实 DSH 的 Cordis/Loader/Settings/Storage/atomic-write、PI 与图片 projection 等模块；Node `registerHooks` 所需版本见 engines；缺模块是未运行或失败，不是通过 |
| `node scripts/check-all.mjs --host --host-modules /path/to/dsh/node_modules --host-version 0.3.0-rc.1` | 原 runtime/ledger、image-offload-host 与 wrapper-compat、fork-host、compaction-host、image-budget-host、settings-hmr-host，共 8 个入口 | 仅接受精确 `0.3.0-rc.1`；真实模块、隔离文件/JSONL 与 mock I/O，不运行应用或真实模型，不替代 native 文件锁争用和整机 UI |
| 真实 DSH | UI、整机重载、冷加载/切模型、模型/网关与缓存 | 单独授权和记录；不作为离线自动检查的隐含结论 |

macOS 图片编码用 `/usr/bin/sips`；Windows 用 PowerShell `System.Drawing`；其他平台按 PATH 探测 ImageMagick。没有后端可跳过压缩，但有后端而编码失败必须报失败。CI 在 Ubuntu 的 Node 22/24、Windows/macOS 的 Node 24 检查最终构建，源码统一 LF。

host 参数是实际宿主模块目录，也可用 `DSH_HOST_MODULES`。模块打包在 Electron ASAR 时只能按有限依赖范围只读提取到任务临时目录，不能修改应用、启动它或读用户数据库。各 host 脚本开头说明实际模块和替身边界，不限定操作系统。

### 后续 DSH 版本的图片功能复核

每次准备适配新版 DSH，先锁定该应用实际内核或已发布 npm 包的精确版本，在隔离目录准备其真实模块。先执行 `node scripts/check-image-offload-host.mjs --host-modules /path/to/new-dsh/node_modules`，核验 PI 的数量字段、编码/体积预算、错误码、恢复入口与原生 projection；同时执行 `check-image-budget-host.mjs` 核验五项字段及卸载恢复。两项均不得因旧接口变化直接跳过，也不得把自写等价函数当成真实新宿主。

若接口改变，先适配生产代码和测试，使同等正反场景通过，再把精确版本加入 `check-all.mjs` 的显式 host 允许范围和 CI matrix，执行该版本完整 host 门禁及完整 offline 门禁。最后记录覆盖边界，更新 SPEC/W9 的已验证清单；不能只更新版本提示或依赖范围。若新版已原生保证纯字节超限的批次，先证明配置同步和一次标准退役等价，再撤销本地恢复处理，保留故障回归。真实 DSH 安装后的设置、生效与实际会话观察单独据实记录。

### 构建与安装参数

```sh
node scripts/install.mjs --build
node scripts/install.mjs --build --out /path/to/temporary-candidate
node scripts/install.mjs --profile /path/to/dsh/profile
```

前两条只构建候选；第三条实际安装并修改指定 profile，须在任务范围内。省略 `--profile` 时取 `DSH_PROFILE_DIR`，再回落到用户主目录下 `.dsh/profiles/desktop`。`--bili`、`--accelerator` 可显式选来源；`BILI_PKG` 也可覆盖 bili 路径，维护时核对这些变量，防止误用旧来源。独立构建不要把输出放到来源目录内。

代理重启见使用说明；自定义环境可通过 `BILI_PORT`、`BILI_PKG` 和 XDG 路径选择实际实例，不凭默认端口终止其他服务。用户配置、日志、会话库、机器路径和标记不提交到本仓库。

## 6. 故障与交付证据

- [预检超窗审计](audits/2026-11-12-preflight-compression.md)：原分析修正、源码链路和相邻问题。
- [预检修复核对](audits/2026-11-12-preflight-fix.md)：B22 与 B19/B21 的修复和此前本地验证。
- [维护与发布核对](audits/2026-11-12-maintenance-release.md)：文档分工、统一检查、CI 和本轮交付记录。
- [0.6.8 上游吸收审计](audits/2026-11-13-upstream-0.6.8.md)：固定来源、批准取舍、全部稳定条款、模拟 E2E、独立扫描与交付核验。
- [连续空工具结果修复核对](audits/2026-11-15-snapshot-tool-seam.md)：签名误配、sticky 连续推进、零新增范围的预检重建与本地验证边界。
- [0.6.9 主线整合审计](audits/2026-11-15-upstream-integration.md)：固定主线、等价采用与本地保留、存储默认与 WAL 修复、全条款和验证边界。
- [0.6.9 发布复核](audits/2026-11-15-release-0.6.9.md)：独立扫描、二次校正修复、最终产物、本地模拟端到端与发布验收。
- [宿主图片配置误报警修复](audits/2026-11-15-native-image-config.md)：B16 双构建白名单、真实告警行为、旧产物迁移与不发版边界。
- [用量提醒与宿主图片兜底复核](audits/2026-11-18-image-offload-and-nudge.md)：估算用量提醒 bug 根因、宿主真实占位格式、引用恢复边界与候选模拟验证。
- [0.7.0 上游整合审计](audits/2026-11-18-upstream-0.7.0.md)：固定主线、兼容更新、本地定制逐项复核、端到端验证和安装边界。
- [重复图片引用根因与 0.7.1 本机更新](audits/2026-11-19-duplicate-image-ref-retention.md)：重复图片引用导致旧像素回发的证据、本地修复、回归和 DSH 安装记录。
- [同一提醒重复折叠根因与 0.7.2 本机更新](audits/2026-11-19-duplicate-nudge-compression.md)：一次 T1 nudge 后多次独立 fold 的根因、并发/partial 防护、离线验证和 DSH 安装记录。
- 所有历史审计从 [文档目录](README.md) 进入；当前分支、标签和 Release 状态以实时查询为准。
