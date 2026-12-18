# 默认设置与 PI 预算恢复的 HMR 事务冲突

日期：2026-12-17。用户授权继续排查并修复压缩和图片预算默认设置写入的事务冲突。工作区已有 0.9.3 图片批次修改，本轮在该工作分支上保留并追加修复，不引入新的上游来源。

## 现场证据与根因

本机 DSH NEXT 的真实内核为 `@deepseek-ai/dsh@0.3.0-rc.1`。北京时间 2026-12-16 23:54:24.419，日志首次记录压缩默认写入报 `HMR transactions cannot be nested`；同秒 24.672，`llm-pi-ai providers.nim` 图片预算报同一错误。其后还有重复压缩默认告警。此类错误没有 `SETTINGS_CONFLICT` code，既有版本重试无法修复。

2026-12-17 00:24 的只读核验：当前 `nim.enabled=true`，渠道 encoding 尚未显式填写；PI `nim` 的全部五项预算均未填写，全局图片配置保留 20 / 15。回执环中从 12 月 16 日 23:55 开始、目标匹配指定 IP 的 35 条请求，16 条 `encoding=none`、19 条 br；br 首条为 12 月 17 日 00:05:26，最近一条为 00:20:48，603730 → 176978 bytes，另有 319369 → 101331 bytes 的 br 回执。部分未压缩请求低于 1024 bytes 的默认阈值，不能将全部 16 条归因于写入失败。该观察证明当时压缩路径可用，不能归因到尚未安装的修复，也不能确定此前是否有显式关闭。

宿主真实链路为 `SettingsForms.mutate/write → ConfigEditor.edit/exclusive → HMR.runExclusive`。HMR 的 `executing` 是 AsyncLocalStorage，`runExclusive` 在已有 truthy store 时立即拒绝。插件启用或 HMR 内发出的事件会把该 store 传播到 ready Promise 和微任务；包装包的默认 flush 虽然稍后才执行，仍携带旧事务标记。两个默认写入都会在取得文件锁之前被拒绝。

`installProfileMerge` 已有退出继承标记再入队的处理，但两个 defaults 的排队没有对应处理。此前 runtime/image-budget-host 的配置编辑替身直接更新 Loader，没有执行真实 HMR 独占写入，门禁通过未覆盖此边界。

第一轮本机安装触发真实重载，北京时间 2026-12-17 00:35:31.212，旧实例还报 `could not restore the PI image budget: HMR transactions cannot be nested`。这里不是已结束事务的残留标记：HMR 正在等待插件卸载，卸载又另开 Settings 事务。只退出异步标记后 await 写入仍会互相等待；卸载等待尚未提交的默认写入也有同一问题。

恢复修复版再次进行真实模块重载，01:00:12.410 没有嵌套错误，却报图片预算备份锁等待超时。新旧 ESM 实例在同一进程各自尝试文件锁，旧写入超过两秒时新实例会提前放弃，claim 和恢复记录不能可靠保留。此后配置仍为 20 / 15，但没有可用磁盘备份，不能据此宣称恢复链路已经验收。

## 最小修复与永久回归

`lib/defaults.js` 增加共享微任务排队函数：在可选 `hmr.executing.exit` 内创建独立默认写入任务，两个 flush 共用它。实际 Settings、ConfigEditor 队列、文件锁、版本号与真正嵌套事务拒绝均保留。渠道匹配、默认 auto/br、显式 false/gzip/null/表达式和 PI 五项数值不变。旧宿主缺少接口时按原方式排队。

PI 预算在 HMR 事务内卸载时，先关闭 watcher 和新任务，交还正在等待该卸载钩子的事务，再在独立后续任务中等待在途写入、读取原备份并恢复。正常卸载仍等待恢复完成；锁、用户后改、其他进程记录及新实例 claim 保护保持，不新增定时器。恢复先等待在途写入完成并记录备份，避免晚提交的预算无人认领。

完整备份事务在文件锁之前按规范路径进入同进程共享队列，新旧 ESM 实例使用同一队列，最后一个任务完成时清理。其他进程仍采用原两秒文件锁、有界异步回退和存活 PID / 接管证明；没有放宽跨进程锁保护。

新增 `check-settings-hmr-host.mjs`，执行提取自本机 ASAR 的真实 HMR 队列方法、ConfigEditor 独占写入、SettingsForms、Cordis/Loader、LlmRuntime、PI schema/provider 与 accelerator schema。没有启动 HMR watcher；完整 profile composition 和临时 JSON 持久化是隔离替身，不访问用户 profile、数据库、凭据或真实模型。

保存修复前的 defaults 后执行 `--defaults <保存副本> --expect-regressed`，同一初始化时序须复现压缩与 `nim` 图片预算两项嵌套错误，且实际 writer 尚未执行。保存仅修排队的中间版本，再以 `--expect-restore-regressed` 验证真实 HMR 卸载恢复报错、预算和备份仍在。两项负向对照均不修改用户运行环境。

最终实现的十项回归验证首次启用落盘、用户显式 false/gzip 与一轮真实版本冲突、活配置选 br、所有已配置 dict/root 的五项预算、HMR 事件新增渠道、用户后续关闭保留、真正嵌套仍拒绝、正常卸载、HMR 卸载、在途写入及实例交接。新增不同 ESM 实例共享路径的慢写入场景，延迟超过两秒，验证不提前超时、保留新 claim、末实例恢复全部原字段和共享队列清理。保存仅修恢复的中间版本，以 `--expect-lock-regressed` 复现新模块的两秒锁超时。等待条件核对实际提交计数和备份/锁清理，不能用晚提交前暂时缺少预算值误判恢复成功。

该入口纳入显式 `0.3.0-rc.1` 的完整 host 门禁及既有 CI，现为 8 个宿主入口；旧 alpha.4 仍为 3 个，完整 offline 仍为 24 个。SPEC I4 / IMG-10a、维护映射、SELF-FIXES SF-27 和 Unreleased 同步记录。

## 验证与交付边界

在包含共享队列的最终生成物上完成下列检查，全部通过。Node 为 `v24.22.3`。本机 rc.1 模块只读提取自实际应用的 ASAR，不修改应用；旧宿主精确安装在本轮临时目录，实际 Cordis 解析为 `4.2.1`，不改写过去审计的 `4.2.0` 结果。

| 命令 | 实际结果 |
| --- | --- |
| `node scripts/install.mjs --build` | 完整候选通过，版本保持 0.9.3 |
| `node scripts/check-all.mjs --offline` | 24 个入口通过；图片预算 68 项，mock E2E 46 项、skipped=0、HTTP=117 / WS=5 |
| `node scripts/check-all.mjs --host --host-modules <本机 ASAR 模块> --host-version 0.3.0-rc.1` | 8 个入口通过；新 HMR 回归 10 项、既有图片预算 host 14 项、图片批次 host 7 项 |
| `node scripts/check-all.mjs --host --host-modules <隔离 npm 模块> --host-version 0.2.3-alpha.4` | 3 个入口通过，图片批次 host 7 项 |
| `node scripts/check-settings-hmr-host.mjs --host-modules <本机 ASAR 模块> --defaults <修前副本> --expect-regressed` | 1 项负向对照通过，同时复现两项默认写入错误 |
| `node scripts/check-settings-hmr-host.mjs --host-modules <本机 ASAR 模块> --defaults <仅修排队的副本> --expect-restore-regressed` | 7 项通过，最后一项复现 HMR 卸载恢复失败 |
| `node scripts/check-settings-hmr-host.mjs --host-modules <本机 ASAR 模块> --defaults <仅修恢复的副本> --expect-lock-regressed` | 10 项通过，最后一项复现不同 ESM 实例的备份锁超时 |

最终 offline 首次运行及单独安装器复核均在 45 秒总时限处超时，当时最后完成到候选编码自检；不是断言失败。完整候选构建实测为 43.4 秒，还需复制和迁移。安装器非 Windows 总时限改为 90 秒，Windows 保持 120 秒，所有自检、分项时限和外层门禁保留；随后完整 offline 24 个入口通过，没有跳过检查。文档门禁通过（61 个稳定条款、57 份文档、250 个本地链接），`git diff --check` 通过。整包门禁保留原有并行、备份/锁、用户后改、fork 与请求压缩回归，mock 子进程、端口和隔离文件均由检查清理。

本轮保留现有 0.9.3 版本，通过构建内容标识交付同版修复。最终 `patchBuild.id=f9165d689392d551d4b1f99d7d60bba6e641dc58f7e723d67e3e1cbce887bd91`，`createdAt=2026-12-16T17:10:01.984Z`（北京时间 12 月 17 日 01:10:01）。01:21 起执行 `node scripts/install.mjs --profile <当前 desktop profile>`，完整候选自检及安装通过；随包 259 个文件与候选逐字节相同，manifest 只增加 installer 记录的来源字段，profile 的 node_modules 解析到当前插件目录。

第一轮更新已由应用自身热更新，没有手动重启应用；`nim.enabled=true` 自动补齐 `encoding=auto`，PI 五项预算落盘为 `20 / 15 / 153600 / 1440000 / 3670016`，沿用用户全局 20 / 15。最终安装保持原有设置。配置输入未变化时安装本身不会触发重组，因此使用正常 profile HMR 另验实际运行路径。

在宿主文件锁内，只临时移除本轮自动补入、原先未填写的六个字段（`nim.encoding` 和 PI 五项预算），保留 `nim.enabled=true`、其他全部设置和全局 20 / 15。01:23 的首次切换仍遇到一次旧实例备份锁超时；当前实例在 01:25 再次由真实 HMR 回填全部字段，最终配置解析值与移除前完全一致。01:26 核验：四条已配置 PI 路由的备份已持久化，`nim` 五项记录均为 `hadValue=false`、applied 为上述数值，当前 profile 只有一个 claim、PID 为原宿主；备份锁已释放。没有手工构造恢复记录。

01:28 保持模块代码字节和配置值不变，通过更新已安装 defaults 的 mtime 与临时 YAML 注释触发另一代模块交接。01:31 核验仍有四条 PI 恢复记录和一个活动 claim，预算完整、锁已释放；这次交接及其后没有新的事务错误、备份锁超时或模块替换待重启诊断。重复日志按其最后发生时间核对，不能把旧告警刷新时间当成新错误。临时注释已移除，配置恢复到加入注释前的原始字节，安装文件仍与候选一致。应用、宿主和代理 PID 均保持原值，没有手动重启。

未提交、推送或发布，没有运行 GitHub Actions。截止最终安装后的回执读取，没有新的真实模型请求；原有 br 回执不作为本次安装后的请求证明，未主动调用真实模型，也不宣称缓存命中率或延迟改善。

收尾已清理本轮临时提取的宿主模块、隔离 npm 安装、负向副本、私有配置快照和测试日志，以及两次超时安装器遗留的两个暂存目录和一份本轮 npm 日志；没有本轮遗留进程。本机原运行应用及其代理保持，实际 PI 恢复备份属于插件运行数据，随活动实例继续维护。

受影响条款为 I4 与 IMG-10a 的后台默认写入，W1 / I3 的服务就绪门控保持。其他 B/W/I/IMG 的规则、上游来源和 vendor 算法均未改；R1 与 PCK-01–PCK-05 保留，随完整门禁检查。既有图片批次、备份归属/锁/恢复、fork、完整性和请求压缩回归继续保留。
