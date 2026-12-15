# 官方 fallback 错配与会话详情串页永久修复（2026-12-15）

## 1. 后续授权与执行边界

用户在上一轮「只修自有」范围之后，已明确授权本地修复官方 fallback/viaFallback 错配与会话详情串页；官方提供等价实现后切换。本项登记为 [SPEC W8](../SPEC.md) / [SELF-FIXES SF-21](../SELF-FIXES.md)，实现理由见 [PATCHES 第 58 节](../PATCHES.md)，永久实现与检查映射见 [MAINTENANCE](../MAINTENANCE.md)。

本轮执行仓库修复、候选生成、永久回归和隔离验证，不安装或重启正式 DSH，不提交、推送、打标签或发布。保留全部既有未提交工作，不恢复、覆盖、暂存隐藏或删除它们。版本仍为 0.9.2；构建结果仅在仓库和临时检出，不代表正式插件已更新。

[上一轮自有生命周期审计](2026-12-15-own-lifecycle-fixes.md) 的来源、授权范围、测试事实及 fallback 未修结论保持为当轮历史事实，只增加本页的后续引用；不得追溯改写那轮未修结论或借用那轮通过结果作为 SF-21 验收。

## 2. 固定来源与已确认根因

| 项目 | 已确认事实 |
| --- | --- |
| 官方 bili 来源 | npm `billion-context@0.1.219`，官方构建 commit `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`；本轮未查询 latest、未升级 vendor，不推断官方最新主线修复状态 |
| 后端 | 固定官方 `handlePluginStatus` 的 latest fallback 返回 `fallback: true` |
| 官方客户端 | parser 只读取 `viaFallback`；官方 `sessionOurs` 也已存在，归属核对依赖 fallback 标记，并非本 fork 新增这两个实现 |
| 故障链路 | 后端 `fallback` 未被 parser 识别，其他 conversation 可绕过既有归属判断；本 fork 的官方完整详情 WebView 接入使同用户其他会话详情可见 |
| 缺反向索引 | 主线程执行真实 route 确认 `conversationIdForSession(latest.id) ?? conversationId` 会把请求 host 写回缺 mapping 的 latest 响应，真实 latest 可属于另一会话；声称同 host 的 fallback 不能作归属证明，已知 host 一概拒绝 fallback，不改后端 wire |
| 本地修复位置 | 主线程在 `scripts/patch-bili-client.mjs` 永久重打/迁移，installer 合并生成最终 `lib/client.js`；不手改 vendor 官方 client 或生成物 |

上述来源与根因以本次已确认的固定产物证据为依据，不把新授权写成已修结果，也不冒称进行了新的官方版本查询。

## 3. 本地实现与不放宽的边界

1. parser 规范化为 `viaFallback = o.fallback === true || o.viaFallback === true`。两种字段只接受布尔 true；缺失、false 或畸形 truthy 值不冒充 true。冲突旗标按 OR 规则解析，不能单独证明会话归属。
2. 主线程核实 latest session 缺 conversation 反向索引时，`resolvedConversationId = conversationIdForSession(latest.id) ?? conversationId` 会回填请求 host-A，实际 latest 可以属于 B。缺反向索引、响应声称同 host 都不能证明 fallback 归属，不改后端 wire。最终 guard 为 `hostSessionId === void 0 || status?.ok === true && status.viaFallback !== true && status.conversationId === hostSessionId`：已知 host 一概拒绝 latest fallback（包括声称同 host），仅有效、非 fallback 且 exact conversation 匹配可显示。缺失/畸形 conversationId 或其他 conversation 一律拒绝，非 fallback 旗标不能取代身份核对。同用户不等于同会话。
3. 无宿主 ID 时保留既有全局 latest，不要求不存在的宿主身份，不取消该入口。
4. `framed` 保留原 origin、liveEmbed、sessionId 与归属条件，并追加有效 status 和 `status.sessionId === sessionId`；失败、无效状态或 sessionId 不匹配不能继续显示陈旧 guest。
5. 会话切换、刷新及晚到响应不得重新挂载旧会话或外来会话详情；失败后的旧 guest 须退场并按既有降级路径展示。
6. 当前无数据、首个模型请求前等待、旧代理提示、完整详情和摘要回退、外部 Web UI 入口均保留。获批 browser lease、每会话 partition、初始 `about:blank#<lease>`、dom-ready 后导航、外链转交、超时/失败/卸载/切换释放及迟到事件拒绝不放宽；不修改 DSH 导航策略或安全边界。

## 4. 永久回归

永久入口为 `scripts/check-upstream-ux.mjs`，调用 `scripts/fixtures/context-session-ownership.mjs`，在最终生成客户端上串联固定官方真实 `handlePluginStatus` route 输出 → 真实 parser → 实际 `contextPanel` 动态渲染，观察 guest 数量、路由与生命周期。不能以单一正则、复制简化 ownership 判定、手造 parser 结果或 already patched 替代真实链路。边界输入可定向注入字段，但必须继续经过真实 parser 和实际 panel。

| 场景 | 必须保留的断言/覆盖 |
| --- | --- |
| 已知 host、foreign conversation | 真实 latest fallback 经 parser 后，guest 数为 0；同用户其他会话也不得显示 |
| 已知 host、同 conversation 非 fallback | 有效、非 fallback、exact conversation 匹配且 sessionId 对应时 guest 数为 1，保留官方当前会话详情 route；不能以一律禁止详情获得负向通过 |
| 已知 host、任意 latest fallback | guest 数为 0，包括声称同 host 的 fallback；追加真实 backend 无 conversation mapping、latest 属于 B 却回填请求 host-A 的负向，不能把反向索引缺失当成证明 |
| fallback 字段形状 | missing、malformed、false、legacy `viaFallback` 与 conflicting flags；规范化按严格布尔 OR；已知 host 的 true fallback 和 foreign 均拒绝，只有非 fallback、exact conversation 匹配的有效状态可显示，不能用 false/缺失旗标替代身份核对 |
| conversation/status 身份 | conversationId 缺失、畸形、不匹配，status 缺失/畸形/ok 非 true，以及 `status.sessionId !== sessionId` 均不得挂载陈旧或外来 guest |
| 无 host | 保留全局 latest 的有效详情路径，不强加 host conversation 匹配；framed 的有效 status/sessionId 要求仍保留 |
| 切换、刷新、晚到与失败 | 先有有效 guest，再切换/刷新；旧响应晚到不得复活旧页面，刷新或请求失败不得保留陈旧 guest，后续合法当前响应可恢复 |
| 原 W8/W10 边界 | 首包等待、当前无数据、旧代理、无 bridge/导航失败摘要回退、外链、lease/inert bootstrap、受限导航、迟到事件及释放用例继续有效 |
| 精确旧实现迁移 | exact old migration：对固定旧实现完整迁移，结果与当前目标产物一致；未知残缺版本不得静默跳过 |
| 幂等与拒绝 | 重复应用后最终产物逐字节一致；partial/duplicate 输入 fail-closed，不能只凭锚点或标记存在放行 |
| 旧行为动态负向 | 固定修前 route/parser/panel 在相同链路确实复现串页；修后正反用例都执行，不能使用没有改变候选的失效替换夹具 |

最终产物和字节幂等门禁保留。旧负向以最终客户端精确反转本轮三个已知改动，固定为修前 parser/ownership/framed；后端执行候选中的完整真实 route 函数，I/O 与状态依赖为隔离替身，客户端执行真实 parser、真实 contextPanel 与受控 hooks/fetch，不把简化判断或假网络响应当真实应用验收。

## 5. 官方等价替代条件

- 固定官方版本和完整 commit/build 来源，记录原始官方实现及其输入、身份和降级边界，不跟随漂移的 latest。
- 去掉 SF-21 本地块之后，对最终产物运行同等真实 route → parser → contextPanel 动态正反检查，并通过最终产物与幂等门禁；不能只验证官方 anchor 能被定位或版本号更高。
- 正向非 fallback 当前会话/无 host latest 与负向已知 host 的任意 fallback（含缺反向索引回填同 host）、foreign/坏字段/失败/晚到均须等价，原等待/无数据/旧代理/外链/lease 拒绝条件不放宽。
- 证据齐全后切换官方实现并更新维护来源，保留 W8、SF-21 编号、来源记录和 test 映射，不删除故障回归。版本变化、anchor 漂移或 already patched 不构成等价证据。

## 6. 验证与收尾

| 验证项 | 实际命令、证据与结果 |
| --- | --- |
| 实现与最终产物 | `node scripts/install.mjs --build` 通过，未使用 `--skip-smoke`；从固定 vendor 的干净 client 重打并合并生成 `lib/client.js`。0.9.2 的 patchBuild 为 `6e3d573ad438803259a1d2886096681b22a99b9af0d1d005f844a0e0697b42f9`，createdAt 为 `2026-12-15T02:32:29.409Z`；重复构建 ID/时间均不变 |
| 真实 route → parser → contextPanel 动态正反 | `node scripts/check-upstream-ux.mjs` 通过；永久 fixture 的 23 类状态全部通过，真实 backend 有/无反向索引两种 latest 均拒绝，非 fallback 当前会话与无 host 全局 latest 保持正向 guest/URL/workspace/摘要回退 |
| 切换/刷新晚到/失败和原 W8/W10 边界 | 当前有效 guest → session state 错配 → 恢复；切换立即隐藏旧页，旧轮询晚到和外来回退不得复活；刷新合法响应恢复（保留 URL 编码），HTTP 失败退场，卸载晚到不恢复且 timer 清零。原共享设置 panel 与 lease 申请/导航/失败/释放回归全部通过 |
| exact old migration / 幂等 / partial / duplicate fail-closed | 精确修前三个 anchor 整体迁移到最终 client，逐字节一致；新 client 重复应用不变；每个 anchor 的局部反转、缺失、变形与重复分别拒绝，不凭 already patched 放行 |
| 固定旧行为动态负向 | 同一真实 backend → 修前 parser → 实际旧 panel，host-A 在有/无反向索引的两种回退均产生 `#/session/proxy-session-B` 的 guest；修后均为 0，不是仅静态归属正则通过 |
| 六个真实宿主模块入口 | 完整候选复制到含 Git 元数据的临时检出，以隔离 HOME/XDG/TMP/DSH/provider 环境及回环网络 guard，`node scripts/check-all.mjs --host --host-modules <只读提取的 node_modules> --host-version 0.3.0-rc.1` 全部 6 个入口通过。首次提取目标未命名为 node_modules，前三入口后 fork-host 因 zod 解析失败；恢复真实依赖目录布局后全量重跑通过。不是插件缺陷，也未把失败算通过；runtime 故障注入诊断仍保留 |
| 完整离线门禁 | 完整冻结候选 `node scripts/check-all.mjs --offline` 的 23 个入口全部通过；Mock E2E 46 项，skipped=0，回环 gateway HTTP=117 / WS=5，candidate children 退出、socket 关闭、夹具清理。全量使用当时 20 类状态的 fixture；随后追加 null/缺失或非布尔 ok、session state 错配以及无索引旧负向，在相同隔离检出复跑最终 23 类 `check-upstream-ux.mjs` 通过，并复跑完整 `check-wrapper.mjs` 验证合并/安装候选；不是声称全量日志已包含后加断言 |
| 文档与发布元数据 | 原仓库 `node scripts/check-maintenance.mjs`（61 stable IDs、55 文档、222 本地链接）、`node scripts/check-release.mjs`（0.9.2）和 `git diff --check` 通过；最终记录补记后复核同样通过 |
| 正式环境与资源 | 正式 desktop profile 的 649 个文件/链接最终指纹仍逐字节一致；正式插件仍是先前 `1c059c8ef97122ea316cbcc37898c26b43906b9c10c331b711cd5bc314ae5546` 构建。仓库 260 个运行文件/链接与通过检查的隔离候选逐字节一致，56 个脚本/fixture 也一致。全部分工与检查终态，未发现本轮 node/proxy/worker 进程残留；删除本轮临时根（提取模块、完整检出、环境、probe、日志与指纹），不清用户原有资源。没有安装/启动/重启 DSH，没有提交/推送/打标签/发布 |

宿主 ASAR 的 node_modules 只读提取到本轮新空临时目录，共 43,603 文件、742,614,267 字节，脚本与提取内容分离，实际 @deepseek-ai/dsh 为 0.3.0-rc.1。host 无非回环连接记录；offline 的宿主目录检查触发 7 次 `models.dev` 目录查询尝试，全部被本轮 socket guard 拒绝，检查仍通过，不称「没有网络尝试」或真实在线服务验证。

本轮运行差异限于 W8 / SF-21 客户端 parser、ownership 与 framed；后端 wire、vendor 基线、代理压缩、缓存钥匙、图片预算、PI 备份、fork、profile 迁移及精确兼容名单不改。此前未提交修复全部保留。R1、B1–B33、W1–W7/W9/W10、I1–I5、IMG 与 PCK 无新增行为变化；W6 保持 0.9.2 重新生成构建标识，I2/I5 的隔离门禁与清理继续执行。

## 7. 未完整验收与后续收尾要求

真实 Electron UI、用户实际跨进程 WebView 行为、长期运行/压力和断电恢复尚未完整验收；仓库或隔离测试不得冒充真实模型、真实网关或正式应用验收。保持版本 0.9.2，不因 SF-21 文档或局部检查宣称整包无缺陷、可发布或已装机。

主线程只清理本任务自启的进程、服务、临时检出、probe、日志与测试数据，确保取得终态，不接管或终止用户既有资源。测试临时资源放系统临时目录；本次不另建 scratch 文档，也不以新的临时报告替代本永久审计。

## 8. 后续授权：本地 DSH 安装（2026-12-15）

用户随后明确要求先安装到本地 DSH，供他们自行测试；这是修复轮之后的新授权，不追溯改写上文「修复轮未安装」的事实。执行 `node scripts/install.mjs --profile /Users/senno/.dsh/profiles/desktop`，来源显式核对为当前仓库固定 vendor，未跳过 smoke；预检与正式安装均显示 profile / profile patch already wired，无需配置迁移。

- 已安装 `bili-context-patch@0.9.2`，patchBuild 为 `6e3d573ad438803259a1d2886096681b22a99b9af0d1d005f844a0e0697b42f9`，createdAt 为 `2026-12-15T02:32:29.409Z`；包含 SF-15–SF-20 自有生命周期修复及 SF-21。本地安装位置为 `~/.dsh/profiles/desktop/plugins/bili-context-patch`。
- 实际安装的 258 个运行文件与候选逐字节一致；manifest 去掉 installer 添加的 `meta.upstream` / `patchRepo` 后与仓库完全一致。`node_modules/bili-context-patch` 保持指向 `../plugins/bili-context-patch`。
- profile 的 `package.json`、`cordis.yml`、`cordis.patch.yml` SHA-256 前后不变，保留全部已有配置。初次安装核验将 `lib/client.template.js` 误纳入 runtime 范围而失败；该文件仅是构建输入，installer 正常不复制。按实际安装清单重新核验通过，不把此前核验失败隐瞒为安装失败或通过。
- 对已安装的 client/native 文件运行 `check-upstream-ux.mjs` 通过，23 类会话状态、旧负向、迁移/幂等和 lease 回归通过；只执行提取函数和隔离替身，不运行正式应用、模型或会话数据库。
- 没有启动、停止或重启 DSH/既有代理，没有提交、推送、打标签或发布。磁盘部署不证明运行中的宿主已重载；用户测试前按 DSH 提示重载插件或自行重启 DSH，新代码才可得到完整生效验证。
- 安装脚本及安装核验均终态；清理本次临时安装根、临时旧 runtime 副本、probe、日志和检查夹具，仅保留正式安装文件，不接管用户原有进程。
