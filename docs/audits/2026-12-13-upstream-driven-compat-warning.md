# 按上游公开验证记录提示 DSH 版本（2026-12-13）

## 用户决定

用户明确要求：自动检查当前 DSH 版本；哪些版本上游已经验证通过，就直接以该记录作为提示判断依据。dsh.so 对 `billion-context@0.1.219` 的当前公开记录是 DSH `0.2.3-alpha.2` 与 `0.2.3-alpha.4`。系统不把两项离散实测外推为版本区间；未列或无法识别时提示“未列入/无法确认”，不宣称不兼容。

## 实现

- `scripts/patch-bili-agent.mjs` 给 0.1.219 的共享代理 chunk 增加只读 `GET /__bili/plugin/compatibility`。Node 端从实际 chunk 路径向上最多八层读取 `node_modules/@deepseek-ai/dsh/package.json`。这沿用上游 `dsh-native.js` 中 `walkUpNodeModuleVersion` 的同一包路径和步数，不读取桌面产品显示版本或 User-Agent。
- 响应为 `{ dshRuntimeVersion: string | null }`；跨源请求时返回请求 Origin 的 CORS 响应，供 DSH 客户端读取。未找到或清单损坏时为 `null`，不影响插件请求和会话数据。
- `scripts/patch-bili-client.mjs` 在上下文页加载和点“刷新”时读取该端点。精确命中 `0.2.3-alpha.2` 或 `0.2.3-alpha.4` 不提示；其他版本或未知版本显示可关闭的非阻断提示，仍可继续使用。按精确 DSH 版本和公开名单标识保存“我知道了”，切换 DSH 版本或更新名单会重新判定。原有默认收起的详细说明与 dsh.so 证据链接保留。
- 版本名单源自上游公开验证记录。本定制包因此按用户决定使用这些记录作为提示豁免条件，但未声称定制包本身经过相同的上游认证。

## 验证

- `node scripts/install.mjs --build`：成功生成仓库候选；未安装到用户 DSH，也未启动或重启 DSH。
- `node scripts/check-upstream-ux.mjs`：通过。临时 node_modules 目录验证从代理路径向上查找精确版本与坏清单降级；假响应验证版本 JSON 和 CORS；客户端检查精确匹配、未知输入、离散版本不扩展、按版本隔离确认状态、刷新重查和可关闭非阻断展示。
- `node scripts/check-all.mjs --offline`：20 个入口全部通过，Mock E2E 46 项通过，零跳过。
- `node scripts/check-maintenance.mjs`：稳定条款、文档和本地链接通过。
- 候选 package version `0.9.0`，构建标识 `6de806c97bcbe245b4dc0c39f07506be36933b940103fc97dc19c66e49dd5971`。

## 未覆盖

离线检查验证了检测算法与 UI 逻辑，但没有在真实 DSH 窗口确认 CORS、安装目录下的 `@deepseek-ai/dsh` 查找结果，或警示卡的最终视觉效果；没有执行 host 模块门禁、安装或重启。当前工作树已有其他未提交改动，本轮未清理、暂存、提交或推送。

## 2026-12-14：真实宿主版本读取失败的修复

### 故障证据与根因

本机只读排查确认：DSH NEXT 的真实 `@deepseek-ai/dsh/package.json` 位于应用 `app.asar` 内，内核版本为 `0.2.3-alpha.4`；bili 由普通 Node 从 profile 的插件 vendor 目录启动。运行中兼容接口返回 HTTP 200、`{"dshRuntimeVersion":null}`，CORS 正常。代理查找的八个目录均没有 DSH 包，普通 Node 直接读取 ASAR 内路径报 `ENOTDIR`。目录分离不是增加查找层数可以修复的问题。

初版 getter 在读取前设置 resolved，首次失败得到 null 后永久不重试。原检查只把宿主包放在可找到的祖先目录，sender 又模拟固定 getter，未验证真实 getter 到响应的链路。这是 W9 实现和验收覆盖偏差，不是兼容名单变化。

### 修复与范围

- 新 `scripts/patch-dsh-runtime.mjs` 统一版本探测、宿主 launcher 接线与旧 helper 精确迁移。宿主从实际进程入口建立 `createRequire` 并只读检查真实 DSH manifest；ASAR 由宿主文件系统读取，不使用 Electron、UA 或产品版本猜测。
- 新启动代理的环境是独立副本，仅传经过校验的宿主版本，未知时删除继承的旧值；不修改全局 `process.env`。已有代理通过既有 watcher 注册、重试和 heartbeat loop/worker 接收版本，原看护与错误语义保留。
- 代理不永久缓存未知，缺失/坏报告不覆盖已确认版本；同 PID 有效版本冲突或不同存活宿主冲突返回未知，死亡宿主报告清除。CLI 保留有限文件查找降级，GET 路径、JSON/CORS、精确名单与非阻断 UI 不变。
- 新 `check-dsh-runtime.mjs` 在最终 chunk 上执行实际 helper、路由、spawn 和 heartbeat，覆盖目录分离、ASAR/普通 Node、manifest 身份与精确 semver、恢复、环境 seed、注册/心跳重试、多宿主冲突、PID 清理、旧补丁迁移、幂等和残缺拒绝。开发时发现数字预发布标识前导零被误接受，修正实现后严格用例通过，没有跳过或放宽断言。
- 同步 runtime 检查通过 UX 接入安装候选门禁，并补齐拆分构建此前跳过的 native 检查；完整 launcher 检查加入离线门禁。
- 运行行为修复准备本地候选 `0.9.2`；仅在功能分支修改、构建和验证，不提交、推送、安装或重启。

相关条款为 W9、I2 和 W6 的候选版本元数据。W8/W10 的客户端布局与 lease 不变；B1–B33、R1、PCK-01–PCK-05、W1–W5/W7、I1/I3–I5 与 IMG 项的实现及默认没有修改，依据为差异仅涉及兼容版本读取、既有 launcher 的可选诊断字段与检查接线。原压缩、存储、fork 和客户端检查全部保留，完整门禁用于确认相邻回归。

### 验证与未覆盖

- 临时副本的补丁迁移、重复应用、V8 语法检查通过。
- 最终 `node scripts/check-dsh-runtime.mjs` 和 `node scripts/check-upstream-ux.mjs` 通过。
- `node scripts/install.mjs --build` 通过，包括新增拆分 native/runtime 候选门禁，未使用 skip-smoke。
- 完整 `node scripts/check-all.mjs --offline`：21 个入口全部通过，mock E2E 46 项、零跳过（回环网关 HTTP 117 / WS 5）。
- 再次 `node scripts/install.mjs --build`：package、合并客户端、upstream、组合层与两个修改 chunk 的六份 SHA-256 均不变，`patchBuild` 标识和时间保持稳定。
- `node scripts/check-maintenance.mjs`：61 个稳定功能 ID、52 份文档、200 个本地链接通过；`node scripts/check-release.mjs`：本地候选 0.9.2 元数据通过；`git diff --check` 通过。

本轮未运行 host 模块门禁、真实 DSH 窗口安装后验收或真实模型请求。运行中的已安装插件未被替换；本机原始失败证据不能冒充修复后的真实 Electron 验收。临时夹具和模拟 timer/worker 在 finally 中清理；完整离线执行取得退出码 0，核对未残留本任务检查、模拟服务或安装临时目录。本轮未对本机原有 DSH/bili 进程执行停止或重启；最终只读核对时，排查阶段的原 PID 与 18806 监听已不存在，其退出原因未核实，不归因于本轮修复。

## 2026-12-15：并集支持策略与 0.9.2 重新安装

用户明确要求本插件支持范围取「上游公开验证的精确版本 ∪ 本定制版测试通过的精确版本」，并保持 0.9.2 重新安装到本机 DSH。这是对上文上游名单策略的后续需求变更，不追溯改写此前验证与安装事实；规范、维护映射和实现理由已同步。

- 当前并集为 `0.2.3-alpha.2`、`0.2.3-alpha.4`、`0.3.0-rc.1`。后者依据 [0.3 适配审计](2026-12-14-dsh-030-compat-fixes.md) 与后续隔离宿主模块检查记录；仍不外推 rc.2、正式版或带额外 build metadata 的版本，不称官方认证。
- `scripts/patch-bili-client.mjs` 更新名单、policy ID、中英文提示与手动说明，从干净 vendor client 重建。完整旧策略可精确迁移，混合、残缺、变形与重复 policy 锚点拒绝；不手改生成客户端。提示变为“尚未列入本插件已验证支持范围”，保留未知、刷新、按版本/策略隔离确认和非阻断行为。
- `check-upstream-ux.mjs` 执行生成客户端真实名单与提示表达式：三个支持版本无提示，rc.2/正式版/未知仍提示，确认可关闭；覆盖旧策略逐字节迁移、重复应用及 fail-closed。会话归属 fixture 同步 helper 名称，原 23 类状态、旧行为负向和 lease 回归全部保留。

### 实际验证与部署

| 项目 | 本轮结果 |
| --- | --- |
| 构建与幂等 | `node scripts/install.mjs --build` 通过，未使用 skip-smoke；再次构建的 ID 与 createdAt 均不变 |
| 最终客户端回归 | `node scripts/check-upstream-ux.mjs` 通过，覆盖并集、真实提示表达式、policy/版本隔离、旧策略迁移及原会话/lease 回归 |
| 完整离线门禁 | 在隔离 HOME/XDG/TMP/profile 和回环网络 guard 下，`node scripts/check-all.mjs --offline` 的 23 个入口全部通过；mock E2E 46 项通过、skipped=0，gateway HTTP=117 / WS=5；7 次 `models.dev` 外网连接尝试被 guard 拒绝，不冒称没有网络尝试 |
| 文档与元数据 | `node scripts/check-maintenance.mjs`、`node scripts/check-release.mjs`（0.9.2）及 `git diff --check` 通过 |
| 本机安装 | 预检和正式 `node scripts/install.mjs --profile /Users/senno/.dsh/profiles/desktop` 通过；profile / profile patch already wired，无需迁移配置 |
| 安装一致性 | 已安装的 258 个运行文件与候选逐字节一致；manifest 去掉 installer 添加的 `meta.upstream` / `patchRepo` 后与候选一致；`node_modules/bili-context-patch` 链接正确 |
| 配置保留 | 正式 profile 的 `package.json`、`cordis.yml`、`cordis.patch.yml` SHA-256 前后不变；不读取或修改用户会话库 |
| 已安装回归 | 对正式安装的 dist/client/native 显式运行 `check-upstream-ux.mjs` 通过；只执行提取函数和隔离替身，不运行正式应用或模型 |

已安装 `bili-context-patch@0.9.2`，patchBuild 为 `a9d7f123ae9bd375e59c0018581db0b17daccace3d8c3db9ac448f37346f0ddc`，createdAt 为 `2026-12-15T03:35:40.136Z`。安装位置为 `~/.dsh/profiles/desktop/plugins/bili-context-patch`，包含此前已安装的自有生命周期和 SF-21 修复。

开发过程中新增测试首次因 VM 上下文复用而重复声明常量，随后会话 fixture 因 helper 改名未同步报错；修正后继续执行。重复 policy 声明的负向测试还发现仅检查完整 helper 不够，补充独立声明计数后通过。失败未算作通过，没有删掉或放宽原用例。

本轮行为差异仅 W9 支持策略及 W6 同版构建标识；版本探测、W8/SF-21/W10 布局归属与 lease、代理压缩/缓存/存储、fork、PI 预算和 profile 迁移不改变。未重新运行 host 模块门禁，rc.1 纳入名单依据既有已记录的通过结果；未验收真实 Electron UI、真实模型/网关和长期运行。没有启动、停止或重启 DSH/既有代理，没有提交、推送、打标签或发布。磁盘安装不证明运行中宿主已重载，用户须按 DSH 提示重载插件或自行重启以加载新代码。

本轮命令与分工均取得终态；核对未发现检查、worker 或模拟服务进程残留，已清理本轮系统临时目录、隔离环境、probe、日志与指纹，仅保留仓库改动和正式安装文件，不接管用户原有资源。

## 后续授权：提交、推送与发布 0.9.2（2026-12-15）

用户在重新安装完成后明确授权提交、推送自己的 GitHub fork 并发版。该授权覆盖工作树中此前已完成的 DSH 0.3 适配、SF-15–SF-20 自有生命周期修复、W8/SF-21 会话归属修复与 W9 并集策略；历史修复轮的未提交/未发布事实不追溯改写。远端 `origin/main` 为 `fd5df9d`（v0.9.1），fetch 后没有新提交，v0.9.2 尚不存在。

提交前摘要已向用户展示，提交文案采用中文。发布保持已准备并本机安装的 0.9.2，不为准备脚本反向降版或人为升级；将 Unreleased 的已完成变化归入 0.9.2，顶部保留空 Unreleased，日期以实际发布准备为准。GitHub Actions 增加固定 alpha.4 / rc.1 host matrix，分别显式核对精确版本，rc.1 运行全部 6 个宿主入口；YAML 解析与本地文档/元数据门禁通过，CI 结果须以实际终态为准。

发布条款核对：W9 为有用户依据的支持策略变更；W5、I3、IMG-10a 与 W8/SF-21 为已记录修复；W3/W10 和 W9 runtime 为此前 0.3 适配，W6 保持 0.9.2 构建标识，I2/I5 保留候选验收与资源清理。R1、B1–B33、W1/W2/W4/W7、I1/I4、IMG-01–IMG-09/IMG-11–IMG-13（含删除项）及 PCK-01–PCK-05 已核对，无新增行为变化：未升级 vendor 基线，未改压缩、缓存钥匙默认、快照/存储和图片还原/413 兜底；相关历史回归全部保留。功能分支 CI、main/tag 与 Release 附件的实际结果见下方「最终交付证据」；均以实际终态和下载核验为准。

### 首次提交与未通过门禁

提交 `1eabd0f`（“发布 0.9.2：适配 DSH 0.3 并完善兼容支持范围”）已推送自己的 `origin/fix/dsh-runtime-version`，未创建 PR。首轮 [CI 49458591822](https://github.com/No-ni/billion-context-patched/actions/runs/49458591822) 的 Linux Node 22/24、macOS Node 24、alpha.4 与 rc.1 两个真实 npm host 全部成功；Windows Node 24 在 `check-wrapper.mjs:417` 的重复候选构建超出 45 秒，报 `spawnSync ... ETIMEDOUT`。因此该轮不算通过，没有合入 main、打标签或发版。Windows fixture 硬编码 `/tmp` 的问题在首次提交前已修正，实际失败为后续独立超时，不混记原因。

并行只读运行复核另外定向复现三项自有缺陷，登记 SF-22–SF-24，分配独立修复及永久回归：PI 已有备份后用户改值、新备份写失败导致卸载恢复旧值；在途 fork 开始后新增 owner、销毁原 owner 导致父上下文丢失；正常 heartbeat worker 首次版本未知后始终发送固定 null。发布保留暂停，完成修复与新一轮全量/CI 后再交付，不把前轮门禁或已安装构建冒称包含这些修复。

### 发布前补全的局部证据

- SF-23：固定 `1eabd0f` 的旧 fork shim 作为独立 fixture（除来源注释外逐字节一致），证明 B 新调用正常而 A 在途调用丢父字段；新增明确异步屏障的正向在修复前失败。controller 的连续 owner 生命周期共享 ALS，末 owner 销毁才 disable/delete，重装不复活旧在途上下文。`check-fork-host.mjs --unit-only` 通过，覆盖双创建入口、own/inherited descriptor、第三方包装、surviving/all-disposed/reinstalled 等 36 组时序组合；该子任务没有真实 host 验收。
- SF-24：既有 worker heartbeat 请求宿主新版本，宿主读取 ASAR manifest 后回传，worker 只接受合法版本，不添加 timer、不阻塞心跳。同一固定旧 worker 的 null→rc.1 保持 `[null,null,null]`，修后同 worker 为 `[null,null,"0.3.0-rc.1"]`，经实际 watcher route 与 compatibility endpoint 恢复；坏值、忙宿主、存活冲突/死亡清理和 stop/晚到消息不放宽。`check-dsh-runtime.mjs`、旧补丁精确迁移/partial fail-closed 和两次字节幂等通过。
- SF-22：失败提交保留所依据的磁盘字段证明，只有旧记录仍一致才合并 pending 最新恢复基线，其他 owner 已提交的新记录优先，不改变备份文件格式。固定 `1eabd0f` 负向复现实际恢复 `180000` 而非用户最新 `170000`。新增 dict/独立根行 × write/rename 失败的 24 个永久回归，覆盖直接卸载、无操作重试、重复失败、用户清除字段/后续修改与其他 owner 介入；修后 image-budget 共 66 项全部通过，含旧多 owner/跨 profile/真实 worker 回归。
- Windows 的 installer 子检查上限调整为 120 秒，其他平台仍为 45 秒；不减少候选检查或改变外层限时，由新 CI 证实通过。三个修复分工均终态并清理专属临时资源，主线程 `node scripts/install.mjs --build`、文档/版本门禁及 diff 检查通过。

### 最终交付证据

- 补充修复提交 `8edb89e`（“补全 0.9.2 发布前生命周期与恢复回归”）推送到自己的功能分支。主线程隔离环境下的 `node scripts/check-all.mjs --offline` 23 个入口全部通过，mock E2E 46 项通过、skipped=0，gateway HTTP=117 / WS=5；与修复后最终候选及提交内容一致。
- [功能分支 CI 49465111306](https://github.com/No-ni/billion-context-patched/actions/runs/49465111306) 的 6 个任务全部成功：Linux Node 22/24、Windows Node 24、macOS Node 24 的最终构建一致性/offline，以及 npm 安装的 alpha.4、rc.1 两个真实宿主模块检查（rc.1 含追加 6 个入口）。
- fetch 后 `origin/main` 仍为 `fd5df9d`，快进到 `8edb89e`，与功能分支同一已检查提交；[main CI 49465991492](https://github.com/No-ni/billion-context-patched/actions/runs/49465991492) 的 6 个任务全部成功。轻量标签 `v0.9.2` 解引用为 `8edb89e`，与 main HEAD 一致。
- [发布工作流 49465991667](https://github.com/No-ni/billion-context-patched/actions/runs/49465991667) 成功完成标签/元数据核对、重建一致性、offline、ZIP/TGZ/SHA256SUMS 生成、草稿附件上传复核及公开。GitHub Release：<https://github.com/No-ni/billion-context-patched/releases/tag/v0.9.2>，`isDraft=false`、`isPrerelease=false`、发布时间 `2026-12-15T04:53:40Z`，中文正文与标签 CHANGELOG 版本节一致。
- 从公开 Release 重新下载的附件通过 `SHA256SUMS`：`bili-context-patch-0.9.2.zip` 为 `2a1d7760939de8d646e534eed8d2463f88b3d343b6a7a9e70c8f5b1396c89d0f`，`bili-context-patch.tgz` 为 `a0119d311cc59db6b3ba5da1371a64ddc244c65e52ed9471e1708a876c662034`。独立核验 ZIP 与 TGZ 均含 397 个文件，路径前缀分别为 `bili-context-patch/`、`package/`，每个文件字节与 `v0.9.2` 标签归档一致；TGZ manifest 为 `bili-context-patch@0.9.2`、`patchBuild` 为 `0d07a2603f5134e29920e054f54b4b76a0c8db1ba17cded86e269befc12f2b0b`（createdAt `2026-12-15T04:25:17.730Z`）。
- 最终结果与用户在本机已安装的 0.9.2 构建不是同一构建标识：本次发版补入 SF-22–SF-24 和 Windows 门禁调整；发布授权不重新安装或重启用户 DSH、不停止用户原有进程、不提交上游 PR。审计补记以纯文档提交追加到 main，不改 v0.9.2 标签或公开附件。
- 测试用临时目录、下载附件、隔离环境、日志与辅助脚本在本轮结束后清理；不把自动检查、真实宿主模块或发布成功当作真实 Electron UI、模型请求、长期运行与断电恢复验收。
