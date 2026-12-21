# 文档目录

安装入口与功能介绍见[仓库首页](../README.md)，版本变化见[更新记录](../CHANGELOG.md)。

| 文档 | 内容 |
| --- | --- |
| [使用说明](USAGE.md) | 安装、更新、默认值、设置与常见问题 |
| [独立修改与行为规范](SPEC.md) | 定制行为的唯一权威清单，维护前完整阅读 |
| [维护与接手](MAINTENANCE.md) | 上游基线、环境、实现/检查映射与升级步骤 |
| [发布流程](RELEASING.md) | 本地准备、提交审阅、CI 核验与失败重跑 |
| [实现历史](PATCHES.md) | 补丁细节、历史方案与测量记录 |
| [自修复记录](SELF-FIXES.md) | 上游尚未修复、由本仓库自行修复的行为，以及合并上游时的复核方法 |
| [0.9.4 发布核验](audits/2026-12-21-release-0.9.4.md) | 已准备候选的发布依据、稳定条款、原日志回放、本机安装和最终交付验证边界 |
| [跟随宿主退役与压缩块衔接](audits/2026-12-20-follow-host-image-retirement.md) | 删除 IMG-12 的像素还原、保留摘要/引用、当前占位和真实改写拒绝、最终候选验证与未安装边界 |
| [退役连续批次复核](audits/2026-12-21-retirement-continuity-review.md) | Responses 拆段/出站字段完整性、连续分批子集矩阵、冷恢复与本轮最终候选验证 |
| [退役衔接边界复核](audits/2026-12-21-retirement-edge-review.md) | 补齐 PI 固定过渡消息和括号路径解析，验证连续分批、冷恢复与真实编辑拒绝，重跑原日志和最终门禁 |
| [退役证明继续复核](audits/2026-12-21-retirement-proof-review.md) | 完整原说明与 JSON 名称、Responses 侧车拒绝、异常编号有界处理，以及最终候选和原日志复测 |
| [0.9.3 发布核验](audits/2026-12-18-release-0.9.3.md) | 发布授权、候选整理、全部稳定条款、最终门禁与 GitHub Actions 交付证据 |
| [默认设置与 PI 预算恢复的 HMR 冲突](audits/2026-12-17-settings-hmr-defaults.md) | SF-27：后台写入、卸载恢复与同进程备份锁，真实 HMR 回归、本机热更新、实例交接与显式设置保护 |
| [压缩适配误报与时间戳存储差异](audits/2026-12-17-conflict-adaptation-storage-timestamps.md) | SF-28 / SF-29：已恢复 ID 变化的告警分类、SQLite 时间戳漏读、真实差异保护、连续保存与旧副本冻结解除 |
| [PI 图片批次修复与 0.9.3 本机安装](audits/2026-12-16-pi-image-offload-0.9.3.md) | SF-25 / SF-26：五项预算同步、纯字节超限一次批量退役、3.5 MiB 默认、真实 PI 模拟、后续 DSH 功能门禁与安装边界 |
| [会话 fallback 错配与串页永久修复](audits/2026-12-15-session-fallback-fix.md) | W8 / SF-21：固定官方来源、后续授权、已知 host 拒绝所有 latest fallback（含缺反向索引回填 host）、真实 route/parser/contextPanel 回归计划与官方替代条件；验证待主线程填入 |
| [自有实现生命周期与首次迁移修复](audits/2026-12-15-own-lifecycle-fixes.md) | 六项自有遗漏、来源区分、永久回归、隔离验证和未安装边界；当轮 fallback 未修结论保留，后续见 SF-21 |
| [DSH 0.3 适配与 0.9.2 本机安装](audits/2026-12-14-dsh-030-compat-fixes.md) | 六项独立修复、真实宿主模块隔离验证、正式安装核验及未覆盖边界 |
| [DSH NEXT 会话上下文页白屏](audits/2026-12-13-native-context-panel.md) | W8：宿主拦截 loopback iframe 的根因、官方历史方案与原生 status/contextView 修复及验证边界 |
| [DSH 兼容性说明](audits/2026-12-13-dsh-compatibility-notice.md) | W9：上游市场实测范围、建议版本、定制构建边界和非阻断提示 |
| [bili 设置页和 bundle config 白屏](audits/2026-12-14-settings-panel-webview.md) | W10：共享设置 panel 残留普通 loopback iframe 的根因、lease 修复、相邻 iframe 扫描、测试夹具复核与安装验收 |
| [按上游验证记录自动提示 DSH 版本](audits/2026-12-13-upstream-driven-compat-warning.md) | W9 后续：运行时内核版本读取、精确市场测试名单、可关闭提醒、完整离线验证与真机验收边界 |
| [大历史 fork 的延迟解析误判](audits/2026-12-11-fork-wire-comparability.md) | B33：旧补丁已生效但前置证明错误拒绝的根因，proxy/native 共享修复、旧判定更新、八组首轮继承回归与验证边界 |
| [切换供应商后的快速路径续轮](audits/2026-12-09-model-switch-fastpath-replay.md) | B32 补充：续轮 `fastpath HIT` 误报 `unannounced-rewrite`、裁剪引用与半清理状态的根因、引用别名、负向用例与模拟验收 |
| [0.8.7 全量重发移除旧推理](audits/2026-12-01-openai-reasoning-replay.md) | B32，切换供应商后首轮混入旧推理、续轮误裁引用的根因、合成回归与本机归档回放 |
| [0.8.6 全量重发的消息身份](audits/2026-11-30-watermark-fold-identity.md) | B31，压缩显示成功但出站继续增长的根因、事故回放与永久回归 |
| [0.8.5 逐条折叠诊断](audits/2026-11-30-fold-trace.md) | B30，部分覆盖故障的日志缺口、诊断字段和回归核对 |
| [Windows 检查夹具修正](audits/2026-11-25-windows-check-fixture.md) | 0.8.0 发布前：IMG-10a 的写/删失败注入按平台改法，Windows 上不再依赖被忽略的目录模式 |
| [折叠后渲染退回原文](audits/2026-11-30-fold-client-fallback.md) | B29：块 id 是内容哈希，锚不上时按引用区间从客户端重建折叠视图；含 2026-11-30 会话的锯齿证据、拒绝条件与回归入口 |
| [摘要占位去重](audits/2026-11-27-summary-placeholder-dedupe.md) | 同 ID 摘要在折叠后续轮越过旧工具结果。修复后本地网关收到的两轮消息前缀逐字节一致 |
| [上游整合与引用完整性](audits/2026-11-28-upstream-191af192.md) | 固定 `191af192`，记录 WAL、出口历史与重试取舍，修复增量保存漏写并提供逐引用诊断 |
| [0.8.2 增量消息 ID 默认值与本机安装](audits/2026-11-26-incremental-msgid-default.md) | 按复现结论将插件道增量消息 ID 默认关闭，保留显式覆盖，并记录本机配置、安装与离线验证 |
| [0.8.2 折叠后被裁剪的常驻尾巴](audits/2026-11-26-folded-tail.md) | 折叠提交后渲染只在被裁剪的尾巴里找块导致回退原文；改用全量记录行，并附端到端折叠接缝检查 |
| [客户端关闭语义与失败 arm 估算](audits/2026-11-24-self-fix-abort-arm.md) | B25/B26：终止帧后关闭不再记 abort、OpenAI `finish_reason` 视为终止；失败 arm 估算改为 token 口径 |
| [失效图片预算备份清理与卸载保护](audits/2026-11-22-image-budget-backup-cleanup.md) | IMG-10a 补两项收尾：删除 provider 后清理失效备份条目；宿主已销毁 settings 服务时卸载钩子不再抛错 |
| [宿主退役占位还原与上传超限兜底](audits/2026-11-22-host-offload-restore.md) | IMG-12 把宿主退役占位换回本会话已发出的字节以保住缓存前缀；IMG-13 对上传类 413 强制折叠一次再重发 |
| [重启后定制边界审计](audits/2026-11-22-restart-boundary-audit.md) | 重启后三路复核：字符串内容还原、413 语义与失败回滚、预算异常/并发/卸载边界 |
| [删除自加图片处理](audits/2026-11-21-remove-image-processing.md) | 0.7.5 删除 B12–B15/B17 行为与 IMG-01–09/11，只保留五项 DSH 原生预算注入 |
| [宿主图片配置误报警修复](audits/2026-11-15-native-image-config.md) | B16 双构建白名单、告警行为与旧产物迁移回归；仅推送，不发版 |
| [用量提醒与宿主图片兜底复核](audits/2026-11-18-image-offload-and-nudge.md) | 估算用量提醒 bug 根因、宿主占位适配、引用恢复和本地模拟验证边界 |
| [0.7.0 上游整合审计](audits/2026-11-18-upstream-0.7.0.md) | 固定上游基线、兼容更新、本地定制逐项复核、端到端验证与安装边界 |
| [重复图片引用根因与 0.7.1 本机更新](audits/2026-11-19-duplicate-image-ref-retention.md) | 多 ref 图片导致历史像素回发的本地根因、回归验证与 DSH 安装记录 |
| [同一提醒重复折叠根因与 0.7.2 本机更新](audits/2026-11-19-duplicate-nudge-compression.md) | 一次 T1 提醒后多次独立折叠的根因、并发/partial 防护、隔离验证与 DSH 安装记录 |
| [未指定渠道默认压缩修复](audits/2026-11-20-unspecified-compression-off.md) | B1 默认关闭压缩、保留渠道显式规则、旧构建迁移与离线验证 |
| [连续空工具结果修复核对](audits/2026-11-15-snapshot-tool-seam.md) | 快照拼接误配、连续旧画面复用、零新增范围的预检重建与验证边界 |
| [0.6.9 主线整合审计](audits/2026-11-15-upstream-integration.md) | 固定主线、上游优先与本地保留、SQLite 默认与 WAL 回归、全条款和验证边界 |
| [0.6.9 发布复核](audits/2026-11-15-release-0.6.9.md) | 最终独立扫描、相邻预检修复、本地模拟端到端及发布验收 |
| [0.6.8 上游吸收审计](audits/2026-11-13-upstream-0.6.8.md) | 固定来源、方案取舍、全条款核对、模拟测试、独立扫描与发布证据 |
| [维护与发布核对](audits/2026-11-12-maintenance-release.md) | 文档分工、统一检查、CI 与本轮交付证据 |
| [0.6.5 修复核对](audits/2026-11-12-bugfix.md) | 该轮修复的逐项证据与验证边界 |
| [0.6.5 发布核对](audits/2026-11-12-release.md) | 仓库整理、发布检查与交付结果 |
| [熔断与横幅移除](audits/2026-11-12-upstream-ux.md) | B19–B21：去熔断、去上游横幅、失败文案中文化（0.6.6） |
| [预检超窗审计](audits/2026-11-12-preflight-compression.md) | 0.6.6 的故障证据、原分析修正与修复边界 |
| [0.6.7 预检修复核对](audits/2026-11-12-preflight-fix.md) | 有界快照恢复、重试标记、四协议报错与验证范围 |

维护者先阅读根目录 [AGENTS.md](../AGENTS.md)，再按规范检查。文中的代码路径和命令均相对于仓库根目录。

## 代码目录

| 路径 | 用途 |
| --- | --- |
| `lib/` | 包装包宿主代码及合并客户端 |
| `vendor/` | 选定的上游运行文件与 YAML、Zod 解析器 |
| `patches/` | bili 补丁块与加速器账本兼容片段 |
| `scripts/` | 构建、安装、重启和验证脚本 |
| `dsh.bundle.patch.yml` | DSH 插件组合层 |

运行文件和生成物随仓库提交，插件管理器安装后即可加载。生成物的修改规则见[维护流程](MAINTENANCE.md#4-修改文件时的来源规则)。

## 第三方来源

billion-context 与模型请求加速器的基线见[维护说明](MAINTENANCE.md#1-两个来源分别锁定)。内置解析器的分发范围及许可分别见 [YAML](../vendor/yaml/SOURCE.md) 和 [Zod](../vendor/zod/SOURCE.md)；本仓库许可见 [LICENSE](../LICENSE)。
