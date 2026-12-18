# 2026-12-17：压缩适配误报与时间戳存储差异

## 范围与来源

用户授权修复正常使用时的压缩误报，并排查同会话其他问题。当前分支 `fix/pi-image-offload-0.9.3` 有既存的图片批次与 HMR 修改，本轮保留它们，只追加 SF-28 / SF-29 及对应规范、维护映射、回归与候选生成。没有升级 bili/accelerator，也没有提交、推送或发布。

固定来源是包装包 0.9.3、bili npm `0.1.219` / commit `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`。本机正在运行的版本、磁盘版本与该来源一致。官方同族报告见 [issue #5786](https://github.com/ranxianglei/billion-context/issues/5786)；它用于确认机制，不作为本候选已验证或官方最新主线已修复的证据。

代码修复阶段最终生成 0.9.3 候选，`patchBuild.id=aa18ef607ce9cb5274cf59132cf408a785b1fab26c0f8c2203214c9ce3fd4ce8`，`createdAt=2026-12-17T04:03:43.365Z`。保留既存功能分支；该阶段没有安装，后续用户明确授权后的装机结果见下节。

## 只读事故证据

2026-12-17 的会话尾号 `…a8500160`：

- 冲突账本仅有 20 条 `id-churn-adoption`，`activeConfirmed=0`。最新事件为 `961/1995` 入站消息携带旧引用，`0 unmatched`；完整详情明确 `not a client rewrite — no compaction boundary`。
- 已安装横幅函数对该账本返回 `signalN=20`、`landed=true`、`showHints=true`，与实际“未确认压缩相关信号”横幅及关闭自动压缩/开新会话建议一致。
- 运行状态报告 `verifyDrift=70`、1 个漂移会话和 1 个副本冻结会话；完整性检查通过、`ingestFailures=0`，没有由这些数据证明消息丢失。
- 当前日志中该会话的存储差异明确为 `lastMessages` 的 `ts`，随后多次 `path=full` 保存耗时 509–866 ms。
- 只读 SQLite 查询：该会话 3141 条消息行均有非空 `ts`，其中 1995 条未退役；报告的首尾巴行以及后两行均已保存时间。因此不是列未落盘，而是读取时遗漏。

只读取了相关状态接口、日志和指定会话的列/指针；没有清账本、修改用户配置、重置会话、改写数据库或停止原有进程。正文与凭据没有复制进本仓库。

## 根因与修复

### SF-28 / B32：适配记录被算作历史改写

横幅以 `events - pluginN - confirmedNativeN - handledNativeN` 计算未确认信号。`id-churn-adoption` 没有从残差中排除，虽然事件本身已经表示完整重锚、没有压缩边界。此前 B32 本地补丁只纠正 `formatConflictSection` 的建议，头部仍说“外部改写”，也没有改 Web 横幅分类。

`scripts/patch-conflict-adaptation.mjs` 同时修改最终横幅和诊断函数：两类已处理适配计入静默分类；纯适配标题为 `COMPRESSION ADAPTATIONS`，说明已恢复、无需处置；混有真实改写、孤块清理、确认原生或第三方压缩时保留相应告警。事件记录、7 天窗口、账本上限和关闭/重启行为没有改变。

### SF-29 / I1、B7：独立时间戳列没有进入校验

`serializeForStore` 故意将 `ts` 从正文哈希中去掉，`planIngest` 另传 `ts` 列；`getMessages` 已读回列。然而 `BatchedViewVerification.addMessages` 仅 `JSON.parse(content)`，导致抽样持续比较失败。漂移标记使后续保存跳过增量路径，每 20 轮抽样再次失败，三次后冻结 JSON envelope 写入。

`scripts/patch-storage-timestamps.mjs` 在校验读取器恢复有限的列值，包含 0；无效/缺失列不造时间，旧正文里已有的时间仍保留。输入没有时间戳时，上游写入器已经会保存首见时间；校验只把这类输入缺省值对齐到已有列，避免无时间戳输入产生新误报。已提供的时间戳继续遵循上游 digest 的既有数值归一化，0 → 1 这类真实 digest 差异仍检出，不声称毫秒差异逐一比较。保持正文哈希、schema、writer 策略、正文差异校验和冻结保护。正式 `LegacyViewBuilder` 不改，显示时间仍由既有 `tsStamps` 与可见性证明恢复，不能让存储首见时间冒充原始时钟。补丁整体迁移，残缺或未知锚点拒绝；也识别并撤回本轮较早候选对正式恢复读取器的修改。干净样本沿上游现有路径解除漂移与冻结，不手工清状态。

修复前独立 SQLite 验证：列正确保存，但 `matches=false`，唯一诊断为 `lastMessages / fields: ts`；连续 50 次保存产生 3 次抽样漂移、0 次增量保存，并冻结 1 个副本。该复现没有使用真实模型、用户数据库或 GUI。

## 验证

| 检查 | 结果 |
| --- | --- |
| 内存中对最终函数应用补丁，纯适配/混合/迁移回归 | 19 项通过 |
| 修复前真实隔离 SQLite 动态对照 | 已复现唯一 ts 差异、3 次漂移、0 次增量、1 个冻结 |
| 最终候选构建 `node scripts/install.mjs --build` | 通过；保留候选检查，没有 `--skip-smoke` |
| `node scripts/check-upstream-ux.mjs` | 通过；含 19 项适配展示/混合信号/迁移回归，最终候选再次由完整门禁执行 |
| `node scripts/check-storage.mjs` | 45 项通过，其中 22 项时间戳/冷加载/续轮/迁移回归；最终候选再次由完整门禁执行 |
| `node scripts/check-all.mjs --offline` | 24 个入口全部通过；mock E2E 46 项通过、0 跳过，117 次 HTTP / 5 次 WS 本地网关交互 |
| 补丁重复应用 / 文件字节一致 | 在隔离 dist 副本执行完整 patcher；52 个文件逐字节一致，副本在 `finally` 清理 |
| 最终产物范围核对 | 存储 chunk 仅改变校验器 3 处表达式，正式恢复读取器与其余存储代码逐字节保留；最终 severity/diagnostics 与固定旧版精确迁移一致 |
| `git diff --check` | 通过 |

永久用例接入既有 `check-upstream-ux.mjs` 与 `check-storage.mjs`，它们本就在 installer 候选检查与完整 offline 门禁中；没有增加绕过项。存储回归执行真实 SQLite、冷重开、实际盖戳节点、独立列与正文哈希、50 轮有时间戳追加、25 轮无时间戳追加、历史冻结解除和真实 digest/正文变化的负向检查。第一次候选构建因用例误以为写入器会留下空时间戳而失败，随后核对现有首见时间策略并补齐兼容与负向回归；最终又按 B7 收窄到校验读取器，保持显示时间证明。没有放宽既定拒绝条件或绕过检查。

最终 50 轮场景的 3 次抽样全部一致，历史漂移和冻结标记清除，后续恢复增量；25 轮无时间戳场景的 2 次抽样也全部一致，冷加载后开启盖戳节点仍不显示存储首见时间。真实 0 → 1 时间戳差异、带时间戳和无时间戳的正文改动仍被拒绝。

## 条款核对与边界

B32 的展示分类、I1 的读取一致性及 B7 的时间保留受影响，按相应用例验证；B28 的正文完整性没有放宽，真实差异继续检出。R1、B1–B31（除 B7）、B33、W1–W10、I2–I5、IMG-01–IMG-13 与 PCK-01–PCK-05 没有新增行为变化：本轮没有修改请求压缩、fold/引用决策、模型工具、图片预算、身份、缓存钥匙、宿主支持范围或用户设置默认。既存工作树的图片/HMR 行为由完整门禁一并检查。

代码修复阶段未运行显式 host 模块门禁或真实 DSH/模型/外部网关验收；完整 offline 中的 host unit 与 mock 元数据不替代它们，也没有把本机旧运行进程当成新候选生效证据。该阶段所有隔离文件、数据库与导入副本由各入口的 `finally` 清理，命令与模拟服务已退出，未停止原有用户插件进程。额外的全文件字符 diff 查看器因开销过高主动终止，改用函数级范围核对并通过，不把这次辅助终止记作门禁通过。

## 2026-12-17：后续授权安装与运行验收

用户随后明确要求“安装到我的 dsh”。现场确认 DSH NEXT 和 bili 代理均未运行，desktop profile 已接入包装包，安装 dry-run 对 profile manifest 与 patch 均报告 `already wired`。临时备份旧插件及三个 profile 文件后，执行现有安装入口：

```sh
node scripts/install.mjs --profile ~/.dsh/profiles/desktop
```

安装器候选检查全部通过，没有跳过 smoke；已安装包装包为 `0.9.3 / aa18ef60`，旧构建为 `f9165d68`。安装后 16 个关键运行文件与验证过的仓库候选逐字节一致；profile 的 `package.json`、`cordis.yml`、`cordis.patch.yml` SHA-256 与安装前相同。未手工改写会话库或配置。

启动原本关闭的 DSH NEXT `2.0.29-next`，其 desktop worker 加载新插件并看护代理。实际启动于 `2026-12-17T04:16:33.288Z`（北京时间 12:16:33）：

- 应用 PID `66830`、desktop worker PID `66860`、代理 PID `66866`，端口 `18806`，lane 为 `dsh`；代理父进程链回到 DSH NEXT，未留独立手工启动的代理。
- `/__bili/health` 返回 `ok=true`，看护已启用；`/__bili/status` 为 `stale=false`、SQLite `full`、`degraded=false`，完整性正常、初始 `ingestFailures=0`、`sidecarLastError=null`。
- 从实际运行的 `/__bili/` 页面提取分类函数执行用户账本形状：20 条 `id-churn-adoption` 得到 `signalN=0 / landed=false / showHints=false`；混入 1 条真实 `unannounced-rewrite` 得到 `signalN=1 / landed=true / showHints=true`。页面横幅实际使用该 `landed` 判定。
- 原会话尾号 `…a8500160` 仍在 SQLite；只读查询为 3141 条消息、1995 条活动消息、3141 个非空时间戳，与安装前一致。
- 新进程初始冲突账本和漂移计数均为 0，属于进程重新初始化；未调用清除冲突记录接口，不把这个初始值当作旧长会话已经完成新一轮存储校验的证明。

本次完成真实应用启动、插件安装来源、代理健康与运行页面函数验收，没有主动发送真实模型请求，也没有做完整 UI 视觉验收或新增精确 host 模块门禁。长会话下一次真实请求的增量收敛仍应按后续日志观察；既有隔离续轮回归已经通过。

成功验收后删除本次临时回滚副本；安装器的候选目录、检查子进程与模拟端口均已清理。按用户要求保留 DSH NEXT 和其看护的代理运行，日志位于默认状态目录的 `billion-context/bili.log`；退出 DSH NEXT 可停止其看护与代理。源代码工作树仍未提交、推送或发布。
