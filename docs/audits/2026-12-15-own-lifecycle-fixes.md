# 自有实现生命周期与首次迁移修复（2026-12-15）

## 授权、来源与边界

用户要求修复复查确认的全部自有问题并做好记录。本轮限于仓库修复、候选生成与隔离验证；不再次安装、启动或重启正式 DSH，不提交、推送、打标签或发布。保留此前全部未提交的 0.9.2 工作，版本保持 0.9.2，由 installer 更新构建标识。

固定来源仍为官方 bili npm `0.1.219`（构建 `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`）和 accelerator `2.3.0`（`e8c30af1f2b5cffa6749d032f0f296e17d4e26d0`）；未升级 vendor 基线。真实宿主模块只读取自本机 DSH NEXT ASAR，内核精确为 `0.3.0-rc.1`。模块提取目录与 probe 分开，测试文件/配置/数据库位于系统临时目录。

## 来源核实与修复范围

| 编号 | 条款 | 来源与原故障 | 本轮范围 |
| --- | --- | --- | --- |
| SF-15 | IMG-10a | 自有 SF-14 扩展遗漏：独立 PI 行暂时不可见或关闭，活动 settings 快照缺行即清掉恢复备份 | 区分删除确证与暂缺/disabled，保留原预算备份 |
| SF-16 | IMG-10a | 自有 SF-14 扩展遗漏：另一 writer 启动时删除自己看不到的 root 行备份 | 稳定 writer 归属、活实例 claim 和冷恢复保护 |
| SF-17 | IMG-10a | 自有既有问题：原子 rename 不锁整个读改写，两个 writer 丢不同键的更新 | 全程事务互斥与异常回收，实际 Node worker 回归 |
| SF-18 | W5 | 自有既有问题：多个 shim 按 FIFO 卸载，后一个恢复已经失活的前驱 | 共享 owner/描述符恢复；安装中途失败撤销已装包装 |
| SF-19 | I3 | 自有既有问题：`!!js` 条件只要包含包装包名即被当成跟随行删除 | 只识别历史真实生成式，保留用户附加条件 |
| SF-20 | I3 | 自有既有问题：HMR 只处理 package-moved，module-comparison 仍宣称完成 | 尊重全部重启/待协调结果，运行 entry 生效后才 ready |

固定官方原包已经同时包含客户端 `viaFallback` 解析、`sessionOurs` 归属判断和后端 `fallback` 字段。其错配不是本 fork 新增；fork 的详情 WebView 接入使错误会话显示为另一详情页。本轮不修该上游问题，也不推断官方最新版本已修复。详情见 [SELF-FIXES](../SELF-FIXES.md)。

## 条款核对

本轮运行差异限于自有 `defaults.js` 的 PI 备份、`fork-lineage.js` 的包装生命周期，以及 `profile.js` 的迁移。W5、I3、IMG-10a 按上述边界补永久回归；W6 保持 0.9.2 并重新生成 patchBuild，I2/I5 保留候选门禁与清理。R1、B1–B33、W1–W4/W7–W10、I1/I4、IMG-01–IMG-09/IMG-11–IMG-13（含删除项）及 PCK-01–PCK-05 无行为变化：未改变代理压缩、缓存钥匙、快照/存储、图片处理、DeepSeek 数量预算、UI 或官方精确提示名单。未以本机配置替代默认值。

## 验证与收尾

- 三个分工均完成并清理专属 scratch，没有改正式 profile/App/DB。PI 原有单元 31 项、host 11 项通过，但不覆盖缺口；固定旧实现追加 5 组负向均复现。修后单元 42 项、真实 0.3 host 14 项通过，包含实际 worker 受控读改写、disabled/暂缺、两个真实 host 同 provider/namespace 分 profile、活实例、死亡 claim/锁与保守超时。
- fork 独立单元和实际 0.3 Cordis/controller/data/store/registry/JSONL 检查通过，固定旧 fixture 在两种环境中均复现 FIFO 失效包装和只读 createFromData 安装泄漏。修后任意 owner 卸载、在途销毁、迟到/替换 data、第三方包装与原 descriptor 恢复通过。
- 迁移旧代码动态复现误删用户条件、module-comparison/pending/包装失败误报 ready。修后覆盖三个上游 ID 的 8 类用户表达式（直接/alias），精确历史 follow 删除及标签/注释/别名/幂等；9 类未完成/异常结果保持未 ready、已保存字节和备份不重复，并在定时重试成功后 ready。三个空 restartReason 与合法无关 warnings 的成功对照保留。
- `node scripts/install.mjs --build` 通过，未跳过 smoke；候选版本 0.9.2，构建标识 `7bfad722e9e6228c9fb253db6d40913ebdbed40dbe2d59eaeb130cb404d9767a`，创建时间 `2026-12-15T01:29:05.838Z`。重复构建标识/时间均不变。
- 冻结源码复制到完整临时检出（含 Git 元数据），`check-all.mjs --host --host-modules <只读提取目录> --host-version 0.3.0-rc.1` 的 6 个入口全部通过。runtime 保留原 HMR/坏 configPath 故障注入输出，不把诊断隐藏成无告警运行。
- 原仓库 `check-maintenance.mjs`（61 stable IDs、54 文档、209 本地链接）、`check-release.mjs` 与 `git diff --check` 通过。正式 profile 649 个文件/链接指纹完全不变。
- 完整临时检出的 `check-all.mjs --offline` 23 个入口全部通过；Mock E2E 46 项、零跳过，回环 HTTP 117 / WS 5，candidate children、socket 和夹具均正常清理。没有使用 `--skip-smoke`。
- 本轮没有重新安装正式插件，没有启动、停止或重启 DSH，没有提交、推送、打标签或发布。新构建仅在仓库和临时检出中；正式已安装构建仍为上一轮版本。
- 最终正式 profile 649 个文件/链接指纹零变化；仓库的 260 个运行文件（含 manifest、组合层）与通过门禁的隔离检出逐字节一致。三个分工及共享门禁均终态，未发现本任务 node/proxy/worker 进程残留；专属 scratch 均已删除，共享提取模块、隔离检出、probe、日志和指纹临时根全部删除，只清理本任务资源。

## 未覆盖与已知未修

真实 Electron 页面视觉、跨进程 WebView 竞争、native flock 的跨进程争用、真实模型/网关缓存及长期压力不由模块和 mock 检查证明。PI 未观察过就已消失的 root 记录保守留存；PID 重用、不完整锁、worker 已死但所在进程仍活或不同 OS/PID namespace 共享文件不靠时间强占。预算写入成功后、备份落盘前进程崩溃及断电 fsync 的窗口本轮未消除，不能把原子 rename 称为跨设置/文件的事务原子性。完整 gate 重复挂载及对已存在 preset 追溯改造/卸载恢复需要独立明确所有权需求，不作为本轮六项已确认缺陷。官方 fallback/viaFallback 错配仍未修，不宣称整个包已无问题或可以发布。

## 后续引用（不改写本轮结论）

用户随后单独授权本地修复官方 fallback/viaFallback 错配与会话串页，登记为 W8 / SF-21，见 [会话 fallback 修复审计](2026-12-15-session-fallback-fix.md)。该记录的实现与验证由后续主线程填入；本页「只修自有」范围、当轮 fallback 未修结论及已记录的验证事实保持不变，不能以新授权追溯改写上一轮验收。
