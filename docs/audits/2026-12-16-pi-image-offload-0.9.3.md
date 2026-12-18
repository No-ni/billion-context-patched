# PI 图片批次修复与 0.9.3 本机安装

日期：2026-12-16。用户会话：`session-ddc8acbb-e0e8-499b-b73c-42665ba6a602`。用户授权补齐 PI 全局 20 / 15 同步、让纯字节超限也批量退役、默认总图片预算从 2 MiB 提到 3.5 MiB、补永久模拟及后续 DSH 回归、升版 0.9.3 并在检查通过后安装到本机。不包含提交、推送、发布或应用重启。

## 固定来源与根因

包装包修复起点为 `b0c986a`（0.9.2），工作分支 `fix/pi-image-offload-0.9.3`。bili 仍为 npm `0.1.219` / build `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`，accelerator 仍为既有 `2.3.0`；没有升级 vendor 来源，也没有修改桌面仓库、应用 ASAR 或 harness 子模块。

宿主取自本机 DSH NEXT 应用内实际 `@deepseek-ai/dsh@0.3.0-rc.1`，不是工作区遗留的 `0.2.1-rc.4` 模块。按依赖范围只读提取到任务临时目录作隔离检查。旧基线另使用精确 `0.2.3-alpha.4` 的独立 npm 模块；结果据实登记。

原日志在 11:31:53 退役 4 张，11:52–11:55 多次退役 1 张；随后 bili 报宿主工具历史改写和缓存接缝。PI 支持 `maxRequestImages` 和 `imageOffloadCountQuantum`，但包装映射只有字节/像素三项，用户 20 / 15 因此没有传入。共享 `offloadedImagePrefixCount` 只有图片数量超限才按批次取整；纯字节超限仍返回最少 N=1。原生 `dsh-compaction-image-offload` 严格按 N 选 occurrence 并写一条退役事件，所以每次只有一张不是拆批调度问题。

## 实现与行为

`lib/defaults.js` 同步五项 PI 参数，缺省为 153600 bytes / 1440000 pixels / 3670016 bytes / 20 / 10；本机显式 20 / 15 优先，显式总字节设置保留。3.5 MiB 对应图像卡的 **3584 KiB**。两种 PI 路由均生效，未配置 provider 不建档，独立行仍须真实插件/schema/provider 身份证明。历史未命名备份仍按原三字段顺序迁移，新增计数字段带名字，所有既有归属、并发和恢复保护保留。

`lib/image-offload.js` 在 `agent/request-error` 和 `compaction/summary-error` 的真实 Cordis waterfall 前置处理已核实的 PI `IMAGE_OFFLOAD_REQUIRED`。计算 `min(当前可卸 occurrence 数, ceil(N / quantum) * quantum)`，按失败请求的 source-event 顺序选最旧的 user/tool 图片，一次追加标准 `image/offload`，然后返回 retry / 摘要恢复成功。重复附件分别计数，已经 offloaded 的不再计入，assistant 不选。冻结 failure 不修改，成功后不调用默认 handler，append 失败直接传播，诊断日志失败不破坏已提交的恢复。取消、坏配置、未知错误、异常消息结构、未 ready 及已销毁时不认领，保留原生降级。

一次退役仍会改变旧消息 projection；本修复减少连续逐张改写，不承诺所有缓存接缝都消失。IMG-12 的出站还原保持原有边界。

## 永久测试与未来升级

- `scripts/check-image-offload.mjs`：8 组离线正反回归。旧宿主预算/选择器 fixture 是本机实际 0.3.0-rc.1 的纯函数摘录，文件内记录来源和函数 SHA256，生产代码不导入它。
- `scripts/check-image-offload-host.mjs`：使用显式指定的真实宿主 PI 适配器、共享预算、冻结错误、Cordis waterfall 和原生 projection；只有附件编码、模型传输和会话存储使用隔离替身，不访问真实模型或用户数据。
- 覆盖 N=1 → 15、数量与混合超限、30 张两批、不足一批、重复附件/已退役 occurrence/source 顺序、摘要、取消、无效配置、冻结错误、监听器销毁及失败所有权。连续 8 次追加和冷重放断言旧前缀保持一致。
- 两个入口已纳入完整 offline / 每个 host 门禁，候选安装前也运行离线批次模拟；CI 使用同一入口。以后适配新版 DSH，先在新版本精确模块上执行图片预算与批次回归，接口变化修复后才加到完整 host / CI 和已验证名单；见 [维护流程](../MAINTENANCE.md#后续-dsh-版本的图片功能复核)。上游等价替代也必须保留同等功能检查。

## 条款核对

IMG-10a、B17、W7 按本次明确需求更新；W1 增加有生命周期的宿主恢复接线，W6 / I1 更新版本与随包模块，I2 增加候选批次门禁。B16 已有五项键登记继续保留。B1–B15、B18–B33、W2–W5、W8–W10、I3–I5 无行为变化；IMG-01–IMG-09 与 IMG-11 的已删除行为继续保持删除，IMG-10 的 nativeDeepSeek 默认和显式配置策略不变，IMG-12 / IMG-13 保留。R1 与 PCK-01–PCK-05 未改，仍由完整门禁核验。全部 61 个 B/W/I/IMG 编号保持原编号。

## 验证与安装记录

定向源码检查已通过：图片预算 68 项、真实 0.3 PI 配置 14 项、离线批次 8 组、真实 0.3 图片批次 7 项。真实 PI 适配器先因 18 张图片的纯体积预算报 N=1，再经过一次 15 张宿主退役后成功重试；之后 8 轮追加未重复退役，冷 projection 重放输出一致。附件编码与模型传输是确定性替身，这不等于真实模型缓存命中率实测。

最终候选 `node scripts/install.mjs --build` 通过，版本 **0.9.3**，patchBuild **`d17f1bde7a5c3f1b2bbac1dacbac5eee5322bb266e7cef3c480f592cf772962c`**，createdAt `2026-12-16T06:18:23.958Z`；独立 `--out` 构建和同版标识稳定性由 wrapper 回归通过。`git diff --check` 通过。

| 最终门禁 | 结果 |
| --- | --- |
| `node scripts/check-all.mjs --offline` | 24 个入口全部通过；mock E2E 46 组、skipped=0，本地 HTTP 117 / WS 5，子进程/端口/文件均由检查清理 |
| `node scripts/check-all.mjs --host --host-modules <实际 ASAR 提取模块> --host-version 0.3.0-rc.1` | 7 个入口全部通过；真实 PI 图片批次 7 项、真实 PI 预算 14 项通过 |
| `node scripts/check-all.mjs --host --host-modules <独立 npm 模块> --host-version 0.2.3-alpha.4` | 3 个入口全部通过，包含真实 PI 图片批次 7 项 |
| `node scripts/check-maintenance.mjs`（完整 offline 首项） | 61 个稳定 B/W/I/IMG 编号、56 份文档、237 个本地链接通过 |

Node 为 `v24.22.3`，本机 macOS。现有测试中的故意 EACCES、历史缺口和坏候选负向告警按预期出现，没有未处理失败或跳过入口。没有运行 GitHub Actions，不把本机通过写成 Windows/Linux 或整机 UI 通过。

`node scripts/install.mjs --profile <本机 desktop profile>` 通过替换前检查并安装完成。安装目录为该 profile 的 `plugins/bili-context-patch`，`node_modules/bili-context-patch` 仍准确指向它；正式 manifest 的版本、patchBuild id 和 createdAt 均与已验证候选一致。255 个运行代码/JSON/YAML 文件与仓库最终候选逐字节一致；manifest 只按 installer 既定规则增加 `meta.upstream` 与本地更新入口 `patchRepo`，按该转换核验完整 manifest 通过。

安装前后插件目录之外的 357 个文件/链接指纹完全一致，profile manifest 与 patch 均报告 already wired，全局配置文件字节不变，仍为 20 / 15 且未显式填写总图片预算；启用新版本后采用 3584 KiB 默认，不需改用户配置。检查时 DSH NEXT 主进程未运行；此次安装不启动或重启应用，下次启动加载新宿主/代理代码。没有宣称当前进程已经实际运行新批次逻辑。真实 UI、长期会话和模型命中率需启动后另行观察。

本轮任务临时模块、检查日志与核对文件已清理；所有构建/门禁/安装/清理子进程均已退出，没有遗留任务服务。仓库保留本次授权修改，没有提交、推送、打标签或发布。

## 后续基线更新防丢失记录（2026-12-16）

用户要求把这次修复记录为后续更新基线的保留项。入口已补到根 [AGENTS.md](../../AGENTS.md)，权威约束在 [SPEC 第 7 节](../SPEC.md#7-每次合并的强制核对流程)，[维护流程第 3 节](../MAINTENANCE.md#3-上游升级操作) 明确同时核对包装模块、installer 复制/构建标识、3.5 MiB 卡片默认/重置、旧备份迁移和永久功能回归，并给出两个精确宿主的完整检查命令。[SELF-FIXES](../SELF-FIXES.md) 保留 SF-25 / SF-26 的来源及等价替代条件。

覆盖 bili、accelerator 和 DSH 三类基线更新；不能只覆盖 vendor、只更新兼容名单或因上游已有数量批次删除纯字节恢复。上游替代先证明行为等价，保留稳定编号和故障测试。该补记仅加强维护记录，版本和已安装产物保持 0.9.3；本地工作分支上的修复与记录仍未提交或推送。

补记后 `node scripts/check-maintenance.mjs` 通过：61 个稳定编号、56 份文档、246 个本地链接；`git diff --check` 通过。运行实现未改变，0.9.3 的完整构建、离线及两套宿主验证结果保持上方原始记录。
