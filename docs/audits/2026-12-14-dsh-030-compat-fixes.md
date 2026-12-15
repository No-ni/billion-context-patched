# DSH 0.3 适配与 0.9.2 本机安装（2026-12-14）

## 授权、来源与边界

用户要求修复全部隔离测试确认的问题，测试通过后以 `0.9.2` 安装，并保存独立修复记录。不授权提交、推送、打标签、发布或重启运行中的 DSH。

固定来源保持 bili npm `0.1.219`（构建 `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`）与 accelerator `2.3.0`（`e8c30af1f2b5cffa6749d032f0f296e17d4e26d0`）。真实宿主模块只读取自本机 DSH NEXT `2.0.27-next` 的 ASAR，DSH package 为 `0.3.0-rc.1`，Node `24.22.3`。提取目录与 probe 脚本分开，排除平台 native/Office 等无关大文件；不修改应用，不执行 native bootstrap，不读正式会话数据库或访问真实模型/外网。

## 独立修复与条款核对

| 项目 | 条款 | 修复与实际验收入口 |
| --- | --- | --- |
| 宿主版本读取 | W9、I2 | 宿主 manifest → 独立 env/已有 watcher 注册与 heartbeat → proxy helper/GET JSON；`check-dsh-runtime.mjs` 和 UX，未知恢复、冲突、死亡、ASAR 分离及旧 helper 迁移 |
| fork 血缘 | W5 | 双 AgentRegistry 入口与可选 sessionData.create 持久化前补齐；`check-runtime.mjs`、`check-fork-host.mjs`，真实 controller/data/store/query/registry 与 JSONL 冷恢复 |
| runtime preset gate | W3 | optional inject 跟踪迟到/重载，原始共享 registry function wrapper 保留 this/资源归属/恢复；gate offline 与真实 host 检查 |
| bundle config key | W10、W2 | patcher 唯一注册锚点改为 bili-context-patch；完整合并客户端 apply + 实际 manager config ledger，旧 key 负向 |
| 新默认重试码 | W3 | installer 生成层保留全部来源码并补 INVALID_TOOL_ARGUMENTS/MALFORMED_RESPONSE；实际 host resolveRetryPolicy 与旧层对照、未来码保留及用户覆盖 |
| 独立 PI provider 预算 | IMG-10a、B17/W7 | 真实运行插件/schema/provider 证明根路由身份；dict/独立行、冲突隔离、备份/删除/重启恢复、用户后改和非 PI 拒绝 |
| 既有 lease 修复随安装带入 | W8、W10 | 原已安装 0.9.1 缺少迟到 lease 与 ready 后失败修复；保留当前候选 UX 的全部生命周期回归 |

W6 版本保持 0.9.2，完整生成后更新 patchBuild；I3/I4 安装保留 profile 配置与其他插件；I5 隔离资源清理。R1、B1–B16/B18–B33、W1/W4、I1、IMG-01–IMG-10/IMG-11–IMG-13（含删除项）无新增行为：本轮差异限于上述 wrapper/native/gate/client 与预算路由识别，未恢复已删除图片处理或改写代理压缩/存储默认。B16 的字段白名单未变，B17/W7 的五项数字及保存接口未变。完整门禁验证相邻历史故障。PCK-01–PCK-05 均保留：默认 enabled、显式选择、页面缺省、补丁重打与候选验收没有改变；不以本机设置代替缺省检查。

W9 官方提示豁免仍仅 `0.2.3-alpha.2`、`0.2.3-alpha.4`。本地隔离 0.3 测试不是官方认证，不能删除其非阻断提示。独立修复登记为 [SELF-FIXES](../SELF-FIXES.md) 的 SF-09–SF-14，规范、维护映射与 PATCHES 第 56 节同步。

## 验证与安装记录

- 冻结后 `node scripts/install.mjs --build` 通过，未使用 skip-smoke；临时 profile 实际安装后 258 个运行文件与候选逐字节一致，package/cordis.patch/cordis 三份配置未改变。正式环境安装前 649 份文件/链接指纹完全不变。
- `node scripts/check-all.mjs --host --host-modules <临时真实模块目录> --host-version 0.3.0-rc.1`：6 个入口全部通过。runtime/ledger 保留既有 HMR 故障注入输出；新增真实 manifest → launcher/env/register/heartbeat → compatibility JSON、管理器 ledger/重试 resolver、fork JSONL 冷恢复、gate 四 preset/迟到/替换/销毁，以及 PI 11 项真实 SettingsForms 检查均通过。
- fork 独立单元与真实未修 host 对照通过；gate 旧完整包实际行 `disabled=false auto=true registryWrapped=false`，候选同形态 `disabled=true auto=true registryWrapped=true`，不篡改 auto；PI 旧 defaults 同一真实 root 路由得到 0 操作、dict 得到 3 操作，候选 root 三项生效。图片预算单元最终 31 项通过。
- 默认 host gate 对 0.3 模块仍拒绝，明确 expected alpha.4；显式参数只接受精确 0.3.0-rc.1。原 alpha.4 模块本轮未重新获取或运行，不能宣称两版本都完成真实宿主复验。
- 额外 Node permission 沙箱复验：gate/PI 通过，禁止正式 home 的文件访问及 child/native；fork 因 Node permission model 禁用 fsync API 而未完成，此为额外沙箱限制，未通过改 host fsync 或放宽测试绕过。普通隔离 fork 门禁已验证实际 JSONL 持久化，仍保留下面的 native 锁争用缺口。
- 首轮全量离线检查在 wrapper 连续构建的 patchBuild 幂等断言失败，当时 PI 分工仍在修改源码；记录失败，冻结后重建并重跑，不删除/放宽断言。冻结后最终全量 `check-all.mjs --offline` 23 个入口全部通过，Mock E2E 46 项、零跳过，回环 HTTP 117 / WS 5；candidate children、socket 和夹具均取得正常清理结果。重复 build 的 8 份关键文件 SHA-256、patchBuild id/时间保持一致。
- 正式安装于本轮跨午夜后完成（2026-12-15 本地时间）：`node scripts/install.mjs --profile <desktop profile>` 成功，候选门禁未跳过，profile 与 patch 均报告 already wired。安装后 258 个运行文件与仓库候选逐字节一致，版本 `0.9.2`，构建标识 `1c059c8ef97122ea316cbcc37898c26b43906b9c10c331b711cd5bc314ae5546`，创建时间 `2026-12-14T15:58:26.873Z`。
- 正式 profile 649 份文件/链接指纹对比：仅目标插件内 8 份运行文件变化，其外所有文件、配置和链接不变；node_modules 解析仍指向 plugins/bili-context-patch。已安装 dist 再跑 `check-dsh-runtime.mjs` 通过。
- 安装前未发现运行中的 DSH NEXT/插件进程；本轮未启动、停止或重启应用。磁盘安装已核验，不等于真实 Electron 窗口已加载或视觉已验收。未提交、推送、打标签或发布。
- 最终 `check-maintenance.mjs`（61 稳定 ID、53 文档、205 本地链接）、`check-release.mjs` 与 `git diff --check` 通过。三个分工均完成并清理各自目录；本轮宿主提取、安装夹具、probe、日志和指纹临时根已删除，现场未残留本任务检查/模拟服务进程。只清理本任务资源，未处理用户原有服务。

## 未覆盖

真实 Electron 窗口最终视觉、隔离 WebView 实页、真实模型/网关限流与缓存命中、完整 agent loop、长期多会话和真实用户压缩继承未运行。host JSONL 锁使用单进程测试替身，不证明 native flock 的跨进程争用；实际 AgentFactory 使用无模型循环替身。不把模块与 mock I/O 检查当成整机验收，不为验证而擅自启动或重启正式应用。
