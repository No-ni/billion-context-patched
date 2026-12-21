# 相对上游的实现细节与历史

独立修改和既定行为的唯一清单是 [SPEC.md](SPEC.md)；实现映射、完整来源提交、覆盖范围与升级流程见 [MAINTENANCE.md](MAINTENANCE.md)。下文包含历史方案；各节的旧假设和测量不能替代当前实现，第 16、17 节的复用条件以第 18 节为准。

文中的代码路径与命令均相对于仓库根目录。用户说明见 [USAGE.md](USAGE.md)，版本摘要见 [CHANGELOG.md](../CHANGELOG.md)。

- 上游：<https://github.com/ranxianglei/billion-context>（MIT，Copyright (c) 2026 ranxianglei）
- 当前固定基线：上游 npm manifest 0.1.219，官方构建提交 `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`；此前 0.1.213 / kernel 0.0.196 的整合记录保留在历史章节，当前来源细节见 [维护清单](MAINTENANCE.md#1-两个来源分别锁定) 与 [0.1.219 基线审计](audits/2026-12-12-upstream-0.1.219.md)。
- 我们的改动不是一份 diff：bili 构建上的二十六组补丁由 `scripts/patch-bili-build.mjs`（B20 在 `scripts/patch-bili-client.mjs`）按锚点重打（第 0.2 节），其余改动都在我们自己的文件里（第 0.1 节）

项目需求及验收以 [SPEC.md](SPEC.md) 为准。当前维护分为 bili 构建 B1–B33、包装包 W1–W10、安装与运维 I1–I5 三组，见 MAINTENANCE；第 0 节保留实现索引。

## 0. 一页看完（改了什么、下次怎么核对）

这一节只做索引和纪律：相对上游改了什么、每处在哪、合并上游时按什么顺序核对。细节在后面各节。

### 0.1 四层改动

| 层 | 文件 | 改了什么 | 上游升级时怎么重打 |
| --- | --- | --- | --- |
| 包装包（我们自己的代码） | `lib/index.js`、`lib/fork-lineage.js`、`lib/client.template.js`、`package.json` | 一个 Loader 条目里挂 bili、压缩闸门、加速器；把两个客户端 bundle 的工厂体合成一个 `id`；fork 时补父会话血缘；`/api/bili-context-patch/version` 的版本与更新接口；组合层静态 disabled 行与启动时 guard 关掉上游条目 | 与上游无关，不用重打 |
| 组合层 | `dsh.bundle.patch.yml`（生成物） | 只保留自己那条 `insert`，其余是 bili 原有的层：`compaction-basic auto: false`、四个 preset 注入 `biliBasicCompactionPolicy`、`llm-deepseek`/`llm-deepseek-account` 的 retry 策略（含 `MALFORMED_RESPONSE`）；两个上游 insert 行删掉 | `install.mjs` 重跑一次即按新层重新生成 |
| bili 构建产物 | `vendor/billion-context/dist/index.js` | 二十组文本补丁（0.2 的表；B20 改的是客户端 bundle `lib/client.js`） | `node scripts/patch-bili-build.mjs`，锚点对不上会报错退出 |
| 安装期 | `scripts/install.mjs`、`scripts/check-views.mjs`、`scripts/check-image-card.mjs`、`scripts/smoke.mjs`、`scripts/restart.mjs` | 取源顺序、构建校验与冒烟（视图 → 图像卡 → 请求体压缩）、客户端 bundle 合成、profile 改写（dependencies / bundles / 渠道开关）、`--build` 产物生成 | 与上游无关；上游客户端 bundle 封装格式变了会直接报错退出 |

当前仍保留指定中转主机渠道的压缩缺省值规则（仅补缺失键）。`promptCache.routing=enabled` 默认值已在 0.5.4 恢复并纳入第 11 组补丁，见第 7、19 节；显式配置优先。

### 0.2 我们对 bili 构建的二十六组补丁

代理补丁由 `scripts/patch-bili-build.mjs` 按顺序重打；B20 在 client 补丁器，native 的 WS 头在 agent 补丁器。新插入位置要求唯一命中，步骤 6/7 缺锚点已改为失败；helper 标记不能代替源一致性和最终行为检查。下表的旧锚点是历史定位，0.6.8 对新上游的实际锚点及相邻发送路径以脚本和第 28 节为准。

| # | 做什么 | 锚点（上游原文） | 开关 / 落点 | 细节 |
| --- | --- | --- | --- | --- |
| 1 | 出站请求体压缩（gzip/br）、`x-accel-compress` 指令、回执环、`GET /__bili/encode-stats` | `async function fetchWithTimeout(`、`checkOutboundBody(opts.body);`、`return sendWebLogs(res,req);` | 整块代码在 `patches/outbound-encoding.block.js`；算法开关 `~/.local/state/billion-context/upstream-encoding` 或配置 | 第 1–4、10 节 |
| 2 | 插件道（dsh 原生全量重发）也走服务端快照渲染 | `if(deps.pluginMode)return clientMsgs;`、`function maybeSnapshotView(session,clientMsgs,deps){` | 标记文件 `~/.config/billion-context/plugin-lane-snapshot.on`，或 `BILI_PLUGIN_SNAPSHOT=1` | 第 13 节 |
| 3 | fork 子会话首轮借用父会话的记录 | `function loadTranscriptBase(session){` … `function assembleView(rows,blockSeeds,coveredSeqUnion,d,tailMsgs){` | 无条件；父记录不可用时退回 `transcript-empty` | 第 14 节 |
| 4 | fork 子会话首轮直接复用父会话上一轮的渲染结果 | `function maybeSnapshotView(session,clientMsgs,deps){`、`if(!live&&!shadow)return clientMsgs;`、`noteRender(session,deps);return r.view}` | 一次有效，成功后置 `session.metadata.__biliForkPinned` | 第 16 节 |
| 5 | 出站请求体落盘（只用于诊断） | `function __biliEncodeOutbound(opts,url){` | 标记文件 `~/.local/state/billion-context/body-dump.on`，目录 `…/body-dump/` | 第 16 节 |
| 6 | fork 子会话沿用父会话的 `prompt_cache_key` | `if(pckDecision==="stamp"){rebuilt.prompt_cache_key=session.id}` | 进程内 `__biliPckChain` 记录每个会话最后盖的钥匙 | 第 16 节 |
| 7 | fork 子会话沿用父会话的消息时刻 | `child.state.nextRunId=parent.state.nextRunId;` | 只在 fork 那一刻抄一次，之后新消息照常打时间 | 第 16 节 |
| 8 | 存储退化时复用本会话上一轮画面 | `legacyFor` | 插件道；0.5.3 增加完整前缀和摘要有效性校验 | 第 17、18 节 |
| 9 | 最新块缺行时保留其原文 | `blockSeqs.size===0` | 0.5.3 要求所有覆盖消息都在实际尾部 | 第 17、18 节 |
| 10 | 完整前缀、摘要有效性和跳过块覆盖校验 | `buildView`、`buildAnchoredView`、pin helpers | `patches/view-safety.block.js`；普通与增量两条路径都检查 | 第 18 节 |
| 11 | 默认开启 prompt_cache_key，保留显式三档设置 | `parsePromptCacheRouting` | 未设置/无效值回落 enabled；精确锚点、幂等检查 | 第 19 节 |
| 12 | 已删除（0.7.5）：原来把看过的图片折叠成占位说明 | — | 不再有 `image-retention` 块；历史图片按上游行为重发 | 第 34 节 |
| 13 | 已删除（0.7.5）：原来首次上送按长边上限本地压缩 | — | 上游 `imageRescale` 保持原样 | 第 34 节 |
| 14 | 已删除（0.7.5）：原来在压缩提示尾部注入图像约定 | — | 不再有 `imagePrompt` | 第 34 节 |
| 15 | 已删除（0.7.5）：原来按成功回执记账并改写工具/JSON 后续发送 | — | 不再有 `biliImageReceipt` | 第 34 节 |
| 16 | 只登记五项 DSH 原生图片预算键 | `,"autoModeForge","imageRescale","guardrails","cacheKeepalive"]);` | `maxRequestImages` / `imageOffloadCountQuantum` / `requestImageMaxBytes` / `requestImagePixelBudget` / `maxRequestImageBytes` | 第 34 节 |
| 17 | bili 配置页只保留五项预算数字 | 翻译、卡片、脚本、监听器、调用点、脏/禁用列表 | `patches/image-card.*.block.js`；无行为开关 | 第 34 节 |

### 0.3 上游没动的部分

入站解压、折叠与摘要策略、健康检查、其余 `/__bili/*` 接口全部是上游原样（第 6 节）。我们只改了「出站请求体怎么发」「插件道要不要用服务端快照」「fork 首轮借不借父会话的东西」这三类。

### 0.4 试过、明确不用的做法

写在这里是为了不再走一遍。每条都实测过。

| 做法 | 为什么不用 |
| --- | --- |
| 在 profile 的 `cordis.patch.yml` 里写跟随行（`!!js` 按条件禁用） | 依赖条目创建顺序，行会落到还不存在的条目上，日志 `patch: entry "bili-native" not found`，规则空转 |
| 只在我们自己的层文件里写 `disabled: true` 压住上游条目 | 单靠它不够：包装包排在原版前面时行会落空，热安装直接禁用又可能泄漏迟到账本。现在组合层提前禁用冷启动原版；已运行原版由 guard 与启动屏障等待资源释放后接管（第 5 节「兜底」、第 24.7 节） |
| 靠运行时 `entry.update()` 关原版 | 插件页的卡片和开关是 `dsh.profile.bundles` 的投影，运行时关不掉卡片；只保留作为「用户又把手装回来了」的兜底 |
| 直接安装未打补丁的上游 dist | 会丢本仓库能力；正确流程是先从选定上游源码构建，再重打补丁和检查，见 MAINTENANCE |
| 只打开上游 `snapshotRender` 灰度，不打补丁 | `maybeSnapshotView` 对插件道第一句就 `return clientMsgs`，开关对我们这条路无效（第 13 节） |
| 关掉 `compress.messageTimestamps` 换取 fork 首轮命中 | 已由第 7 组替代，时间戳照常开也能 99%（第 16 节） |
| `setTimeout` 延迟挂载 + dispose 时恢复上游条目 | 整树重建时多余，且会让已注册的 HTTP 路由短暂消失 |

### 0.5 合并上游的检查清单

升级流程统一维护在 [MAINTENANCE.md 第 3 节](MAINTENANCE.md#3-上游升级操作)，包含两个来源、全部检查与真机边界。本节不再复制另一套命令，避免再次出现漏跑视图检查、默认跳过冒烟或把缓存命中率当通用门槛的问题。

## 1. 出口压缩

新增 `__biliHome()`：按 `HOME` → `USERPROFILE` → `os.homedir()` 解析家目录，三个平台一致。

新增 `__biliUpstreamEncoding()`：先读 `~/.local/state/billion-context/upstream-encoding`（内容 `gzip` / `br`，其他值当关闭），读不到再读 `~/.config/billion-context/billion-context.json` 的 `upstream.encoding`；按文件 mtime 缓存。

压缩发生在转发之前，入口是 `fetchWithTimeout`：

```js
async function fetchWithTimeout(url,opts,timeoutMs,externalSignal,forceDirect){
  checkOutboundBody(opts.body);        // 上游原有
  __biliEncodeOutbound(opts,url);      // 本分支新增
  ...
```

`__biliEncodeOutbound` 只在同时满足这些条件时改写请求体：POST、路径属于三个模型端点、请求体 ≥1024 字节、没有现成的 `content-encoding`、压缩后小于原文 95%。命中后改写 `opts.body`，补 `content-encoding`，删除旧 `content-length`；新长度由 fetch 计算（第 10 节）。

- gzip：`zlib.gzipSync(buf,{level:6})`
- br：`zlib.brotliCompressSync(buf,{params:{[BROTLI_PARAM_QUALITY]:4}})`

## 2. 压缩指令头

`__biliTakeCompress(opts)` 取走 `x-accel-compress` 并从头里删除，避免泄漏给上游。

| 取值 | 行为 |
| --- | --- |
| `off` | 不压缩 |
| `gzip` / `br` | 用指定算法 |
| `on` | 用 bili 的全局设置，没设置就用 gzip |
| 缺失 / 其他 | 完全走全局设置（与上游行为一致） |

```js
var dir=__biliTakeCompress(opts);
var enc=dir==="off"?""
       :(dir==="gzip"||dir==="br")?dir
       :dir==="on"?(__biliUpstreamEncoding()||"gzip")
       :__biliUpstreamEncoding();
```

## 3. 回执接口

- `__biliEncRing`：模块级数组，最多 300 条，只收带 `rid` 的记录
- `__biliTakeRid(opts)`：读 `x-accel-rid` 并从头里删除
- `GET /__bili/encode-stats`：返回 `{now, records[]}`；带 `?rid=<id>` 只返回匹配项，不带则返回最近 100 条
- 路由插在 `/__bili` 管理链原有的日志路由之后，不影响既有接口

## 4. 记录字段与日志

```js
__biliEncPush({ rid, ts, url, origBytes, wireBytes, encoding, dir })
```

- `origBytes`：交到传输层时的体积，也就是**折叠后**的大小
- `wireBytes`：压缩后真正发往上游的大小
- `encoding`：`gzip` / `br` / `none`
- `dir`：本次指令原文；空串表示没有指令

每次压缩另写一行 `~/.local/state/billion-context/upstream-encode.log`：

```
2026-11-08T17:41:48.332Z encoded 481153 -> 142851 (br) rid=e79ee3c7-…
```

## 5. 一体化层：一个包挂三样东西（0.2.0 起，0.2.1 加自检）

这一处不在 bili 的 `dist/index.js` 里：源码是仓库根的 `lib/` 与 `package.json`，生成物（`vendor/`、`lib/client.js`、`lib/upstream.js`、`dsh.bundle.patch.yml`）由 `node scripts/install.mjs --build` 写进仓库，安装时整包被复制到 `<profile>/plugins/bili-context-patch`（或由包管理器装进 `node_modules`）。

**为什么需要它**：「设置 → 插件」**一个装好的包一张卡**——卡片列表来自 profile 的 `dependencies`，卡片开关是 `dsh.profile.bundles` 的投影（`readProfilePlugins` 里 `enabled: bundles.includes(name)`）。只要 bili 与加速器各自还是被依赖的包，就必然是两张卡，改标题只能改字面。0.2.0 起 profile 只依赖这一个包，两个上游的**文件被复制**进它的 `vendor/`。

**怎么做的**：

- **源码复制**：`install.mjs` 把 bili 的 `package.json`、`dist/build-info.json`、`dist/agent/{dsh-native,dsh-compaction-gate,dsh-native-client}.js`、`dsh.bundle.patch.yml`，以及加速器的 `package.json` + `lib/*.js` 复制进 `vendor/`（约 9.4 MB）。bili 的 `node_modules`（mysql2、zod）不需要：它的两个主机入口都是打包产物，只 import `node:module`，代理脚本由入口按自身路径找到（`nativeProxyScriptPath` = `dist/index.js`）。这份副本是**派生的**，每次运行重建；打过补丁的构建 `dist/index.js` 单独处理——仓库里已有一份，只有指了 `--bili` 且那份构建确实带补丁时才覆盖。
- `lib/index.js`（主机半侧）——一个条目内 `ctx.plugin()` 依次挂载 bili、压缩闸门、加速器，三者都从生成的 `lib/upstream.js` 引入；那个文件用相对路径 `../vendor/...` 导出三者（`export * as bili from ...`），所以**没有任何裸包名**需要被 profile 解析；
- **设置命名空间**：`@deepseek-ai/dsh-settings` 的 `describe()` 用 `entry.options.id` 当 `ns`，并且只在 `entry.fiber.runtime.Config` 存在时才投影该条目。所以包装包必须 `export const Config = accelerator.Config`，否则条目 id 一变，`模型请求加速` 那一页就没有 schema 可读；
- **配置的活性**：条目的 `.volatile()` 字段不是普通值，而是设置服务原地维护的活访问器（Cordis 的 volatile 更新路径 `volatileEntries(fiber.effectiveConfig)` 只换值、不重启 fiber）。`resolveConfig(runtime, config)` 在 `runtime.Config` 不存在时**原样返回 config**，因此加速器以 `{ ...accelerator, Config: undefined }` 挂载，访问器一路到达它的 `plainConfig()`；二次解析会把访问器冻成快照，渠道开关就不即时了；
- `lib/client.template.js`（浏览器半侧）——安装时把两个包客户端 bundle 的工厂体（`window.__ModuleLoader__.load({id, factory})` 里面的那段）切出来，合进同一个 `id: "bili-context-patch"` 的工厂，两个 half 依次 apply、`inject` 取并集。加速器客户端 `lib/client.js:23` 的 `const NS = "model-request-accelerator"` 会被改写成 `"bili-context-patch"`（它按命名空间找文档、注册分区），原文必须恰好出现一次，否则脚本报错退出；包装清单补上 `dsh.client.inject: ["@deepseek-ai/dsh-api-remotes", "@deepseek-ai/dsh-client-ui-settings"]`，客户端模块按它决定到达顺序；
- **组合层**——复制 bili 的 `dsh.bundle.patch.yml`，删掉开头那条 `- insert:`（`bili-native` 与 `bili-compaction-gate` 改由代码挂载），换成本包装包自己的一条 `insert`（被列进 `dsh.profile.bundles` 的包只提供 patch 层，不会自己变成 Loader 条目），`compaction-basic.auto:false`、四个 preset 的 `inject: [biliBasicCompactionPolicy]`、`llm-deepseek(-account)` 的 retryPolicy 全部保留。

**上游两个包怎么不见的**：脚本安装时不是被关掉，是**不再被装**——安装脚本从 `dependencies` 删掉 `billion-context` 与 `dsh-plugin-model-request-accelerator` 两行，`dsh.profile.bundles` 里同样只留包装包。没有依赖就没有卡片，没有清单项就没有 Loader 条目。插件管理器安装不跑脚本，两行仍在 `dependencies` 里：卡片保留，但首次启动会把两个 bundle 从清单删掉，条目由下面的 guard 关掉。

**当前启动去重（2026-11-12，仍为 0.6.5）**：旧的“一帧足够”结论已被实际 Loader 的并发初始化否定。三层共同处理：

1. 组合层根据条目是否已有活跃 fiber，提前禁用冷启动原版；已运行条目保留到启动屏障等待账本打开完成后再禁用。热安装不能直接用静态 `disabled: true` 绕过这一步。
2. `loader/entry-init` 同步安装 `entry.update` guard，在新条目第一次写入 options 时强制禁用。每个 owner 独立释放 guard，使用 Cordis `effect` 清理；宿主不发 `dispose` 事件，监听该事件无法撤销补丁。
3. 初始加载时 Loader 已并发创建整树，两种顺序的原版都可能已经开始 import。`lib/startup.js` 同步停止尚未执行的原版 fiber，并在 `internal/plugin` 阻止 import 后的迟到执行；已经运行的原版加速器先完成账本打开链，再禁用让它自行关闭。等 `_initTask` 与 `fiber.dispose()` 完成后才挂三个 children。关闭包装包时取消等待和排队启动；停止原版失败时不继续挂重复资源。

`entry.update` 的去重只改内存。首次启用还会用 `lib/profile.js` 合并 profile、迁移旧配置并协调宿主重载，详见第 24 节；这一步才让插件页的原版卡片显示关闭。

历史验证（0.2.1 的 `/tmp` profile 与真机启动）：两种配置顺序当时都能启动。它不构成本轮的真机验证，也不能证明当前 Loader 的 import 竞态已处理；本轮自动检查直接使用实际 Loader，并明确列出其余替身。

**profile 侧的改写**（CLI 与运行期共用配置迁移，幂等，带 `.bak-bili-context-patch-<UTC 时间戳>` 备份）：

1. `dependencies`：只留 `bili-context-patch`（`link:` 到 `plugins/`），两个上游那两行删掉（0.2.0 起）；其余依赖一律不动。
2. `dsh.profile.bundles`：只留包装包，且排在**最后**——条目配置按清单顺序合成，包装包的层若排在别的条目之前，它写的行只能落到还不存在的条目上，日志打印 `patch: entry ... not found`，规则空转。
3. `cordis.patch.yml` 用 YAML AST 迁移旧加速器配置，包装包已有字段优先、缺失字段递归补入；最新的分行 disabled/inject/intercept/isolate 状态同样迁移，包装包显式状态优先。别名/合并键、标签、注释及无关配置保持语义，循环别名拒绝写入。
4. 只清掉更早版本由本包生成的纯 disabled `!!js` 跟随行（三个 id，表达式引用 bili-context-patch）；用户自己的条件表达式保留，不按 id 一概删除。

**代价**：`vendor/` 是最后一次重建时的那一版上游，上游发新版不会自动进来。要跟上就按 README「维护：上游发新版」重做一次补丁，再 `node scripts/install.mjs --build --bili <新的 billion-context 目录>`，然后提交。
## 6. 没有改动的部分

- 入站解压（客户端发来的 gzip / br / zstd）仍用上游实现
- 折叠策略、健康检查、其他 `/__bili/*` 接口均未改动
- `vendor/` 包含两个上游运行副本与 yaml 2.9.1 Node runtime（ISC）；解析器仅清除一处行末空格，来源见 `vendor/yaml/SOURCE.md`。仓库根本身就是成品，包管理器装进 `node_modules` 后不需运行安装脚本
- 本包只复制 installer 的 BILI_FILES 与加速器 package.json/lib 文件；不分发完整上游源码、hermes-plugin 或整套上游文档

## 7. 默认值：历史与当前

- **默认开启缓存钥匙（0.5.4 恢复，B11）**：旧提交 `537d590` 把 `parsePromptCacheRouting` 兜底从 disabled 改成 enabled；`f2b9fd6` 刷新基线时意外漏迁。现已作为第 11 步重打并回归检查。未配置或无效值默认 enabled；显式 disabled 不发、auto 按上游判定、enabled 开启，环境变量优先级不变。第 6 组只决定盖章时选择哪个 key。
- **中转站渠道自动开请求压缩**：CLI 从 profile 读取渠道；管理器安装在首次启用时按真实 LLM 目录补齐，并跟踪迟到服务/渠道。`baseURL` 主机命中 `www.didudidu.asia` 或 `154.219.111.56` 时，在包装包 `config.providers.<渠道>` 下逐字段补缺失的 `enabled: true` 与 `encoding: auto`（优先 brotli）。显式 false/gzip/null/表达式保持不变；显式全局 gzip 的有效选择保留。schema 自动生成的 false 不是用户配置。算法选择与上游拒绝的具体处理由 vendored 加速器负责。

## 8. 已知限制

- `vendor/billion-context/dist/index.js` 是构建产物，补丁按**文本锚点**落在 0.1.213 上；上游一旦改动这些函数，需要按上面列的位置手工重做
- br 是否被上游网关接受及拒绝后的处理取决于网关与 vendored 加速器策略；默认值检查不等于真实压缩回执
- 包装包的浏览器半侧按**工厂体文本**切分上游 bundle：上游如果改了客户端 bundle 的封装格式（不再是 `factory: (require) => {...}`），安装脚本会直接报错退出，不会生成半成品
- 首次启用和配置重载会协调 profile 合并；运行期改写使用官方锁与原子写入。CLI 在复制运行文件前预检 profile；整个多文件 CLI 安装仍不宣称具备事务原子性。两条路径只轮换自己生成的三份备份，既有其他备份不删除
- 关掉 `bili-context-patch` 会一起带走：条目本身、它挂的三个子插件、以及这一层里注入 preset 的 `biliBasicCompactionPolicy`。三者同生共死，所以 preset 会退回复用 dsh 自带的压缩策略，不会卡在等一个没人提供的服务上（上游 #3662 描述的是闸门与注入分离的情形）。要回到独立插件形态，得先把 `billion-context` / 加速器重新装成依赖（0.2.0 起它们不再是依赖条目，插件页没有那两张卡可点）
- 一体化之后，卸载 `bili-context-patch` 等于同时停掉三项能力；这是「一张卡」的代价，也是它的定义
- 0.2.0 起两个上游只存在于 `plugins/bili-context-patch/vendor/`：`dsh plugin add billion-context` 之后不会自动接上，须按 MAINTENANCE 显式选定来源；默认重跑 `install.mjs` 会优先保留本仓库 vendor，并不会自动采用刚安装的新版

## 9. 检查更新

包装包自带一个更新入口，路径 `/api/bili-context-patch/version`：`GET` 查版本，`POST ?action=update` 执行更新，由 `lib/index.js` 通过 `connection.fetch.register` 注册。

- `GET` 读实际安装目录的 `package.json`，再读远端 main 清单；先比较三位数字版本，再用有效 SHA-256 `patchBuild.id` 与 `createdAt` 检测同版较新的修复，坏元数据不抛错，较旧远端不误报。返回仍为 `{ version, latest, updateAvailable }`。
- `POST ?action=update` 在安装时记下的 `patchRepo` 里跑 `git pull --ff-only`，随后用同一个 Node 进程执行 `scripts/install.mjs`（`ELECTRON_RUN_AS_NODE=1`），返回 `{ ok, from, to, output }`。同一时刻只跑一个更新，第二个请求等第一个。

设置页那行「版本 / 检查更新」是加速器自带的 UI。安装脚本在合并客户端 bundle 时改写三个字面量，让它指向本补丁包：

- 设置命名空间：`const NS = "model-request-accelerator";` → `const NS = "bili-context-patch";`
- 版本接口：`const VERSION_PATH = "/api/model-request-accelerator/version";` → `const VERSION_PATH = "/api/bili-context-patch/version";`
- 更新提示：加速器那句“在本插件目录执行 git pull --ff-only” → “拉取补丁仓库并重新生成包装包”

前两个找不到时安装脚本直接报错退出（不然会悄悄退回加速器的旧行为）；第三个找不到只打印一条 warning，因为提示文案不影响功能。

## 10. 压缩请求体的 Content-Length（0.1.1）

**症状**：渠道开了 brotli / gzip 请求体压缩后，对话报 `502 ... UND_ERR_INVALID_ARG`，代理日志里是 `fetch failed <- invalid content-length header`。Node 24（内置 undici 7.16）上必现，同一上游不压缩时正常。

**原因**：`__biliEncodeOutbound` 压缩完自己写了 `h["content-length"] = String(out.length)`。`fetch` 对 Buffer 身体也会补一个，两个值在 Node 24 上被并成 `"5, 5"`，undici 判为非法请求头，请求在到达网络之前就被拒。

**改法**（bili 的 `dist/index.js`，本仓库里是 `vendor/billion-context/dist/index.js`）：

- 删掉那行手动写入，只保留「删掉原请求所有大小写形式的 content-length」，长度交给 `fetch` 按压缩后的 Buffer 计算；
- 顺手修掉冒烟测试暴露的第二个问题：`x-accel-compress` / `x-accel-rid` 在第一跳就被删了，重试时没有指令，会回落到全局默认编码（`~/.local/state/billion-context/upstream-encoding`，这台机器是 `gzip`），于是「明确要求不压缩」的请求重试时反而被压。现在把这两个判断记在请求对象上（`__biliCompress` / `__biliRid`，不可枚举，不参与头部转发），重试沿用第一次的决定。

**安装期冒烟测试**（`scripts/smoke.mjs`）：从候选构建（本仓库里是 `vendor/billion-context/dist/index.js`）切出真实的压缩函数（`var __biliEncZlib=` 到 `async function fetchWithTimeout(`），对本机模拟上游发三路请求，断言：

1. 上游只收到一个 `content-length`，是纯数字，且等于实收字节数；
2. 解压后与原文逐字节一致；不压缩那路不能带 `content-encoding`；
3. 同一请求连调两次不会二次压缩，`content-encoding` 不变；
4. 内部指令头 `x-accel-compress` 不会转发给上游；
5. 文本里不得再出现 `h["content-length"]=String(`。

`install.mjs` 在覆盖 `vendor/billion-context/dist/index.js` 之前跑它，失败就退出、不动已装文件；跑在将要运行代理的那个 Node 上（更新接口走 Electron 的 Node，会带上 `ELECTRON_RUN_AS_NODE=1`）。

**重启脚本**（`scripts/restart.mjs`）：成功不再是「端口上有人答应 health」，而是「答应的那个 `instanceId` 和关停前不同」。旧进程优雅退出期间会继续应答，旧脚本把这段当成重启成功，等旧进程真正退出后服务就没了。

**同一批顺手修的三处**：

- 渠道开关不再被重装覆盖：安装脚本只补缺失的 `enabled` / `encoding` 键，已有的值原样保留——在设置页关掉的渠道，重跑脚本不会又被打开。
- 构建的覆盖挪到合并产物生成之后：上游 bundle 改了封装格式、合并在中途退出时，不会留下「新 dist + 旧包装包」的半成品。
- `scripts/restart.mjs` 的探针改成一次性连接（`agent: false`）：旧版用 keep-alive 轮询 health，自己的连接正是代理 drain 时要等的 live conns，关停被拖长；现在探针不占连接。

## 11. 仓库结构

仓库根就是可分发的插件，没有第二套源码：

- `lib/index.js`、`lib/fork-lineage.js`、`lib/client.template.js`、`package.json` —— 手写的部分
- `vendor/` —— 两个上游的副本，**直接提交**，安装时不再需要网络或先装上游
- `lib/client.js`、`lib/upstream.js`、`dsh.bundle.patch.yml` —— `install.mjs --build` 生成的产物，也提交，装下来即可运行
- `patches/` —— 我们对构建做的改动，`outbound-encoding.block.js` 是第 1–4 节那一整块代码，其余由 `scripts/patch-bili-build.mjs` 按锚点插入

补丁版构建在仓库里只有一份：`vendor/billion-context/dist/index.js`（旧版在仓库根另存过一份 `dist/`，两份内容相同，已合并）。脚本允许用 `--bili <目录>` 从外部更新它，但只接受带 `__biliPluginLaneSnapshot` 或 `__biliEncZlib` 的构建，没打过补丁的 bili 不会顶掉现有构建。

取源顺序（0.4.2 起）：显式 `--bili` → 本包自带的 `vendor/billion-context` → profile 里已装的 billion-context → 上次装进 profile 的 vendor 副本。自带副本排在最前，是因为它自洽（清单、层、agent 文件、补丁构建来自同一个上游版本）；否则在已经装过旧版的机器上再跑一次脚本，会继续沿用 profile 里的旧上游，静默不升级。包管理器安装时前两项是同一个路径，等于没有复制。

## 12. fork 会话记住父会话（0.4.1）

**症状**：在长会话顶部 fork，新会话要等很久才出第一个字，重的时候直接 413。日志依次是：

```
[dsh-client] bili-native-dsh: fork adoption for session-… skipped — the session header
  says isSeeded but carries no usable parentSession; the child starts without inherited
  compression state (#4215)
context 1089686 tokens reached preflight target 284464 (model window 284464 …)
preflight aborted (the client disconnected during preflight compression)
413 preflight_compress_failed: payload core text alone is ~2280574 bytes … ≥ ~304077
  tokens vs the model window 284464; no upstream can accept it
```

**根因**：DSH 的 fork 不写父会话。`@deepseek-ai/dsh-api-session-controller/lib/index.js` 里：

```js
await this.ctx.agents.create({ sessionId: childId, seed, inheritedEventCount: SessionLogOffset(boundary + 1),
  meta: { ...cwd, isSeeded: true, ...agentPreset }, agentOptions: { provider, model }, setup: composition.setup });
```

`meta` 里没有 `parentSession`。字段本身是合法的：`dsh-session` 的 `sessions.prepare` 明确接受
`meta.parentSession`（`...meta?.parentSession === void 0 ? {} : { parentSession: meta.parentSession }`），
`session-query` 的血缘查询也按它算——只是没人填。而 bili 的收养门
（`vendor/billion-context/dist/agent/dsh-native.js`）判的正是这一项：

```js
const parent = session.header.parentSession;
if (session.header.isSeeded !== true) return { ok: false, reason: "not-seeded", sid };
if (typeof parent !== "string" || parent.length === 0) return { ok: false, reason: "parent-missing", sid };
```

所以补这一格就够了，bili 一行都不用改（上游 #5122 / #5738 说的都是这件事，仍在 open）。

**改法**（`lib/fork-lineage.js`，宿主半边，随包装包一起加载）：

1. 包装 `sessionController.fork`：把本次 fork 的父会话 id 放进 `AsyncLocalStorage`，两个 fork 并发也不会串。
2. 包装 `agents.create`：当上述 store 生效、且这次创建是 `meta.isSeeded === true`（fork 自己的子会话）时，往 `meta` 补一个 `parentSession`；其余创建原样透传。
3. 作用域销毁时把两个方法还原，关掉包装包即恢复 DSH 原行为。

包装的是**共享的服务实例**：插件装上去的包装，别的插件通过 `ctx.agents` / `ctx.sessionController` 拿到的就是它，所以会话控制器自己那次 `agents.create` 也能被拦到。

**验证**（沙箱 profile 副本 + 真机启动）：把 live 里一个 1,089,686 token 的会话复制进沙箱，通过网关 RPC 调 `session/fork`，探针日志：

```
FORK intercepted session-199ef92b-23f0-41e3-96d3-582530dc4a78
INJECT parentSession session-199ef92b-… -> session-9b8ba0f2-… isSeeded true
FORK result {"sessionId":"session-9b8ba0f2-b1ae-4619-a41b-cae8c5338781"}
```

子会话落盘的头（zstd 首帧）：

```json
{"type":"session","version":4,"id":"session-9b8ba0f2-…","createdAt":1794209889720,
 "cwd":"/Users/senno/Documents/deepseek-harness/default-workspace",
 "parentSession":"session-199ef92b-23f0-41e3-96d3-582530dc4a78","isSeeded":true,
 "delegationDepth":0,"agentPreset":"ptc"}
```

**边界**：

- 只对 fork 期间、且 `isSeeded: true` 的那一次创建动手；普通新建、subagent、ACP 创建都不带这个字段。
- 子会话不会被当成 subagent：那条路径还要求 `header.origin === "subagent"`，fork 子会话没有 origin。
- 会话查询/遥测里会多一个 `parent_id`，语义是对的（它确实是子会话）；`session-query` 的 parent 过滤只在显式按父会话搜索时用到。
- DSH 改版后若服务名或 fork 实现变了，`ctx.inject` 拿不到服务就不装，行为退回「从零重压」，不会报错、不会阻断启动。


## 13. 插件道也走服务端快照渲染（0.4.3，本地试验开关）

**问题**：dsh 原生这条道是插件道，每轮把整段历史重发（实测 2474 → 2670 条、5.4–5.9 MiB）。billion-context 的插件道按设计「客户端说了算」，于是每轮的出站前缀都重新推导：折叠计划一动，中段就位移，上游缓存从中间开始对不上。fork 会话的头两轮实测命中 10.0% / 11.3%，两轮各重新计费约 19 万 token。

**改法**：上游 `src/server/snapshot-render.ts` 的 `maybeSnapshotView` 第一句是

```ts
if (deps.pluginMode) return clientMsgs; // plugin lane: client-authoritative by design
```

构建产物里这一句（唯一一处）改成先问一个标记文件：

```js
if(deps.pluginMode&&!__biliPluginLaneSnapshot())return clientMsgs;
```

`__biliPluginLaneSnapshot()` 在 `maybeSnapshotView` 前面定义，读：

- `$XDG_CONFIG_HOME/billion-context/plugin-lane-snapshot.on`（默认 `~/.config/billion-context/`）存在即放行；
- 环境变量 `BILI_PLUGIN_SNAPSHOT=1|0` 覆盖文件判断。

**两层开关**：

1. 上面这枚标记文件只决定「这条道**允许**用快照渲染」。
2. 真正改变出站字节的是 billion-context 自己的灰度 `snapshotRender`（`~/.config/billion-context/billion-context.json` 里 `rollout.features.snapshotRender`）。灰度关着时只喂 shadow 观测器，出站字节不变。

**生效后的行为**：出站前缀由服务端统一表渲染，只有尾部追加。同一个 fork 会话实测出站 963 KiB → 328–340 KiB，每轮只长 5 KiB，缓存命中 99.4%（中位数 99.2%）。

**回退**：删掉标记文件并重启 bili 进程，即回到「每轮重新推导」。灰度改回 `false` 则只保留观测。

**重打补丁**：`node scripts/patch-bili-build.mjs [dist/index.js]`（第 2 步），脚本按 `if(deps.pluginMode)return clientMsgs;` 定位、要求唯一命中、已打过就跳过；`install.mjs` 在临时副本中先应用补丁并检查，通过后才替换构建。已有标记不证明新补丁源码与旧构建一致，见 MAINTENANCE。

**边界**：快照渲染有大量降级门（锚点校验失败、尾部接不上、行不可解析都会退回旧路径，退回时出站字节与改动前一致）；服务端对前缀有最终解释权，客户端改写头部（检查点、删除）不再复活被丢的行。



## 14. fork 第一轮就沿用父会话的前缀（0.4.4）

**问题**：fork 出来的会话第一轮仍然是全价。原因不是没做血缘（`#2399` 的 adoption 早就在跑，日志里 `fork child … adopted parent … at branch point 3465`），而是**子会话在第一次保存之前没有任何统一表记录**：`loadTranscriptBase` 读到空表就返回 `transcript-empty`，首轮退回旧路径，整段重新推导、重新计费一次。

**改法**：adoption 时 bili 已经把父会话 id 记在子会话上（`child.metadata.parentConversationId`，`src/plugin.ts:1682`）。构建产物里给 `loadTranscriptBase` 加一个来源解析：

```js
function __biliForkTranscriptSource(session,store){
  try{
    const parent=session&&session.metadata&&session.metadata.parentConversationId;
    if(typeof parent==="string"&&parent.length>0){
      const own=store.unifiedMessageIdRows(session.id);
      if(!own||own.length===0)return parent;
    }
  }catch{}
  return session.id;
}
```

函数体里四处读表（identity rows、tail seqs、uncovered rows、tail view rows）改用解析出来的 id。**只在子会话自己没有记录时**借用父会话；子会话第一轮落盘后就用自己的记录，行为回到常态。

**降级照旧**：父 id 不存在、父记录为空、行不可解析、锚点对不上，全部原样返回 `transcript-empty` / 对应 reason，退回旧路径——与改动前一致。

**验证方法**：新建一个 fork 会话发第一句，看日志首轮是否出现 `[snapshot-render] active`，以及 `[acp-usage]` 的 cached 是否不为 0。

## 15. 基线升到上游 master（0.5.0）

**为什么**：0.4.x 的构建是从官方发布的 0.1.213 成品上手工改出来的，改动以 diff 的形式存在（旧文件 `patches/upstream-0.1.213.diff`，已删）。成品本身没有源码，上游再往前走了 155 个提交就吸收不进来。

**现在**：构建来自上游源码（默认分支是 `master`，不是 `main`），取到的提交 `406193b2`。构建命令就是上游自己的：`npm ci && npm run build`。我们对构建的改动由 `scripts/patch-bili-build.mjs` 按锚点重打，每一组要求锚点在文件里唯一命中，对不上就报错退出：

| 步骤 | 锚点 | 改动 |
| --- | --- | --- |
| 1. 请求体压缩（第 1–4 节） | `async function fetchWithTimeout(`、`checkOutboundBody(opts.body);`、`return sendWebLogs(res,req);` | 插入 `patches/outbound-encoding.block.js` 整块、在转发前调用 `__biliEncodeOutbound`、注册 `GET /__bili/encode-stats` |
| 2. 快照渲染开关（第 13 节） | `if(deps.pluginMode)return clientMsgs;`、`function maybeSnapshotView(session,clientMsgs,deps){` | 改成先问标记文件，再决定是否跳过 |
| 3. fork 首轮借用父会话（第 14 节） | `function loadTranscriptBase(session){` … `function assembleView(` | 插入 `__biliForkTranscriptSource`，函数体内四处读表改写 |
| 4. fork 首轮钉住父会话的渲染结果（第 16 节） | `maybeSnapshotView` 首行、`if(!live&&!shadow)return clientMsgs;`、`noteRender(session,deps);return r.view}` | 插入 `__biliPinViewRecord` / `__biliForkPinView`，首轮直接返回父会话那份视图再接新消息 |
| 5. 请求体落盘（诊断，默认关） | `function __biliEncodeOutbound(opts,url){` | 插入 `__biliDumpBody`，只有标记文件存在时才写盘 |
| 6. fork 沿用父会话的缓存钥匙（第 16 节） | `if(pckDecision==="stamp"){rebuilt.prompt_cache_key=session.id}` | 改成 `__biliForkPck(session)`，沿血缘取父会话实际用的那把钥匙 |
| 7. fork 沿用父会话的消息时刻（第 16 节） | `child.state.nextRunId=parent.state.nextRunId;` | 插入一行：把父会话 `state.tsStamps` 里属于本次前缀的时刻抄给子会话 |
| 8. 取不到统一记录时沿用上一轮画面（第 17 节） | `function legacyFor(session,deps,clientMsgs,reason){`、`session.metadata["snapshotRenderDegradeReason"]=reason;` | 插入 `__biliStickyView`，退化前先试着沿用本会话上一轮的渲染结果 |
| 9. 最新的块还没落行时只丢它自己（第 17 节） | `if(blockSeqs.size===0)return{reason:"block-unanchored"};` | 取不到行的是最新那个块就跳过它（这一轮它的消息按原文发出，其余照旧压缩）；取不到行的是更老的块才继续判定整份视图不可用 |
| 10. 消息完整性校验（第 18 节） | pin helpers、`buildView`、`buildAnchoredView` | 完整前缀哈希、摘要仍有效、跳过块必须完整存在于追加尾部 |
| 11. 默认开启缓存钥匙（第 19 节） | `parsePromptCacheRouting` | 将兜底恢复为 enabled，显式三档不变 |

**吸收进来的上游改动**（用户可感）：

- `#5970`（`4f807020`）fork 时父会话已折叠的段落一起继承：`if (b.expanded || consumed.has(b.blockId)) continue;`
- `#5470`（`cc1e2408`+`ad242bf6`）折叠摘要落在折叠点，原位留指针
- `#5604`（`8c98898e`）出站历史不得以 assistant 结尾
- `#5951`（`2fa4def4`）只被切断推理内容时可以原样重放
- `#5981`（`adc863af`）压缩参数被截断时提示重发
- `#5000`/`#5794`（`d1b2d8fa`）新增 `maxMessages`（默认 0 关闭）、`DEFAULT_INGEST_BODY_BYTES` 32MiB
- `#5955`（`33bec442`）端口卡死强制接管

**上游这几处没动过**：`src/server/snapshot-render.ts` 在这 155 个提交里一行未改，所以第 2 步的锚点仍然成立；第 3 步锚在 `loadTranscriptBase`，上游也没碰。

**复核方法**：`node scripts/smoke.mjs vendor/billion-context/dist/index.js` 打三路请求，断言出站字节被压缩且没有自己写 content-length；`dist/build-info.json` 记录当前构建对应的上游提交。

## 16. fork 第一轮真正复用父会话的缓存（0.5.1）

本节的末条前缀探针是历史实现，0.5.3 已由第 18 节的完整前缀与摘要有效性校验替代；命中率表为当时环境测量。

第 3 组补丁只解决了「有记录可读」，实测 fork 首轮命中仍然只有 1%。逐轮排查下来是三件事叠在一起，缺一件都不成立：

| 现象（fork 首轮命中） | 找到的原因 | 处理 |
| --- | --- | --- |
| 1% | 首轮出站前缀与父会话最后一轮不是同一份字节：这一轮又重算了一遍 | 第 4 组：首轮直接复用父会话上一轮的渲染结果，只追加新消息 |
| 28% → 58% | 请求体带 `prompt_cache_key`，bili 按会话盖章；fork 换了钥匙，上游把前缀分到另一个仓 | 第 6 组：fork 会话沿血缘取父会话**实际用的**那把钥匙（只看一层不够，套娃 fork 会拿错） |
| 58% → 99.3% | 消息标签 `<acp tokens type time>` 里的时间在 fork 时被重打（18:37:52 → 18:37:54），两位数字之差让前缀从这里断开 | 第 7 组：fork 时把父会话的时刻表抄给子会话，标签时间与父会话逐字一致。过渡做法是把 `compress.messageTimestamps` 关掉，现在不需要了 |

**定位方法**（可复用）：第 5 组补丁把出站请求体原样落盘（标记文件 `~/.local/state/billion-context/body-dump.on`，目录 `~/.local/state/billion-context/body-dump/`），把父会话最后一轮与 fork 首轮两份放在一起逐条比对。实测 75 条消息里只有 2 条不同，差异精确落在标签时间上——比读代码猜快得多。诊断完删掉标记文件即停止写盘。

**第 4 组（fork-pin）细节**：`maybeSnapshotView` 在 `live` 时先问 `__biliForkPinView`；命中条件是父会话有 pin、本次客户端消息数不比 pin 短、末条前缀一致、追加不超过 8 条、追加段不以 tool 开头。成功后置 `session.metadata.__biliForkPinned`，后续轮次回到常规路径。日志 `[snapshot-render] fork-pin active parent=… pinned=… appended=…`，不命中时打 `fork-pin skipped: <原因>`。

**第 6 组（缓存钥匙）细节**：`__biliPckChain` 在进程内记录每个会话最后盖章用的钥匙；fork 会话先查父会话的、查不到退回父会话 id，再退回自己的 id。进程重启后链为空，退化为「用父会话 id」这一级。

**第 7 组（消息时刻）细节**：时间由 `stamp-timestamps` 节点写进会话状态 `state.tsStamps`（键是原始消息 id），渲染时直接取这张表。fork 出来的子会话这张表是空的，于是每条继承来的消息按 fork 那一刻重新打点——这就是标签时间差几秒的来源。补丁在 `handlePluginFork` 组装子会话状态的地方加一行，把父会话 `tsStamps` 里属于本次前缀（`prefix` 的 `rawId`）的时刻原样抄过去；fork 之后新产生的消息照常按自己的时间打。

**验证数据**（同一台机器，fork 新会话首轮）：

| 阶段 | 输入 | 命中 | 命中率 |
| --- | --- | --- | --- |
| 只有第 3 组 | 89.4K | 28.3K | 32% |
| ＋第 4 组 | 101.6K | 28.3K | 27.8% |
| ＋第 6 组（钥匙） | 63.7K | 37.0K | 58.1% |
| ＋去掉标签时间（过渡做法） | 88.8K | 88.2K | 99.3%（第二轮 99.6%） |
| ＋第 7 组：沿用父会话时刻，时间戳重新打开 | 78.8K | 78.3K | **99.4%**（第二轮 98.9%、第三轮 99.7%） |

**代价与注意**：改动上线后每个会话的下一轮会冷一次（标签字节变了）；第 7 组只在 fork 那一刻抄一次时刻，之后子会话的新消息照常按自己的时间打，`compress.messageTimestamps` 保持默认（开）。

## 17. 取不到统一记录时，沿用上一轮画面（0.5.2）

历史记录：下文“最新块消息必在尾部”的推断有反例，末条前缀探针也不足以证明历史一致。两者均由第 18 节修正，不能单独恢复本节方案。

**现象**：19:37 有一次请求直接失败——`preflight fail-fast 502 (retryable=false)`，报「上下文约 204 万 token 超过模型窗口 28.4 万，且找不到可压缩的段落」。两秒后宿主自动重试就成功了。

**根因**：那一轮快照渲染退回了旧路径（日志 `[snapshot-render] legacy fallback (block-unanchored)`）——某个生效中的块在统一记录里找不到自己的消息行。退回本身是瞬时的：压缩刚提交这个块，写消息行的 ingest 还没跟上（同一次请求的日志里有 `slow-ingest … path=full`，说明增量快路径退回了整份重写），下一次请求记录就齐了。要命的是插件道上客户端发来的消息**就是整段原始历史**（请求日志为 3442 条 / 7.5 MiB），旧路径把它原样交出，preflight 压不下去，只能按超窗拒绝。

**处理**（第 8 组）：`legacyFor` 在退回旧路径前先问一次 `__biliStickyView`——如果这个会话上一轮渲染过、客户端消息的尾部与那次一致、追加不超过 8 条，就用上一轮的渲染结果接上新消息。结果是：存储短暂不齐时这一轮少压一点（新消息可能还没折进摘要），但请求照常发出，而不是整份原始历史被拒。

**条件与边界**：只在插件道（`deps.pluginMode`）接管；没有上一轮记录、尾部对不上、追加超过 8 条、追加段以 tool 开头时都退回原来的退化路径。日志 `[snapshot-render] sticky view (<原因>): pinned=… appended=…`。

**顺带收紧**：fork-pin 命中后把子会话这一轮的渲染结果也登记成它自己的 pin（从子会话再 fork 的孙会话也能复用，sticky 也立刻可用）；pin 表上限 4 → 8；缓存钥匙链上限 512 条。

**这条兜底的极限**：pin 只存在内存里，代理刚重启时一个都没有，所以「重启后的第一轮又撞上同一种瞬时缺失」时它帮不上忙——同一张错误卡片在 19:46 又被客户端显示了一次，查日志那是 19:37 那次请求的重放，19:45 重启之后没有任何新的 fail-fast。真要堵住这一类，得让缺失本身不致命。

**当时的处理（第 9 组，已由第 10 组补齐条件）**：`loadTranscriptBase` 里块取不到消息行时，原来一律放弃整份视图。现在按块的位置分两种：取不到行的是**最新的那个块**——它的消息正是客户端尾部还没落盘的那几条，这一轮跳过它没有任何内容损失（这些消息随后按原文接在视图尾部），其余块照旧压缩；取不到行的是**更老的块**——照旧放弃，否则那些消息会从视图里静默消失。跳过还额外要求「至少已经有一个块锚住了」，避免整份视图退化成纯原文。日志 `[snapshot-render] newest block <id> is not in the transcript yet, rendered raw this turn`。

两层的关系：第 9 组从源头上让这一轮能正常渲染（哪怕少折一个块），第 8 组是它之外的兜底（视图整体取不回来时才用上一轮画面）。


## 18. 消息完整性与安装、重启修正（0.5.3）

第 17 节「最新块的消息一定在尾部」只是当时的假设，不是代码保证。反例：统一记录是 A、B、C，客户端是 A、B、X、C，最新块覆盖 X。原补丁跳过这个块，拼接点选到 C，结果既没有 X 原文也没有它的摘要，仍返回成功。现在在普通和增量渲染路径上都验证：跳过块的每一条 effectiveMessageId 必须在最终追加的原文尾部，否则返回 `skipped-block-not-in-tail`，走受校验的旧画面兜底或原有拒绝路径。第 9 步仅放宽零行的最新块；单块缺行、更老块缺行仍拒绝。

旧画面与 fork 首轮复用原来只比较末条消息 JSON 的前 200 个字符，历史中较早的编辑或末条长文本后半段的修改都会被忽略。现在对完整客户端前缀逐条计算 SHA-256，复用时重新校验；并要求旧画面的每个摘要占位符仍对应一个 active 块，避免块被重新压缩后复用失效的空占位符。复用成功时补写 `snapshotRenderTailStart`，供出站完整性检查使用。pin 表仍最多 8 条，缓存钥匙链仍最多 512 条。

显式指定未打补丁的上游目录时现在先报错，避免用新 manifest/client 配旧 dist。安装脚本改为先在临时目录打补丁并检查，检查失败不会替换正在安装的 dist；退出时删除临时目录。原来的重新安装逻辑会把带 `disabled:` 的包装包行改成只有 `disabled: false`，连同同一行的 config 一起删掉，现已删除这段逻辑，保留用户显式开关和配置。

包装包延迟启动回调现在在 dispose 后取消，避免插件刚被禁用或重载，排队的旧回调仍挂载三个子插件。

重启脚本从 `proxy-origin` 发现当前端口，替换进程换端口时也跟进；手动起代理的备选路径改为优先使用包装包内的 vendor，避免寻找已经不再安装的独立包。健康检查要求有效实例标识，并处理响应中断。若脚本尝试启动的进程未成为实际替换进程，精确终止该子进程；成功保留时输出 PID、端口和停止方式，并沿用可获得的宿主看护 PID、通道和模型窗口信息。

验证：`check-views.mjs` 检查 15 项渲染、pin、缓存钥匙及 fork 时间戳行为；`check-wrapper.mjs` 验证并发 fork、禁用时取消排队启动、安装幂等、配置保留，以及补丁失败不覆盖正式构建；`check-restart.mjs` 用本地模拟服务验证动态端口发现与实例替换；`smoke.mjs` 验证原文、br、gzip 三路传输。检查不会向真实模型发请求。

边界：这些改动防止静默丢失和错误复用，不能保证所有存储故障都能继续发请求。没有可靠旧画面且无法证明消息覆盖时仍应拒绝。彻底消除块/消息读取不一致，需要上游把块状态、消息行和视图指针作为同一版本提交并读取；这次没有改造上游存储事务。

## 19. 恢复默认开启缓存钥匙（0.5.4）

默认开启 `prompt_cache_key` 是本分支明确需求。`537d590` 曾直接修改旧构建，0.5.0（`f2b9fd6`）改用上游源码构建时没有把它迁入补丁脚本，因此意外回到默认 disabled。0.5.3 文档整理只记录缺失，没有恢复既定需求，这一处理现已纠正。

第 11 步精确修改 `parsePromptCacheRouting` 的兜底为 enabled；缺失或无效值启用，用户显式 disabled/auto/enabled 和环境变量优先级保持不变。脚本验证唯一锚点，无法识别的上游实现直接失败，重复应用不改字节。设置页独立的缺省选项同样改为 enabled，并将中英文的“当前默认”说明移到开启项。B6 的 fork 血缘选 key 与 B11 的默认开关分别记录，避免再次混淆。

`check-views.mjs` 从实际发布构建提取解析及生效函数，验证缺省、无效值与三档设置，并检查设置页缺省选项与默认文案；当前共 17 项检查。安装时也运行此检查，因此缺少 B11 的候选构建无法通过发布验证。

## 20. 图片只发一次与图像约定（0.6.0 起，B12–B16）

> **0.7.5 已删除**：本节描述的折叠、压缩、约定与回执行为已在 2026-11-21 按用户要求全部删除；以下只保留实现历史，不得据此恢复。

问题：模型请求是无状态的，每轮把整段对话重新发一遍；图片以 base64 内联，体积约为原文件的 4/3。被调查的一个表格排版会话里，45 次调用把请求体从 83.8 KB 抬到 1.51 MB，其中图片占 78%（6 张不重复截图各 78–288 KB）。缓存命中率 99.4%，token 花费很低，但请求体和带宽一轮都没省。

上游的 `applyImageRescalePass` 本来能做降采样，但它依赖 `jimp`：`vendor/billion-context/package.json` 的 optionalDependencies 写着 `jimp 1.6.1`，实际从未安装，`loadJimp` 每次都落到 catch 分支打印 `image rescaling disabled for this process (originals pass through)`，所以 1663×1306 / 283 KB 的整页截图原样发出。这也是为什么不改上游常量：`IMAGE_RESCALE_DEFAULT_MAX_DIM` 从 1600 改成 1200 不会有任何效果，而要给这条链补上 jimp，还得同时改 5 个方言重建点里的 media_type/mimeType，否则会出现"标着 png 的 jpeg 字节"。

### 20.1 折叠（B12）

`patches/image-retention.block.js` 插在 `shedWireImages` 定义之前，在 pre-send 阶段对四个协议（anthropic 含 tool_result、openai 的 image_url、responses 的 input_image、google 的 inlineData）逐个找出图片位置，把命中过的换成一行文字：

```text
[image: png 1663x1306 m00145 已看过，后续请求不再重传；需要原图时调用 acp_read_original_image("m00145")]
```

- 保留了上游 `shedNote` 的 `[image: ` 前缀，视图检查和既有日志都能认。
- 末尾的取回提示只在 body 里确实有 `acp_read_original_image` 工具时追加，免得给出调不通的指令。
- 与上游 `collectOccurrences` 的一个关键差别：**不跳过**"从原图工具取回的回执图"。回执图正是"又被看过一次"的对象，跳过它就等于每次都重传。
- 记账用 `session.metadata.biliImageSeen`（SHA-256 前 32 位，最多 400 条），跨请求存活，重启后靠会话文件仍在。

### 20.2 记账时机（B15）

折叠只在上游真正接收之后发生：`biliRetentionApply` 把本轮看到的图放进内存里的 pending 表，`noteSuccessfulForward` 开头调用 `biliRetentionCommit` 落进 metadata。上游 4xx/5xx、超时、连接失败都不算看过，下一轮仍是原图。这样做的代价是"同一张图最多重传一次"，换来的是不会因为一次失败把用户还没看到的图抹掉。

### 20.3 首次压缩（B13）

压缩不引入任何依赖，借宿主已有的编码器，顺序由 `biliRetentionBackendOrder` 这个纯函数决定：darwin → `sips`、`magick`、`convert`；win32 → PowerShell、`magick`、`convert`；其它平台 → `magick`、`convert`。每个后端都试 JPEG(q80) 与 PNG 两路，取体积更小的一路，且必须 ≤ 原图 × 0.8 才采纳（和上游 `KEEP_RATIO` 同口径）；这个后端不达标就换下一个。

- macOS：`/usr/bin/sips`，`-Z <maxDim> -s format jpeg -s formatOptions 80` 与 `-Z <maxDim>` 的 PNG。实测 4K PNG 332 KB → JPEG 1200px 109 KB；真实 office 截图（RGBA）328 KB → JPEG 77 KB。
- Windows：先找 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`，找不到再退回 PATH 上的 `powershell`；`-NoProfile -NonInteractive -Command` 跑一段 `Add-Type -AssemblyName System.Drawing` 脚本：`HighQualityBicubic` + `PixelOffsetMode::HighQuality` 只缩不放，`Graphics.Clear(White)` 防透明 PNG 转 JPEG 变黑，JPEG 走 `GetImageEncoders` 的 `image/jpeg` + `EncoderParameters` 的质量 80，同一次进程里再存一份 PNG 保住 alpha；路径用单引号包裹、内部单引号翻倍。
- 其它平台：PATH 上的 `magick`（ImageMagick 7）或 `convert`（6），`-resize 1200x1200>` 只缩不放，`-quality 80` 只加在 JPEG 那一路。

- 透明 PNG 转 JPEG 会被合成到白底，这是已知代价：原图仍可用 `acp_read_original_image` 取回，保留透明度不值得为此保留几倍体积。
- 只在"长边超过 maxDim 或原始字节超过 100 KB"时才动手，避免把本来就是小图的东西重编码一遍。
- 一个后端都没有、命令缺失、子进程超时（20 s）或产物不达标，一律静默跳过，折叠照常工作。
- 临时目录用 `mkdtemp`，`finally` 里 `rm -rf`；编码结果按 sha256 缓存在进程内（上限 16 条）。

### 20.4 约定注入（B14）

`patches/image-convention.block.js` 提供 `biliImageConventionText()`，补丁把 `+biliImageConventionText()` 追加到两个压缩提示构建器的返回值尾部：`buildCompressSystemPrompt`（anthropic / openai / google）与 `buildCompressHybridSystemPrompt`（responses 按策略二选一）。这样四协议、两种 strategy 全覆盖，而且用户的 `applySectionOverrides` 覆盖不掉它。

选恒定文案而不是"有图时才注入"，理由是缓存：`stampAnthropicSystemCacheControl` 把 `cache_control` 打在 system 的最后一块上，恒定文本落在缓存前缀里，稳态零成本；按条件注入会让整段 system 前缀每轮作废——`GENERATION_BOUNDARY_NOTE` 已经是这样一个潜在 miss 源，不再加第二个。代价是这两个构建器被 7 处内部压缩/摘要子调用复用，每次多约 200 token，可以接受。

当前文案为追加在原提示尾部的简洁英文规则：

```text
Image use rules:
- Prefer existing text, structured data, tool output, and recorded conclusions. Inspect an image only when visual evidence is required.
- Read each image once and inspect only the detail needed to answer. Do not re-read or re-render the same view without a concrete reason.
- Use the smallest useful image or crop. After reading, record the conclusion in text. Retrieve an image by ref only to verify a specific unresolved visual detail.
```

块文件保持 ASCII：dist 以 latin1 读写，非 ASCII 字面量会被打坏，补丁脚本对块内容做了非 ASCII 检查并在命中时直接抛错。

### 20.5 配置、回滚与验证（B16）

| 键 / 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `imageRetention` / `BILI_IMAGE_RETENTION` | 开 | 折叠 + 首传压缩总开关；设 `false` 即回到旧行为（图仍然重传） |
| `imageRetentionKeepLastUser` | 开 | 当前回合用户刚上传的图豁免一次 |
| `imageRetentionMaxDim` / `BILI_IMAGE_RETENTION_MAX_DIM` | 1200 | 首传压缩的长边上限，最小 128 |
| `imagePrompt` / `BILI_IMAGE_PROMPT` | 开 | 系统提示尾部的图像约定 |
| `imageRescaleMaxDim` | 未设 | 上游 jimp 那条链的键，当前无效果，登记它是为了让配置不报未知键 |
| `requestImageMaxBytes` | 153600 | `llm-pi-ai` 每张图片的请求编码目标（150 KiB） |
| `requestImagePixelBudget` | 1440000 | `llm-pi-ai` 每张图片的像素预算 |
| `maxRequestImageBytes` | 2097152 | `llm-pi-ai` 单次请求图片总上限（2 MiB） |

环境变量里 `0`/`false`/`off` 视为关闭，优先级高于配置文件。五个键须同时登记进代理和 native 宿主构建的 `KNOWN_TOP_LEVEL_KEYS`。代理由步骤 16 重打；宿主由 `scripts/patch-bili-agent.mjs` 在 installer 的候选阶段补齐，兼容已打 WS 补丁但漏登记配置键的旧构建，重复应用不变，缺失或重复锚点拒绝写入。2026-11-15 发现此前仅代理登记、宿主仍误报警，已按 B16/IMG-08 补齐。

`check-upstream-ux.mjs` 从两个实际构建提取白名单和 `warnUnknownTopLevelKeys` 执行：图像配置键不告警，拼错的键仍告警且相同告警只记录一次；另验证宿主迁移只增加这些键、其余字节保持，以及重复应用和坏锚点拒绝。宿主检查由 installer 替换前和 wrapper 的完整产物检查执行，后续构建与合并不能只核对代理端。

`node scripts/check-image-retention.mjs [dist]` 是离线检查：结构上核对块已插入、折叠在体积削减之前、记账挂在 `noteSuccessfulForward`、两处 prompt seam、配置键登记；行为上把两个块注入 shim 后跑 11 组用例——首见不折叠 / 记账后再见折叠、上传豁免、关掉豁免则折、tool_result 里的图折叠、google 的裸 `inlineData`（夹具里不含 "base64" 字样）、openai 的 image_url、responses 的 function_call_output、总开关、三平台后端顺序与命令行（sips、PowerShell、ImageMagick 各自的参数、只缩不放、引号转义）、本机后端的真实压缩（自造 1500×1000 PNG）、约定文本的开头/关键词/稳定性/关闭。Windows 的端到端压缩需要 Windows 主机，其它平台跳过；不联网、不调模型。

### 20.6 没做的事

- 不改上游 `applyImageRescalePass`，也不在 profile 里安装 jimp：profile 会被重装或剪枝，装进去的依赖迟早消失。压缩只借宿主自带的编码器：macOS `sips`、Windows PowerShell `System.Drawing`、其它平台 ImageMagick；三样都没有就只折叠不压缩。
- 不在 acp-loop 那条路上重复挂折叠：那里已经过 surrogate 清洗与 image-learning 计数，再折一次会打乱统计；pre-send 是两条路的公共出口。
- 不按"是否有图"条件注入约定（见 20.4 的缓存理由）。
- 用户明确不考虑"新开会话"作为解决方案，所以这里的默认值是"老会话里也立刻生效"。

## 21. bili 配置页里的图像卡（0.6.4，B17）

> **0.7.5 已删除**：本节描述的折叠、压缩、约定与回执行为已在 2026-11-21 按用户要求全部删除；以下只保留实现历史，不得据此恢复。

图像那几个开关原来只能改配置文件或环境变量。0.6.4 把它做成 bili Web UI「配置」页里的一张卡：内嵌 iframe 里点「配置」，快速配置卡下面就是「图像」，四个控件直接编辑同一份 `billion-context.json`，保存复用配置页原有的 `PUT /__bili/config`。

### 21.1 为什么在配置页，不在 DSH 设置页

第一版插在 DSH「设置 → 插件 → bili-context-patch」的加速器卡片末尾。问题在于那不是用户眼里的「bili 卡片」：bili 那半边注册的是 iframe 面板（`vendor/billion-context/dist/agent/dsh-native-client.js`），设置页里没有它的原生表单，能挂进去的只有加速器那半的 `SettingsCard`，图像控件就跑到了无关的「模型请求加速」卡片里。而「配置」页本来就在编辑同一份 `billion-context.json`（快速配置、摘要、计费、原始 JSON 四张卡），四个配置键在 B16 里已经登记成顶层键。

所以落点改成配置页，同时删掉 DSH 宿主那一套：`lib/client.image-section.js`（React 区）、`lib/image-settings.js`（读写与校验）、`GET/POST /api/bili-context-patch/image-settings`、安装脚本的两个 seam、`scripts/check-image-settings.mjs`。现在只有一条写入路径，就是 Web UI 自己的保存按钮。

### 21.2 落点与哨兵

锚点补丁由 `scripts/patch-bili-build.mjs` 第 17 节应用，内容来自 `patches/image-card.markup.block.js`、`patches/image-card.script.block.js`、`patches/image-card.listeners.block.js`。三块都带哨兵注释，`cardUpsert` 对哨兵区间分三种情况：区间不存在就按锚点插入；存在且内容相同就跳过；存在但内容不同就整段替换；替换时按行首重新写回块文件自带的缩进，所以重复运行不会在标记前面累积空白，第二次运行打印 already patched。改卡片只改块文件，锚点不用动。

| 落点 | 锚点 | 内容 |
| --- | --- | --- |
| 词条 | `function translate(locale,key2,vars){` 前 | `// <bili-image-card:i18n begin>` 到 `end`：两条 `Object.assign`，往 bundle 级 `MESSAGES["zh-CN"]` 与 `MESSAGES.en` 补键，非 ASCII 字符全部转成反斜杠 u 转义 |
| 卡片标记 | `<div class="card" id="summary-settings">` 前 | `<!-- <bili-image-card begin> -->` 到 `end`：`#card-image` 那张卡，紧跟快速配置卡 |
| 渲染函数 | `    function hydrateQuickConfig(cfg) {` 前 | `// <bili-image-card:js begin>` 到 `end`：`hydrateImageCard(cfg)` |
| 监听器 | `            await putCfg(sq, { file: raw });` 那段的 `});` 之后 | `// <bili-image-card:listeners begin>` 到 `end`：`#save-image`、`#reset-image` |
| 初始化 | `hydrateQuickConfig(cfg);` 与 `hydrateSummaryConfig(cfg);` 之间 | 加一行 `hydrateImageCard(cfg);` |
| 脏标记 | `["card-quick", "card-file", ...]` | 加 `"card-image"` |
| 坏配置禁用 | `["cfg-file-edit", ... "save-pricing"]` | 加 `"save-image"`、`"reset-image"` |

词条必须加在 bundle 级 `MESSAGES` 上，位置还必须在 `translate` 定义之前：页面脚本里的 `const MESSAGES=${JSON.stringify(MESSAGES)}` 是在 `WEB_CLIENT` 那个模板字面量求值时拍下的快照。第一版把词条插在 `var zh=key2=>translate("zh-CN",key2);` 之前，晚于快照，于是服务端渲染有中文标题，前端切换语言和 `data-i18n` 替换却查不到键。

### 21.3 编辑与保存语义

卡片和快速配置卡共用同一套机制：

- 控件改的是页面上那份原始 JSON 草稿（`#cfg-file-edit`），不是文件。每次改动先 `parseConfigDraft` 取 draft，改一个键，`JSON.stringify(draft, null, 2)` 写回草稿，再 `refreshDirtyFlag()`：卡片描边变黄、出现未保存提示。用户手写的其它键原样保留。
- 三个开关（`imageRetention`、`imageRetentionKeepLastUser`、`imagePrompt`）：勾上表示「键不存在或不为 false」，取消勾选写 `false`，再勾回来就把键删掉；默认值由代理自己给，卡片不固化。
- 数字框 `#image-max-dim` 是 `min=128`、默认 1200。空串、非整数、小于 128 一律就地提示「请输入不小于 128 的整数」并回填当前值，不写进草稿；合法才写 `imageRetentionMaxDim`。
- 保存：先 `parseConfigDraft` 校验整份草稿，再 `putCfg(btn, { file: raw })`，也就是配置页原有的 `PUT /__bili/config`：服务端先备份 `.bili-bak` 再临时文件 rename 原子替换；草稿坏了先 toast 拒绝，不覆盖手改坏的文件。
- 恢复默认：删四个键 → 写回草稿 → 刷新脏标记 → 重新渲染卡片 → 提示「已恢复默认值，记得保存」。同样是草稿级操作，不点保存不落盘。
- 生效：代理每次请求都 `loadConfigFile()`，保存后下一条请求生效，不用重启。同名环境变量（`BILI_IMAGE_*`）仍然优先，卡片只展示配置文件里的值。
- 坏配置：页面顶部 banner 报错时，整块控件与两个按钮一起禁用。

### 21.4 页面

「图像」标题下一句说明（会话里只上传一次、看过之后折叠成占位说明、原图可按 ref 取回、首次上送先压小），然后三行开关和一行数字框，每行下面一行灰色提示；底部「恢复默认」与保存。按钮样式、未保存提示、坏配置禁用都和快速配置卡一致。

### 21.5 验证

`node scripts/check-image-card.mjs [dist]` 离线跑：用临时 HOME 起一个隔离的代理，取 `/__bili/` 页面，断言卡片标记、四行控件、两个按钮、中英词条、`hydrateImageCard(cfg);` 调用点、脏标记与禁用列表；把内联页面脚本整体 `new Function` 解析；再从页面里抽出 `hydrateImageCard` 与监听器，用假 DOM 跑 21 项——默认值与文件值回填、开关写草稿且保留未知键、边长 100 被拒并回填、900 写入、坏配置禁用、保存发出的正是草稿、恢复默认删四键并重渲染。

安装脚本把它接在 `check-views.mjs` 之后、`smoke.mjs` 之前，锚点漂移或卡片坏了都装不进去。


## 22. 压缩增长阈值的默认值改成 80k（0.6.4，B18）

### 22.1 为什么改

折叠有两种触发：模型自己调 `compress`，或者代理在上下文长到一定程度时提示（nudge）。提示的步长由 `compress.nudgeGrowthTokens` 决定——自上次折叠以来计费 token 涨了多少才提示下一次。上游的缺省是 50000：

- 内核 `defaultConfig` 里 `nudge.growthFloor` 与 `nudge.growthCap` 都是 `5e4`，`resolveAdaptiveGrowth` 取 `min(cap, max(floor, 窗口 × 0.05))`，所以任何窗口下都恒等于 50000；
- Web UI「快速配置」里 `NUDGE_DEFAULT = 50000`，页面上没写这个键时按它显示；
- 中英提示文案里写着「内核默认 50000」。

本机这套配置一直跑 `compress.nudgeGrowthTokens = 80000`：两次折叠之间留出的上下文更多，摘要能保住更多材料，请求体也不会频繁重算。新装的默认 50k 会让折叠更密、更容易丢细节，所以把缺省对齐到 80000：配置文件里不写这个键，也得到和本机一样的步长。

### 22.2 改了哪几处

第 18 节补丁只改缺省值和文案，不动任何逻辑分支：

| 位置 | 原文 | 改后 |
| --- | --- | --- |
| 内核 `defaultConfig` | `growthFloor:5e4,growthCap:5e4` | `growthFloor:8e4,growthCap:8e4` |
| 配置页常量 | `const NUDGE_DEFAULT = 50000, NUDGE_STEP = 5000` | `const NUDGE_DEFAULT = 80000, NUDGE_STEP = 5000` |
| 中文提示 | `内核默认 50000` | `内核默认 80000` |
| 英文提示 | `kernel default 50000` | `kernel default 80000` |

内核侧只有配置里没有 `compress.nudgeGrowthTokens` 时才走 `defaultConfig`；写了值的时候映射逻辑本来就会把 floor 与 cap 都设成那个值（见 `buildNudgeConfig` 那段），所以显式配置的语义不变。

中文词条在 bundle 里是反斜杠 u 转义存的，补丁用同一套转义生成查找串，避免把中文直接写进锚点。

### 22.3 生效与回滚

- 只影响「没有写 `compress.nudgeGrowthTokens`」的配置。已经写 80000 的本机配置不变；写了别的值也照旧。
- Web UI 快速配置把数字删回默认（或点步进按钮回到 80000）时，保存后这个键会从文件里消失，行为回到 80000。
- 回滚：删掉 `scripts/patch-bili-build.mjs` 第 18 节与 `scripts/check-views.mjs` 里那条断言，从干净构建重打补丁即可；版本号仍是 0.6.4。
- 这条补丁不覆盖环境变量：nudge 阈值没有对应的环境变量，只有配置文件。

### 22.4 验证

- `scripts/check-views.mjs` 增加一条「nudge growth default is 80k」：断言 `growthFloor:8e4,growthCap:8e4`、`NUDGE_DEFAULT = 80000`、英文提示 80000 与中文转义 80000 都在，且旧的 5e4 / 50000 都不在。
- `node scripts/check-image-card.mjs` 仍要过：页面内联脚本整体解析，`hydrateQuickConfig` 读的常量换了值不能把脚本写坏。
- `node scripts/install.mjs --build` 的冒烟序列（视图 → 图像卡 → 请求体压缩）全绿才算装得上。
- 页面级检查：隔离 HOME 起一个代理取 `/__bili/`，页面里应出现 `const NUDGE_DEFAULT = 80000` 和「内核默认 80000」，不再出现 50000。


## 23. 0.6.4 发布记录：图像与默认值（B12–B18）

0.6.3 是内部构建、没有发布；0.6.4 是本轮全部改动第一次推上 GitHub 的版本。本版相对上游多出来的特殊修改集中在两处：

- 图像：图片只在第一次成功上送时发原图，之后折叠成一行占位说明（B12/B15，0.6.0 起）；首次上送按 `imageRetentionMaxDim`（默认 1200）借宿主编码器压一次（B13，0.6.1 起覆盖 macOS / Windows / 其它平台）；系统提示尾部恒定注入图像使用约定（B14）；四个键登记为顶层配置键，避免启动告警（B16）；bili Web UI「配置」页新增「图像」卡，只编辑页面草稿、保存走 `PUT /__bili/config`（B17，详见第 21 节）。
- 默认值：折叠提示的步长 `compress.nudgeGrowthTokens` 缺省从 50000 改为 80000，内核 `defaultConfig` 的 floor/cap、配置页常量与中英文提示同步（B18，详见第 22 节）。

验收：`check-image-retention.mjs` 覆盖四协议折叠、记账时机、上传豁免、总开关、三平台后端顺序、本机后端真实压缩与约定文本；`check-image-card.mjs` 覆盖卡片标记与词条、内联脚本整体解析、假 DOM 上的 21 项行为；`check-views.mjs` 共 18 项，含 B18 的默认值断言；`smoke.mjs` 三例压缩传输。安装脚本按「视图 → 图像卡 → 请求体压缩」顺序串联，任何一步失败都不替换正式 dist。真实浏览器里的保存与重启后显示、Windows 上的端到端压缩仍需人工确认。

本版没有正式发布的 0.6.3 可供对比；回滚任一项都只删对应补丁节与检查断言，从干净上游构建重打，不需要改代理行为代码。

## 24. 2026-11-12：插件页安装与 Windows 编码修复（仍为 0.6.5）

### 24.1 上次报告的核查

插件管理器确实不运行 `scripts/install.mjs`；历史压缩回执出现 br，只能证明该次请求，不能证明新安装完成默认配置。此前 0.6.5 的入口还调用了不存在的 `suppress()`，会报 `startup failed: suppress is not defined`，三个 children 全部没有挂载。此前认为同步 guard 足以覆盖另一种初始加载顺序也不成立：实际 Loader 用并发初始化，包装包 apply 时两侧原版都可能已经开始 import。

### 24.2 启动、销毁和宿主重载

`lib/startup.js` 等待原版初始化与资源释放后再挂 children；新条目用作用域 guard 防止第一轮挂载。清理通过 Cordis effect，撤销 guard、fork 包装和排队任务；宿主没有可依赖的 dispose 事件。

`lib/profile.js` 在首次启用及插件/配置变化时协调 profile：管理器路径保留 dependencies，只删除原版 bundles，迁移旧加速器设置。锁顺序与宿主一致：先进入 HMR 独占队列，再取 package.json 文件锁，写完后在同一 HMR 事务内 reconcile。apply 可能继承管理器的 AsyncLocalStorage 标记；用 `hmr.executing.exit()` 排入新的事务，不能嵌套 `runExclusive()`，也不能在事务外调用 `reconcileProfile()`。重载失败保留待协调状态并退避重试；需要重启的 package-moved 不提前放行默认值。YAML 写完而清单写失败时回滚 YAML；本包备份只留三份。

### 24.3 默认值保留用户选择

`lib/defaults.js` 使用真实 LLM 目录和原始 entry.options.config，按精确 hostname 计算缺失字段。两指定主机通常补 enabled=true、encoding=auto（优先 br）；显式全局 gzip、渠道 false/gzip/null 与表达式保持不变。已有 provider 对象也逐字段补缺，不能整块跳过；schema 自动给出的 false 不能当作用户关闭。等待 settings/llm/configEditor 服务，监听迟到渠道、配置变化与文档更新；写入串行化，SETTINGS_CONFLICT 时重新读最新 revision 和用户选择再算。

### 24.4 安装脚本与配置迁移

CLI 与运行期共用 vendored yaml 2.9.1 Node runtime（ISC，仅清除一处行末空格）及 YAML AST 迁移。旧配置递归补缺，包装包显式字段优先；最新分行状态也迁移，保留 alias/merge/tag/comment 和无关数据。删除有 anchor 的旧行前先保留外部 alias 的值，循环别名拒绝写入。自定义 JS 条件行保留，只有旧包装包跟随行被清理。

CLI 在复制运行文件前预检 profile；自己的 accelerator vendor 优先，已有真实 node_modules 安装也更新，dangling link 可修复。`--out` 正确消费参数并输出完整 package.json。整个多文件 CLI 安装仍不是事务安装；官方文件锁与回滚用于运行期 profile 合并。

### 24.5 Windows 图片首传编码

全量检查实际发现 PowerShell JPEG 保存失败：`New-Object ... -ArgumentList $q,[long]80` 没有形成预期的 long 参数，保存时报参数无效；改为 `$q,([long]80)` 后实际编码成功。ImageMagick 检测新增 `-version` 校验，Windows 的系统 convert.exe 不再被当成图片编码器。辅助进程隐藏窗口，清理前确认目录在本包临时目录范围。

图像缩放缓存补上 maxDim：原先只按图片与 MIME 缓存，设置页从 1200 改为 600 后仍返回旧图；现在下一请求重新按新上限编码。检查脚本修正 Windows 路径分隔符假设，比较最终 dist 的整个图片块与检查源码，并将“有后端但编码失败”记为失败。installer 候选冒烟新增图像折叠/编码检查，不能再绕过该故障。

### 24.6 版本与规范记录

用户本次明确要求不升版本，保留 0.6.5。构建以稳定 SHA-256 内容标识和首次创建时间记录 patchBuild；同版较新的远端可被识别，重复构建不改变时间，较旧远端不误提示更新。bili 与 accelerator 的选定上游基线没有升级；bili dist 只通过补丁脚本刷新 B13 所在的图片哨兵块。

完整条款核对、检查命令、真实宿主模块与替身范围、本机同步及未覆盖的真机项见 [2026-11-12 修复核对](audits/2026-11-12-bugfix.md)。历史命中率与历史真机记录不能代替本轮验证。

### 24.7 异步账本打开、释放及独立安装依赖

收尾检查确认 accelerator 2.3.0 的 storage 注入回调只调用 openLedger().then()，未把打开任务交给 Cordis。禁用时账本尚未打开，原 cleanup 看到 undefined 就结束；后来打开的 model_request_timings 留在设施里，合并插件再开时报已打开。实际 DomainFacility 明确由调用者关闭资源，不会随消费者 fiber 自动关闭。

包装层同步停止已排队原版 fiber，并在 internal/plugin（apply 之前）取消 import 后的迟到原版。已经运行的旧加速器若在打开账本，先根据所审计设施的 reserved/get 诊断面等待整条 Promise 链落定，再禁用，让旧加速器用自己的 disposer 关闭自己的 handle。这里只等待，不从共享设施取得 handle 后擅自关闭；外部 owner 的账本保持原状。包装包关闭会取消等待和后续挂载。

组合层的三条禁用行按当前 entry 的 fiber 判定：冷启动没有活跃 fiber 时提前禁用；热安装保留已运行原版，交给上述等待流程。`check-ledger-runtime.mjs` 直接执行最终组合层里的表达式，覆盖冷启动不挂载和热安装先释放后接管，避免只测宿主函数而漏掉组合层提前销毁。

内置加速器的本地补丁由 scripts/patch-accelerator.mjs 重打：在可选 storage/storageDomain 作用域内返回异步 setup 与 disposer，关闭时等待打开、先冲刷排队写入，再关闭捕获的 owned handle；读失败清掉 live ledger 后仍能释放它。延迟写回调重新检查 live handle，表解析失败也关闭已经取得的域。storageDomain 的注入还覆盖设施迟到与独立重载，并使消费者先于设施销毁。旧片段精确保存在 patches/accelerator-ledger.legacy.js，未识别的新上游语义拒绝改写。installer 先在临时目录检查补丁后的两个候选模块语法，再复制到派生 vendor，不改显式外部来源。

另一个独立安装隐患是 ledger 的静态 zod 导入：嵌套 accelerator/package.json 中的依赖不会由包装包根清单安装，旧测试又绕开 ledger，可能依赖机器上恰好残留的原版依赖。现在自带 Zod 4.4.3 Node ESM runtime（MIT），账本用相对路径导入；CLI、管理器、--out 和现有安装镜像都携带它，构建标识也包括其文件。无需 profile 级 npm 安装。来源与精确范围在 vendor/zod/SOURCE.md。

check-ledger-runtime.mjs 用实际 Cordis、Loader、Storage、DomainFacility、内置加速器与 Zod 验证：关闭等待迟到打开；精确旧片段先打开再自己关闭，合并账本无重复占用；设施迟到/重载；排队写入早于关闭；读失败后延迟写不抛错、owned handle 仍释放；表解析失败不泄漏；外部账本不被包装包关闭。介质、连接路由及模型迭代器是隔离替身，不调用真实模型。

## 25. 2026-11-12：去掉熔断与上游横幅，失败文案中文化（B19–B21，0.6.6）

### 25.1 起因与用户判断

「1 个上游不可用」这条红框横幅、以及 `LlmError: 503 "acp-proxy failure: connect-timeout <host> (circuit open, next probe +46s)"` 这类报错，都是我们在 bili 里加的熔断与健康上报自己造出来的（词条在客户端 i18n 里写成 `\u4E2A\u4E0A\u6E38` 转义，早期按中文字面全盘搜索查不到）。用户要求：不要熔断（重试交给 DSH，它有自己的退避与上限）、横幅整个剥离干净（太丑且消不掉）、报错统一翻译成看得懂的话、不做额外探测。

熔断原本是 `CIRCUIT_OPEN_AFTER=3`、`circuitProbeCooldownMs=60000`、`MAX_CIRCUITS=32`：同一主机连续三次连接类失败后进入熔断，60 秒内直接 503 不发请求；到点的 half-open 用一条真实请求当探测。它不额外探活、不额外发流量，原本是避免整包上下文反复重发，但把“连不上”变成了插件自己的失败语义，还重复了 DSH 已有的状态显示。按用户判断删除。

### 25.2 删了什么、留了什么

删（dist，第 19 节）：`CIRCUIT_OPEN_AFTER` 起的整块（`blockReasonText`、`upstreamCircuitBlockReason`、`upstreamCircuitLastFailureKind`、`FAIL_FAST_LOG_INTERVAL_MS`、`noteCircuitFailFastLog`、`upstreamCircuitRetryAfterSeconds`）、`recordUpstreamCircuitFailure`、`recordUpstreamCircuitSuccess`、`getOpenUpstreamCircuits`、`getUpstreamHealthReport`、`/__bili/upstreams` 路由，以及 fetch 路径上的四处调用（提前失败、成功清理、失败记账、把 OPEN 状态拼进 `handleAcpStatus`）。

删（client，第 20 节）：`UPSTREAM_POLL_MS`、`parseUpstreamHealth`、`upstreamBanner`、`shell.overlay` 注入四行、`upstreams_label`/`upstreams_down_one`/`upstreams_down_many`/`upstream_retry_hint`（中英各一份）。十秒轮询与覆盖层一起消失，不留开关。

留：`classifyUpstreamFailure`、`describeUpstreamFailure` 与 `isFailFastUpstreamKind`（出站重放梯子还在用）；alerts（`noteUpstreamAlert`、`clearUpstreamAlertsForHost`、`pruneStaleAlerts`）只进 `/__bili/diagnostics`，是本地诊断，不上屏、不影响请求；502/413 语义与英文 `detail`、`upstreamFailure`、日志行保留，便于反馈时对上游。

### 25.3 报错口径

`buildProxyFailureResponse` 的 error 字段改成 `__biliFailureTextZh(msg,uf)`：连接超时、拒绝连接、DNS/TLS、代理重置、响应超时等给出「主机 + 中文短句 + 错误码 + ——dsh 会自动重试」；本机取消只说取消（不承诺重试）；请求体过大说清已经压过一遍仍超限；错误上没有任何上游标记时（例如插件自身出错）统一说「bili 代理请求失败，详情见日志」，既不把本地错误说成上游失败，也不谎称会自动重试。请求体过大仍是 413，其余 502，`retry-after` 响应头与 `circuitOpen`、`retryAfterSeconds` 字段一并去掉。流内联错误（两处 `adapter.emitError`、`upstream stream truncated (`、`ended before a completion event`、`[ACP] stream error:`）同样中文化；`[ACP] ... FAILED:` 里的 `FAILED` 是吸收判定依赖（`!pr2.result.includes("FAILED")`），保持原样。dest 用 latin1 读写，中文一律写成反斜杠 u 转义。

### 25.4 验证与回滚

- `node scripts/install.mjs --build --out <dir>` 的冒烟链新增 `check-upstream-ux.mjs`，顺序为 视图 → 图像卡 → upstream ux → 请求体压缩；`check-wrapper.mjs` 对生成产物再断言一次。
- `check-upstream-ux.mjs` 断言 dist 没有熔断常量、路由、`circuit open`、`retryAfterSeconds`、`circuitOpen`，客户端没有横幅与四个词条，并实跑 `__biliFailureTextZh` 验证六类文案。注意 `retry-after` 字符串在 dist 里还有 8 处（限流与 `UpstreamHttpError` 的既有语义），不能直接断言它消失。
- 提交前从 HEAD 的 dist 重新跑 `node scripts/install.mjs --build`，产物与 `--build --out` 临时目录的结果字节一致（`lib/client.js`、`vendor/billion-context/dist/index.js`、`dsh.bundle.patch.yml` 与 `patchBuild` 全同），说明补丁脚本与已提交产物没有脱节。
- `check-wrapper.mjs` 第 289 行的路径断言原先在 macOS 上恒红（tmpdir 经 `/var → /private/var`，`git archive HEAD` 的干净副本同样失败，属既有环境问题），改用 `realpathSync` 比较两侧，整套检查恢复全绿。
- 回滚任一项只删对应补丁节（第 19、21 节）或 `scripts/patch-bili-client.mjs` 里的横幅步骤，从干净上游重打；不影响代理其它行为，版本号按发布规则处理（本次为 0.6.6）。

## 26. 2026-11-12：快照降级后的预检恢复（B22，0.6.7）

故障证据见[预检超窗审计](audits/2026-11-12-preflight-compression.md)。冷加载首轮可能有 active 压缩块，但当前 transcript 不能锚住它们，快照因此回落到原始历史。已有块仍占据压缩范围，预检可能得到零进展；旧逻辑只在新增压缩成功后重新准备，保存稍后落定也不能救回本轮。只有 reasoning 缺失被原代码明确容忍，不能据此判断全部引用失效。

第 22 节在四协议共用的预检入口调用 `__biliRecoverSnapshot`：仅 live 快照降级、active 块存在且没有合格画面时，等待 `getStore().afterNextFlush(session.id)`，最多一秒；保存成功后重新调用现有 `runPrepare` 一次。重做继续执行原有 seam、前缀与跳过块覆盖校验，不修改引用或清空块；请求统计在 finally 恢复。等待失败、超时或客户端断开时清理本轮定时器和关闭监听，不循环等待；断开不再转发。

重做后的完整预算仍由原预检判断。持续的 `block-unanchored`、`store-unavailable`、`transcript-empty`、`transcript-error`、`view-pointer-missing-row` 可在没有确定性过大、图片/协议开销独自超限或终止性上游错误时保留可重试标记；seam/覆盖失败不因此自动重试。窗口和 413 保护保留。

同节落实 B19/B21 遗漏的响应：HTTP 与四种已提交流错误共用中文构造器，英文放 detail，保留 retryable 与 413/502；摘要 429 不再映射本地 503，不再写固定 retry-after；本地解码繁忙同样改为中文 502 + retryable，原内存准入限制保持。真实上游限流的既有 hold/转发不属于连接熔断，继续保留。

`patches/preflight.block.js` 使用可替换哨兵，其余入口用精确旧/新片段迁移。`check-preflight.mjs` 执行最终构建的真实渲染、外层预检及响应函数，模拟存储/摘要，接入安装候选冒烟链；检查块与产物一致。修复证据、全部条款核对、迁移幂等与未覆盖项见[0.6.7 核对](audits/2026-11-12-preflight-fix.md)。回滚须移除第 22 节并从上一构建或干净上游重建，单删 helper 会留下调用。

## 27. 2026-11-12：文档分工、统一检查与发布

README 去掉版本号和逐版摘要，CHANGELOG 只保留用户可见变化并加入 Unreleased；原有 SPEC 继续作为唯一独立修改清单，保留全部稳定编号。MAINTENANCE 去掉重复行为叙述，只保留来源、环境、实现/检查映射与操作；AGENTS 明确每次更新、修复、合并或升级前必读及防覆盖规则，接手不再依赖外层工作区。

统一检查复用既有脚本：offline 不访问用户 profile/真实模型，但允许本机模拟端口与系统编码器；host 显式指定实际模块，缺依赖不能记为通过。维护检查核对全部稳定 ID 与文档链接，版本检查共用 CHANGELOG 提取器。CI 检查先构建最终产物，再要求生成物无差异并运行完整 offline 链。

本地 `release.mjs` 只准备版本文件、构建和验证，不自动提交、推送或发布。CI 是新版本的唯一发布者：从干净 tag 用 `git archive` 打包，建立草稿，上传并下载核对 ZIP/SHA256SUMS 后公开；已公开版本重跑只校验，不覆盖附件。0.6.6 旧标签没有这些脚本，本轮从旧标签内容一次性补录 Release，保持标签不变；后续版本只走新流程。具体步骤见 [RELEASING.md](RELEASING.md)，验证及交付结果见[本轮审计](audits/2026-11-12-maintenance-release.md)。

## 28. 2026-11-13：固定上游整体吸收（0.6.8）

用户批准整体推荐组合，固定 `0d94a8a240fa0f7648f84032b03150f6b1891167` 源码重新构建，kernel 升至 0.0.196。统一 KV、同步消息索引、异步 flush、预检重建收敛、日志多代归档、Web 面板、端点和 Codex Responses WS 随固定源码吸收。批量摘要使用整批最小长度；compressAtFoldPoint 移除；blockOps 默认关闭，rewrite 不限于变短、restore 不撤销 rewrite；egressTransforms 默认无规则。既定 B/W/I/PCK 默认与拒绝条件保留，详见 [SPEC 决策](SPEC.md#9-决策记录) 和 [本轮审计](audits/2026-11-13-upstream-0.6.8.md)。

### 28.1 时间、旧画面与 native 身份

上游 fork 的完整父时间表和首轮 suppressMintingOnce 会覆盖 B7。显式 fork 改为只复制 proven prefix，并登记父引用空间中尚未继承的 raw id；首次出现用子时钟。新 stamped branch 对父 HWM 以下的 raw id 又会隐藏已经显示的子时间，因此额外保留有界 `__biliForkTsVisible`，只允许真实首次盖戳并显示的 child stamp 豁免；disabled 首见与模糊历史仍诚实留空。sync/fold clone、mergeState 与机械派生的存储字段白名单同时接入，父子数组和表互不别名。

pin 额外记录影响该前缀的摘要状态指纹，包括 retire/restore、rewrite、tier、展开、覆盖与相关块关系。摘要 id 相同或 active 不变也可能改变布局；无关 tail 块/计数变化保持有效前缀。完整 native factory 的 WS merge 原来会通过 object spread 或 tuple append 混合旧宿主标记，补丁改用 Headers.set 权威覆盖，同时保持 init、protocol 和 container 形状。

### 28.2 最终发送对象与图片回执

图片使用请求独立 attempt 和 opaque receipt。先 apply 再 shed，经过 egress transform 后核对最终明文图片，随后重签、协议封套和传输编码；只有该请求实际成功才能 commit。initial、recovery retry、stream loop 和 Anthropic/Responses JSON loop、fakeCompletion、empty-turn、reasoning continuation 逐入口接入；并发同会话请求不能覆盖回执。

每一轮新明文独立复制 headers，继承私有压缩策略与 rid，只清理本补丁为旧 buffer 加的 encoding/length；同 buffer 重放保留编码，用户自带的预编码不被重新压缩。签名/变换使用实际新头，重建 body 后再捕获 headers。B1 对源 helper 逐函数一致性检查，保留 B5 dump 调用和 B6 夹在该区域的 key helper，拒绝只见旧标记就假装同步新 helper。

Google 图片收集以 MIME 区分图片与音频/视频/PDF，兼容 request.contents、工具回图和原图异步取回；缩图映射与缓存有界、隔离、不猜歧义原图。四协议及系统编码器能力继续由图片专项与实际 localhost 测试验证。

2026-11-19 的完整会话报告与 debug 日志定位到另一处本地接缝：相同图片字节在会话 `incomingImageIndex` 中有多个 ref 时，上游 `refForItemBytes` 因引用歧义返回空值；本地 `biliRetentionApply` 因拿不到 ref 而保留已成功看过的历史图，像素重新进入出站请求。只在折叠路径逐个调用上游 resolver 验证单 ref 的首条存储记录，再按 ref 字符顺序选第一个可读且字节精确匹配的项。通用 resolver 和图片缩放调用不变；最后一条普通 user 图片继续豁免，宿主图片回填也继续对重复 SHA/ref fail-closed。`check-image-retention.mjs` 覆盖旧图已记账、同字节新上传、随后追加消息三轮连续行为及所选 ref 的真实原图读取。

### 28.3 快照保护、计数与错误出口

实际一次 SQLite transcript read miss 在 raw fallback 进入 kernel 后，会先触发重复实例编号和 sync-blocks，使最后 active 块消失，随后 B22 无从恢复。新 WeakMap 只记本次 maybeSnapshotView 的原始数组和允许条件；正常 compaction/reconcile 后，对已识别暂时 miss 暂缓该次 kernel，并用私有 turn marker 跳过后置 history rewrite/archive/orphan 和诊断重复计数。快照、同步索引、保存排队保持，原有一秒保存 barrier 和一次 runPrepare 重做保留；开关、显式 legacy、真实编辑/rebase 和 B9/B10 拒绝条件继续生效。

独立只读扫描进一步发现 full/jsonWriter=off 的 scheduleSave 微任务先持久化了重做 requests=2，finally 只复位内存为1。复位后重新 markDirty，保证失败/断开等没有后续 usage save 的路径也排队纠正；重做期间断开会返回取消结果。预检回归直接抽取完整实际 scheduleSave writerOff 方法验证四种结果，不用只检查内存的替身代替持久化时序。

B19 删除新熔断时保留 alerts 和真实 429 governor；B20 解析完整新 client factory 去横幅。B21 重写真实 HTTP、四协议 native/loop/completion 和 SSE-to-WS 错误出口，中文短句与 detail 分离，合法终止事件保留，FAILED 判定标记保持；本地 413/502 和请求体保护不变。

最终扫描发现入口 read/decode/ingest 及辅助请求 side window guard 仍把英文诊断放在 message。所有这些 413 出口复用中文短句，原文移入 detail；原类型、阶段、code、guard 和 retryable 保留。回归直接执行最终编译的 reader、gzip codec、ingest gate、side 分类/分词/窗口判断与响应分支，小限制足以触发真实错误。receive 超限时原 reader 会 destroy 请求，真实 socket 可能先重置，因此分支载荷验证不承诺其 413 JSON 必定送达；decode/ingest 在完整读取后拒绝，可用 localhost HTTP 验证。

同轮补齐 Responses WS 的本地 errorFrame：只对 413/5xx 使用中文及独立 detail，协议/身份/冲突的 400/403/409 保持原契约。完整 session/history 回归证明小于 receive cap 的增量帧在重建历史后仍可被正确拒绝，拒绝不污染 checkpoint，健康续接正常；完整 upstream 回归还覆盖握手拒绝后 HTTP prewarm 结束不完整及 fetch 失败。prewarm 是 generate=false 连接预热，不计作真实模型轮。

模型隧道在 DNS admission 阶段的 unresolvable 原本直接返回英文长诊断。该分支保留 502、tunnel_destination_denied 和 detail=unresolvable，模型可见错误改为中文 DNS 失败，完整原文放入 upstreamFailure.hint，并保留 kind=dns 和 host；策略/格式拒绝的 400/403 不改。独立扫描用真实主线程三次 DNS 和新 worker 复现 ENOTFOUND 后复验，worker 正常退出。增量存储不可用 503 的 ack/探测契约、管理接口及原始 CONNECT/upgrade 状态行不属于这次模型 JSON/流错误修复。

### 28.4 验证与维护

三个补丁器从 clean 应用并二次字节幂等；installer 在正式替换前检查 service/native 和必要 helper，offline 增加 outbound-encoding 与完整 mock E2E 两入口。E2E 使用临时配置/SQLite、真实候选进程、localhost HTTP/SSE/WS 网关、工具调用、读故障、图片竞态、存储模式及在线备份，不访问真实模型或用户数据。全条款、源码定向测试、实际宿主模块、独立扫描与构建哈希见本轮审计；真实 UI、装机和网关仍明确未覆盖。

## 29. 2026-11-15：连续空工具结果触发快照降级（0.6.9）

日志显示一轮从 127 条压缩画面退回 1654 条原文，估算约 138 万 token，超过 284464 窗口而本地 502；同一份宿主输入约一秒后重试，恢复为 130 条画面并成功发送。前两轮已出现 `sticky view (seam-too-short)`，追加分别为 3 和 6 条。这是视图降级后的局部估算暴涨，不能据此认为上游实际收到了 138 万 token；失败正文明确没有转发。

只读重放当时的统一消息和 active 块，保持可见索引落后最新 3 条，可以逐步复现 121 → sticky 124 → sticky 127 → 第 9 条追加超限 → raw 1654。三个末尾结果均为 `(run_code completed with no output)`，对应的 toolCallId 不同。完整索引可见后，同一输入正常渲染为 130 条。用户日志、路径和会话原文不写入仓库；长期检查使用同形合成数据。

### 29.1 根因与修复

- `identitySig` 原来不含 toolCallId。反向匹配把最新空结果按内容签名连到旧空结果，使 cursor 提前回跳；随后两个新 reasoning/tool-call 都未命中，只得到一个匹配，触发 `seam-too-short`。步骤 10 在共享签名加入 JSON 编码的调用身份；普通快照、WS 的 computeTailSig/buildAnchoredView 和 shadow 比较共用该实现。原始 id 变化但调用身份相同的兼容匹配仍保留，最小 seam 仍为 2。
- `__biliStickyView` 成功后没有登记本次 pin，连续每轮 3 条始终相对同一个旧 pin 累计，第三轮就超过 8。现在只有在完整前缀、摘要状态和尾部都通过原有验证后推进 pin；下一轮按最近一次证明计算追加量。单轮 9 条、tool-first、历史编辑、摘要生命周期变化仍拒绝，不提高阈值，也不把 seam 失败无条件标为可重试。
- 相邻预检分支可由实际内层压缩函数重现：已有块使内核视图 fit，`compressedRanges=0`，外层却仍判断准备阶段的 raw。步骤 22 扩展现有重建分支，遇到内层 fit 但旧出站估算不 fit 时也重新准备；核算真实重建结果，不直接信任内层布尔值。仍不 fit 则保留大小保护和原有失败策略。重建在 finally 恢复请求计数并 markDirty，异常和提前失败不会多计请求。

这条预检缺陷在合成检查中已经证实，但当时日志没有记录内层返回对象，因此不能断言原故障必然也进入了该分支。修复没有重构存储事务；长期存储不可用或原文尾部持续增长超过窗口时，仍可能安全拒绝。

### 29.2 可重复应用与验证

helper 仍以步骤 10 的完整安全块替换，签名与预检修改通过唯一函数/旧新锚点迁移；不手改 dist。检查从最终候选提取实际 identitySig、渲染、内外两层预检，覆盖不同调用的同输出、索引落后时多轮追加、WS 错锚点拒绝、sticky 推进后的重新校验，以及四协议零新增范围的重建与异常计数。完整离线、旧构建迁移、字节一致与幂等证据见[本轮核对](audits/2026-11-15-snapshot-tool-seam.md)。

版本候选为 0.6.9，上游来源保持 0.6.8 的固定提交。本轮不安装或重启真实插件；仓库修复不会自动改变运行中的 DSH。

## 30. 2026-11-15：保留主线功能的整体整合（0.6.9 候选）

第 29 节记录的是修复完成时的旧来源；随后用户批准尽可能保留主线功能、上游等价修复优先。当前来源改为固定 `e7a42babec704a80678ca84eb4b4110273d3b993`（manifest 0.1.214、kernel 0.0.198），从干净源码构建，不追随浮动 master。采用完整固定主线是为了同时带入依赖成组的增量身份、工具配对和写入性能修复；加速器无新提交，来源不变。

### 30.1 上游优先与本地保留

主线的零折叠 scoped calibration、图片变化后重算预算、重复内容增量编号与 cacheControls 重映射、Responses 多段/图片归属、并行工具轮次、content-free BLOCKED 伙伴合并、长历史参数溢出与 writer-off 发送前重复 ingest 优化直接保留。writer-off 优化同时包含修订 epoch、消息数组引用、metadata 指纹、单次 arm、ledger align 和 remove 失效检查，不拆出半套快路径。

工具结果失败判断直接采用主线的首行检查，避免正文引用 FAILED 被判失败；`FAILED` 标记本身不翻译。断流传输诊断采用主线仅记本地日志的边界，不恢复旧 SSE `meta`；检查同时证明中文错误、合法终止和完整诊断日志仍在。

主线的共享 `identitySig` 仍没有 toolCallId，sticky 推进及零新增范围重建也没有等价实现，第 29 节的 B8/B10/B22 修复全部保留。fork handler 的打包变量从 child 变为 child2，补丁和检查改为在唯一完整函数中解析 child/parent 时钟赋值，仍要求唯一锚点。其他编译函数的新增依赖在检查中接入真实 helper 或原有的预算/存储替身，不替换正在回归的预检与渲染实现。

### 30.2 存储默认与 WAL 头

按用户保留主线功能的授权，采用主线纯 SQLite 默认；显式 full 未选 writer 时仍双写，legacy/shadow 与 writer 显式选择保留。没有改写任何用户配置或数据库。新 E2E 场景实际启动候选、保存、冷重启、恢复并续聊，证明默认无 JSON envelope 也能恢复；旧的显式模式、坏 KV 回退与在线备份场景继续运行。

主线新增的 `dbFileIsAlreadyWal` 却检查 head[18]=0、head[19]=2，实际 WAL 的两个字节均为 2；它还用 readFileSync 读整份数据库。隔离真实数据库证明原 helper 返回 false、修复后返回 true。补丁器在共享 helper 修正为 open/read/close，只读 100 字节，短文件或 I/O 失败返回 false，并在 finally 关闭句柄。上游仍有 BUSY 回退，不能把错误识别说成必然启动失败。

`check-storage.mjs` 从最终 dist 提取实际 helper，覆盖真实 WAL 持有写事务、rollback、大文件、短文件、读失败和文件不存在，限制单次读取和检查关闭；同一入口检查默认及环境变量/文件优先级。该检查纳入 installer 替换前验收、统一 offline 入口及现有 CI。完整条款、重打、构建和覆盖边界见 [主线整合审计](audits/2026-11-15-upstream-integration.md)。

### 30.3 发布前独立复核

第二次扫描发现主线 corrective second pass 的 probe 仍直接 `await runPrepare(); requests-=1`。实际 writer-off 保存微任务可先落账 requests=2；异常会连内存也停在 2，提前拒绝则继续访问缺失的 processedMessages。该分支与普通重建采用相同的计数快照、try/finally 恢复和 markDirty，并直接返回 failFast，保留原来的校正门槛与压缩结果处理。真实最终函数和实际 scheduleSave/markDirty 回归覆盖成功、提前拒绝、异常和断开，均证明最终内存和持久化计数为 1；旧代码在成功路径也能使该回归失败。

匿名请求零新增范围重建后的 fit 表达式原来仍加旧 imageTokens，改为已重新计算的 rebuiltImageTokens。回归证明实际重建视图装入窗口时直接返回，不再因已经消失的图片预算进入体积仲裁；恢复旧表达式会使该检查失败。两项只落实 B22 原有要求，不降低 seam、前缀证明、单轮 8 条或窗口拒绝条件。最终独立扫描、重打、检查和交付证据见 [0.6.9 发布复核](audits/2026-11-15-release-0.6.9.md)。

## 31. 2026-11-18：整合 billion-context 0.1.216（0.7.0）

本轮从固定的干净提交 `548e396022b9391e28a3c9061560be297779b8e8` 构建，manifest 为 0.1.216、kernel 为 0.0.198；不是按版本标签猜测来源。完整主线包含 206 个文件的增量，但包装包只复制并运行约定的七个上游产物：代理、DSH native agent、compaction gate、native client、bundle layer、manifest 与 build-info。上游非 DSH adapters、文档、基准脚本和开发期测试不会被误认为运行时交付。

吸收的 DSH 相关改进覆盖请求用途分类及 TTS side lane、快照和 cache ledger 的一致性/生命周期、压缩提醒恢复与诊断归因、重复内容和多模态图片处理、图片重采样缓存、工具/协议流及会话恢复等修复。采用整组重新构建，保留此前纯 SQLite 默认、WAL 头有限读取、工具失败首行判断和断流诊断仅入本地日志；继续通过代理/native/client 补丁器应用本地 B1–B22、图片和包装适配。B8/B10/B22 的 sticky 快照推进、toolCallId 签名和零范围重建仍是本地实现，未以新增上游相似功能替代。

完整来源差异与每条稳定要求的最终结果见 [0.7.0 上游整合审计](audits/2026-11-18-upstream-0.7.0.md)。

Node 24 的 `JSON.stringify` 能处理超过递归 digest 校验栈深的输入，导致上游 `#5627` 的深层消息测试从 `verify-sample` 抛出无消息身份的通用错误，而 Node 22 会更早在序列化阶段失败。补丁器对 `stringifyForStore` 的最终 JSON 做有界括号深度扫描，超过 512 层就在 `plan-ingest` 以带消息 ID 的 `RangeError` 失败；这是存储侧车失败，不影响 legacy 保存或响应。`check-storage.mjs` 从最终 bundle 提取函数，验证深层消息定位和字符串中的括号不误判。

## 32. 2026-11-19：同一提醒重复折叠（B23，0.7.2）

完整报告记录一次 T1 提醒之后产生两次模型折叠：首次回收约 70K token、cache hit 28.5%；第二次又回收约 15K、cache hit 33.3%。同一提醒推荐约 100K，报告将两次折叠都归入该提醒；debug 日志在 17:28:19 只记录一次 T1 注入，17:28:29 和 17:28:37 分别记录独立的 `compress` 请求。它们再次改变有效前缀，解释了连续两次缓存下降。报告里 17:25 的缓存接缝早于这两次折叠，不据此归因给 B23；本修复不声称解决上游缓存丢失。

根因在本地显式模型工具路径：提醒将 transient credit 设为 20 个模型回合，但 `applyConfiguredCompression` 成功创建 block 后没有消费该 credit。模型随后仍可在同一提醒下再次调用 `compress`，而不同调用各自创建摘要 block，令请求前缀再次变化。窗口预检的 `preflightCompress` 使用另一条自动压缩路径，不是本次重复折叠的触发点。

B23 在模型工具包装入口按提醒 generation 记录 in-flight 和完成状态。调用开始时须有有效 credit 才认领未消费提醒；同一 generation 的并发调用拒绝。零 block 或异常释放锁且保留重试机会；创建一个或多个 block（包括 partial）即消费 credit，后续同 generation 调用拒绝。新提醒递增 generation；旧调用只更新自己 generation 的完成记录，不能清空新 generation 的 credit 或锁。已消费标记保留到新提醒到来，过期但未消费的旧提醒不会反过来认领独立的手动折叠。自动窗口预检保持原行为。

完整回归、构建哈希和本地 DSH 安装状态见[同一提醒重复折叠审计](audits/2026-11-19-duplicate-nudge-compression.md)。

## 33. 2026-11-20：未配置渠道默认关闭请求压缩

accelerator 只为已配置的 provider 发出 `x-accel-compress`；其他渠道按设计不发指令头，交由代理的全局规则处理。但插件自身的 B1 编码器把缺失指令解释为读取全局 `upstream.encoding`，所以机器上的全局 gzip 意外覆盖了 provider 级 opt-in：未配置的 `deepseek-account` 请求被压缩后送到不接受压缩请求的中转站并返回 400。

B1 现将缺失、空和未知指令统一收敛为 `off`。显式 `gzip` / `br` 仍指定算法，显式 `on` 才允许读取全局算法；指定中转渠道的 I4 默认值与 accelerator 发出的 `br` 指令不变。补丁器只接受并迁移已知的上一版 B1 policy helper，其他 helper 漂移继续报错。

`check-outbound-encoding.mjs` 使用隔离的全局 gzip 配置和真实 localhost 接收器，验证 object、Headers、tuple 三种头形态下缺失/空/未知指令均原样发送；同时回归显式 off/gzip/br/on、回执、重发，并从旧 helper 构建一次候选、验证迁移后字节幂等。完整结果见[未指定压缩策略审计](audits/2026-11-20-unspecified-compression-off.md)。

## 34. 2026-11-21：删除自加图片处理（0.7.5）

用户明确要求「把我们自己加的这个图片处理的功能全部都删掉吧」，只保留 DSH 原生的图片预算参数注入。本轮删除的是本插件在 0.6.x/0.7.x 自行添加的行为，不是上游 billion-context 的功能：

- 删除 B12（看过折叠）、B13（首次上送本地压缩）、B14（系统提示图像约定）、B15（成功回执与工具/JSON 后续发送改写）以及 B17 里的行为开关。`patches/image-retention.block.js`、`image-convention.block.js`、`image-egress.block.js` 删除；`scripts/patch-bili-build.mjs` 的步骤 12–15 删除。
- 保留 B1 的明文请求头所有权修复：它原本和 B15 一起改，但解决的是压缩请求头复用，不是图片处理；retry 与辅助发送继续重置明文头并重签。
- 保留 B16，但只登记五项 DSH 原生预算键：`maxRequestImages`、`imageOffloadCountQuantum`、`requestImageMaxBytes`、`requestImagePixelBudget`、`maxRequestImageBytes`。`imageRescaleMaxDim`、`imageRetention`、`imageRetentionKeepLastUser`、`imageRetentionMaxDim`、`imagePrompt` 不再登记。
- 保留 B17 的预算卡，只显示和编辑五项数字；旧配置里的四个行为键与 `imageRescaleMaxDim` 由「恢复默认」删除。
- 删除 IMG-01–IMG-09、IMG-11 与对应检查 `check-image-retention.mjs`、`check-host-image-fallback.mjs`；保留 IMG-10/IMG-10a 和 `check-image-budget.mjs`。
- `lib/index.js` 改用 `biliConfigPath` / `readBiliConfig`；`scripts/patch-bili-agent.mjs` 只导出这个通用读取器，并拒绝仍含 `readBiliImageConfig` 的旧 native 构建，避免把 0.7.4 的宿主恢复逻辑带回来。
- 版本升到 0.7.5；上游固定来源仍是 `548e396022b9391e28a3c9061560be297779b8e8`，vendor 从该提交的干净构建重打，不采用 npm 上由 `6a641f378` 构建的 0.1.216 包。

验收：`check-image-card.mjs` 只覆盖五项预算默认值、边界、坏配置、保存与恢复默认，并断言折叠/尺寸/约定控件不存在；`check-upstream-ux.mjs` 只认五项键、未知键仍告警；mock E2E 删除图片回执/并发场景。完整构建哈希与不变量见本轮审计记录。

## 35. 2026-11-22：PI 图片预算逐路由写入（IMG-10a）

实机会话复核（session-38607dba…，72 次请求全部完成）发现 `llm-pi-ai` 的图片预算几乎没落到位：本次实际使用的 `test` 路由按 DSH 默认值 `requestImageMaxBytes=1 MiB`、`requestImagePixelBudget=4 MiB` 运行，用户自填的 `maxRequestImageBytes=32 MiB` 也没被覆盖。宿主侧 `maxImagesPerRequest=20`、`imageOffloadCountQuantum=10` 已写入，说明写入链路本身可用。

根因在 `lib/defaults.js` 的 `flush()`：它每次只调用一次 `settings.describe()`，然后对每条路由逐个 `mutate(row.ns, ops, row.revision)`。`llm-pi-ai` 下所有 provider profile 共用一个命名空间，第一次写入成功就把 revision 加一，之后每条路由拿的都是过期 revision，必然 `SETTINGS_CONFLICT`；而冲突计数在整个 `flush` 内累加，`++conflicts > 3` 直接抛出，整轮放弃。结果是每次 `flush` 只写进一个 provider，靠后续 settings 事件才轮到下一个——真机上先写了 `amazon-bedrock`，两分半钟后才写 `ant-ling`，`test` 与 `ylinkimi` 始终没有。日志证据：`desktop-next.log` 中 `settings namespace "llm-pi-ai" changed since it was read (expected revision 0, now 1)` 与 `(expected revision 1, now 2)`。

修复分两部分。其一，`flush()` 在每次成功写入后重新 `describe()`，并入 `for (;;)` 内层循环：只有 `SETTINGS_CONFLICT` 且当前路由重试未超过 3 次时才重读快照重试当前路由，其他错误和其他路由不再被牵连；同一命名空间的多条路由可以在一次 `flush` 内全部写完。其二，`piImageBudgetOps` 只填写用户已建档的 provider profile：`route.settingsPath[1]` 在 `row.user.providers` 里没有对应档案时返回空操作。`llm-pi-ai` 的可配置路由目录包含全部内置 catalog provider（真机 30 余个），而 DSH 的模型设置页把「`value` 上存在该 provider 路径」当作已配置（`ui-settings-models` 的 `configured` 派生），替没人配置的 provider 建档会一次性把它们全部显示为已配置。用户之后新增 provider 时，`settings/document-updated` 会再触发一次 `flush` 补上。

`check-image-budget.mjs` 增加三条单元检查（未配置 catalog 路由不写入、坏 profile 失败关闭、PI 默认值需要档案）并把集成场景改为同命名空间五条 provider 路由：模拟 `describe()` 返回快照、`mutate` 对过期 revision 抛 `SETTINGS_CONFLICT`、每次写入使 revision +1。换回旧 `flush` 时该场景以真机同款报错超时失败，修复后 16 项全部通过。完整证据见[PI 图片预算路由冲突审计](audits/2026-11-22-image-budget-route-conflict.md)。

## 36. 2026-11-22：宿主退役占位还原与上传超限兜底（IMG-12 / IMG-13）

历史方案：IMG-12 的像素还原及缓存已于 2026-12-20 按用户要求删除，当前衔接见第 65 节；IMG-13 的上传兜底独立保留。下面保留当时的实现和验证事实。

用户要求代理不再被 DSH 宿主的图片退役牵连：占位出现在什么位置、原图是什么，代理本来就知道，把出站字节换回退役前的样子不改变语义，缓存前缀也不会重建；随后允许放开 0.7.5 时“插件不再解析或改写占位文本”的限制，并要求上游以请求体体积为由返回 413 时先压缩一次再重发。

宿主侧的退役发生在请求组装阶段：`llm-pi-ai` 在发出 HTTP 之前抛 `IMAGE_OFFLOAD_REQUIRED`（`context.ts` / `adapter.ts`），`llm-deepseek` 走 `images.ts` 的 `assertImagesFit`；占位文本由 `llm/src/content.ts` 的 `offloadedImageText` 生成，形如 `[image omitted to fit request image limits; sha256:…]`。同一文件的 `requestImageHandleText` 是图片前那段 `Image sha256:…; request preview WxHpx.`，`userContent` 总是「说明文本 part + 图片 part」成对推入。因此只要记住退役前真正发出去的这两个 JSON 对象，就能原样塞回，出站前缀与退役前逐字节一致。

新增 `patches/image-restore.block.js`（哨兵 `<bili-image-restore>`，纯 ASCII），由步骤 22 插进代理构建，并在初次发送前与 `finalizeEgress` 重试路径各调用一次。它先做子串快速判定，命中后遍历所有数组：把「说明文本 + 相邻图片 part」按 `协议|sha256` 存进模块级会话缓存（96 张 / 64 MiB / 64 会话），再把占位文本 part 换回这两段。只处理 `fit request image limits` 变体，`text-only` 占位不动；取不到字节时保留占位并记 debug，解析异常只 warn。开关 `imageRestoreHostOffload` 默认开启，环境变量 `BILI_IMAGE_RESTORE` 可覆盖，图像预算卡提供复选框，勾选时从配置文件删除该键。

413 兜底插在 `overflowRefold` 分支链的图片数量墙与上下文溢出之后：仅当 413 文本指向上传或请求体体积（`upload limit`、`upload size`、`payload too large` 等）且不是溢出时才进入。目标窗口取「请求体字节 / 4、`stats.lastInputTokens`、模型窗口」的最小值乘 0.6，第二轮乘 0.35，下限 1024 并强制小于模型窗口；折叠结果交给 `overflowRefold` 重跑准备管线，成功后重签并用同一上游重发，日志记 `[upload-413] … folded once to ~N tokens`；失败则把原 413 透传。按用户要求不学习、不记录任何上传软上限。

验证：`check-e2e-mock.mjs` 三条实进程场景（还原后 `content` 与首次 `deepEqual`、开关关闭时占位留在线上且无图片段、上传 413 后同路径至少两次发送且后一次更小），本地网关为此支持 `{kind:"status"}` 计划步骤并对预检总结请求返回可用长摘要；`check-image-card.mjs` 覆盖开关默认值、只记录关闭、恢复默认删除（55 项通过）；`check-upstream-ux.mjs` 把新键计入 IMAGE_CONFIG_KEYS 并覆盖旧五项注册表迁移。完整证据见[宿主退役占位还原与上传超限兜底审计](audits/2026-11-22-host-offload-restore.md)。

边界：只能还原本会话出站流量里见过的字节，重启后缓存为空，已退役的占位保持占位；还原会让请求体变大，因此与 IMG-13 联动。按用户要求在离线测试通过后把 0.7.5 安装到本机 DSH profile，但不重启正在运行的实例；本轮不提交、不推送。
## 37. 2026-11-22：失效预算备份清理与卸载保护（IMG-10a）

用户在模型设置页发现四个自己从未配置过的 provider：`amazon-bedrock`、`ant-ling`、`anthropic`、`azure`。核对后确认它们是 0.7.5 修复前那版构建留下的空档案：`flush()` 每次只读一次 `settings.describe()`，同命名空间下第一条写入成功后其余全部 `SETTINGS_CONFLICT`，整轮放弃，于是每次设置事件只推进一个 provider；骨架按 catalog 字母序前进，正好是这四个。档案里只有插件写入的三项预算键，没有 `apiKeyEnv`、`baseURL` 或 `models`，但 DSH 的模型设置页把“user 层存在该 provider 路径”判成已配置（`packages/client/ui-settings-models/src/client/store.ts:253`），所以它们显示成已配置的 provider。

用户删除这些档案后，插件暴露了第二个问题：`billion-context.json.image-budget-backup.json` 里仍保留已删除 provider 的条目。插件启动时把它读进 `applied`，下一轮 `flush()` 又把整张表写回文件，于是死路径永远留在备份里；`restore()` 只会跳过它，不会清理。

第三个问题是宿主的销毁顺序：DSH 先销毁 settings 服务，再执行插件卸载钩子。`restore()` 直接 `scope.get("settings").describe()`，在关闭时拿到 `undefined` 并抛 `TypeError: Cannot read properties of undefined (reading 'describe')`，每次关机都会在 `desktop-next.log` 记一条 error；热卸载时不会复现，所以只影响关机与“服务不可用时回滚”的语义。

修法（均在 `lib/defaults.js`）：

1. `flush()` 在每轮开始时用 `prunePiImageBackups(applied, rows)` 对照当前 settings 快照，删除已不存在的 provider 的备份条目，再写回文件；只在确实有变化时落盘。
2. `restore()` 先取 `scope.get("settings")`，为空直接返回；外层加一层 `try/catch` 只警告一次，不把销毁异常抛给 Cordis。服务仍可用时行为不变：只回滚插件写入且期间未被用户改动的字段。

验证：`scripts/check-image-budget.mjs` 从 16 项扩到 19 项。第一条在临时目录预置一条 `ghost` provider 的备份，断言首轮写入后文件里不再有它；第二个场景先给 `keep`/`gone` 两个 profile 写预算，删除 `gone` 后触发 `settings/document-updated`，断言备份只剩 `keep`；随后删除 mock 的 settings 服务再执行销毁，断言既不抛错也不产生 warning，且备份文件保留。反向验证：去掉 `prunePiImageBackups` 调用后检查以 `a dead backup entry must be pruned` 失败；去掉 `if (!settings) return;` 后以 `teardown must not report an error once the settings service is gone` 失败。

边界：清理只作用于插件自己的备份表，不动 settings 里的 provider 档案本身；被用户删除的 profile 不会因为插件而重建（IMG-10a 的“只填写已建档 profile”仍然成立）。关机时跳过恢复不会回滚已写入的预算值，这是宿主销毁顺序决定的，不是新增副作用。

### 追加复核（同日）：备份记录的字段名与关闭期读取

逐项复核这些写入路径时发现两个问题：

1. **备份记录没有字段名**。`writePiImageBackups` 序列化时只写 `{hadValue, previous, applied}`，而 `readPiImageBackups` 按 `field.name` 建 Map。同一进程内 `applied` 在内存里带正确名字，测试和日常卸载都正常；一旦重启，读回来的字段全部落到 `undefined` 键，`restore` 因 `profile[undefined] !== applied` 全部跳过，卸载或停用插件时三项预算不会被回滚，备份文件还会永久保留这些无法恢复的记录。修复：写入时补上 `name`；读取时对没有名字的旧记录做迁移——三个字段齐全时按 `PI_IMAGE_KEYS` 的固定写入顺序补名，无法对应的残缺记录丢弃，并立即把规范化结果写回。
2. **关闭阶段仍可能读服务**。`flush` 在 `await settings.mutate(...)` 之后直接 `settings.describe()`；如果此时插件已销毁、服务已被宿主拿走，就会抛错并记一条 `could not apply DeepSeek image budget`。修复：每轮开始先取 `settings` 与 `llm`，任一不可用即结束本轮；写完后若 `closed` 为真直接退出。

验证：`scripts/check-image-budget.mjs` 从 19 项扩到 21 项。新增“运行中新增 provider”场景——运行后向快照和路由表加入 `late` 并触发 `settings/document-updated`，断言三项预算自动写入且备份记录带字段名；新增“跨重启恢复”场景——第一个实例写入后，第二个实例从同一配置文件与备份启动，销毁第二个实例时断言三项键被回滚、备份文件被删除。反向验证：把写入端的 `({ name, ...field })` 改成 `({ ...field })` 后，跨重启用例以“the backup must name each field so a later process can restore it”失败（exit 1）；恢复后 21 项通过。

## 38. 2026-11-22：重启后异常路径复核（IMG-10a / IMG-12 / IMG-13）

用户重启后要求继续排查“没考虑到的场景或边界”，三路只读审计分别覆盖图片还原、预算写入和真实日志，发现的问题都在本轮修复。

### IMG-12：宿主合并字符串与缓存全局上限

宿主 `llm-pi-ai/src/context.ts:96` 在整条消息只剩文本时用 `join("")` 把文本块拼成一个字符串；如果图片已退役，这个字符串里是“说明文本 + 占位”，原来的数组遍历永远看不到 `{type:"text"}` 的容器，所以字符串请求不会还原。新增 `__biliWalkObjects` 与 `__biliRestoreStringContent`：先按占位切分字符串、用 sha256 找到缓存条目，再按占位位置重建 `text + handle + image` 数组。真实加速器会给文本块加 `<acp …>m00001</acp>` 引用，消息内容变化后引用也会变，因此校验时忽略这类引用，重建时保留当前引用，只放回 handle 与 image；没有这个放宽，现存 e2e 的字符串场景会以“1 host image placeholder(s) had no captured wire bytes”失败。

缓存原本只有每会话 64 MiB 与 64 个会话两个上限，最坏可占 4 GiB；增加 `__BILI_IMAGE_RESTORE_TOTAL_BYTES = 256 MiB` 的全局上限，超限时从最久未使用的会话开始整组淘汰，访问会话时刷新淘汰顺序。缓存条目同时保存捕获时的整条 content 快照（浅拷贝），字符串重建才能拿到 handle 和 image。

### IMG-13：泛化 request_too_large、中文文案与失败回滚

旧条件要求 `!overflowInfo.isOverflow`，而 `request_too_large` 已被 `CONTEXT_OVERFLOW_PATTERNS` 标成溢出；同时上传正则没有中文。现在分支接受“具体上传/体积措辞”或“`request_too_large` 且解析不到上下文窗口”，并给正则补上 `request_too_large` 以外的中文“请求体过大/上传大小超限/超过上传大小”。真正带窗口的上下文溢出仍先被 `overflowInfo.isOverflow` 分支处理。

`overflowRefold` 每次调用都会让 `runPreparedPipeline` 执行一次准备并增加 `stats.requests`；旧实现两次重发失败后仍把计数留在 +1/+2，且 `pendingForward.prepared` 已被替换，后续 `rememberPluginMessages` 保存的是折叠后的视图。新增 `overflowRefold.reset` 钩子记录原始 `pendingForward.body/prepared`，分支进入时保存原始 body/prepared/requests，未恢复时全部回滚并按原值 `markDirty`。重发成功则保留这次真实请求的计数。

### IMG-10a：预算写入的异常、并发与卸载

1. `readConfig` 抛错时旧 `flush` 整轮中止，坏配置永久停写；现在按内建默认值继续并只告警一次，文件修复后 watcher 自动恢复。
2. 任一非 `SETTINGS_CONFLICT` 错误会从路由循环抛出并结束整轮，后面的 provider 全部饿死；现在每条路由 `try/catch`，失败只记录该路由，其他路由继续。
3. 销毁发生在 `settings.mutate` 在途时，旧实现先置 `closed` 再直接 `restore`，在途写入完成后没有备份，预算值泄漏；现在 effect 先等待 `running` 的 flush 结束（`idleWaiters`），再执行恢复。
4. 备份文件读不出来时静默从空表开始，下一次写入会覆盖证据；现在改名 `.corrupt-<时间戳>` 并告警。写入改为“读现存条目 → 合并本进程记录 → 用 `pid+时间戳` 唯一临时文件 rename”，删除只删明确 removed 的键，避免同机两个进程互相覆盖；写失败只告警，不阻断已生效的预算写入，`unlink` 失败不会变成未处理的 rejected promise。

`scripts/patch-bili-agent.mjs` 的 native 注册表补上 `imageRestoreHostOffload`，并把旧版五项 patched 串作为 legacy anchor 迁移，避免安装时拒绝上一版构建；`check-upstream-ux.mjs` 的配置样例同步六键。

### 验证与边界

`check-image-budget.mjs` 从 21 项扩到 24 项：坏配置回退并在修复后恢复、单路由失败不阻断后续路由、在途写入时销毁仍恢复并删除备份。`check-e2e-mock.mjs` 从 26 项扩到 29 项：字符串合并内容还原、泛化 `request_too_large`、中文“请求体过大”三种 413。`check-upstream-ux.mjs` 迁移用例覆盖六键。反向验证（均 exit 1）：把 `__biliRestoreStringMessages` 改成直接返回零结果后，e2e 在第 17 项以 `the joined string must regain the cached text and image parts` 失败；把 effect 的 idle 等待改成直接 `return restore()` 后，预算检查以 `the in-flight profile must be recorded and restored, not leaked` 失败；把逐路由 catch 改成重新抛出后，预算检查以 `timed out while applying native image budget` 失败（后续路由不再写入）。Responses WebSocket 路径不经过 `__biliRestoreHostOffloads`，本轮未改；宿主先还原后按 10 MiB 总量重新换占位的顺序也未改（仅在超大请求出现）。真实 DNS、双实例共用 864 MiB 会话库属于上游/运行拓扑，不在本补丁范围。

## 39. 2026-11-24：客户端关闭语义与失败 arm 估算（B25 / B26）

两个问题都是上游自己的判定口径错误，不是本仓库此前引入的偏差；用户要求先查上游，未修则自修并登记，版本保持 0.8.0。上游状态与合并复核方法见 [SELF-FIXES.md](SELF-FIXES.md)，实测证据见 [自修复审计](audits/2026-11-24-self-fix-abort-arm.md)。

### 39.1 终止帧后的关闭被记成 abort（B25）

DSH 客户端读到终止帧就断开；代理的 `res.on("close")` 会 `clientAbort.abort()`，上游读随即失败并进入 catch。catch 原来只用连接状态判断：

```js
if (res.destroyed || res.writableEnded) {
  log2?.("client aborted mid-stream");
  if (session) noteAbortedTurn(session);
  if (sawTerminal && !sawReplyError) reply?.save();
  return;
}
```

于是「已经收全、客户端正常挂断」与「中途断流」共用同一条日志和同一条记账路径。`noteAbortedTurn` 记下的锚点会被下一轮的 `absorbAbortedTurnGrowth` 抬到最新 meter，nudge 的 growth 参考点被推着走。首跑 e2e 还暴露了第二层原因：OpenAI 风格 SSE 只在 `[DONE]` 置 `sawTerminal`，`finish_reason` 帧只置 `isTerminal`；`processGoogle` 则在 `finishReason` 处同时置两个标记。客户端恰好在 `finish_reason` 帧后挂断时，终止证据根本还没建立。

修法分两半：步骤 24 让两处记账点与一处只记日志的 commandcode 路径都先看 `sawTerminal`，有终止证据时只记 `debug` 的 `client closed after terminal`；步骤 26 让 `processOpenai` 在 `finish_reason` 非空时与 Google 路径一样置 `sawTerminal`。#5293/#5415 的真 abort 行为保持不变。

### 39.2 失败 arm 的估算按字符计数（B26）

`outboundPayloadBreakdown` 里失败 arm 的估算取 `Math.max(textEstimate, estimateCoreMessagesUpper(msgs))`，而 `estimateCoreMessagesUpper` 返回的是字符数——它被另一个用途当作「字符质量上界」使用。实际效果是 token 数被放大到约 3 倍：本机 19:16 的日志里 `armed emergency shrink with local estimate 659983 tokens`，同时段真实上下文约 217K。这个假基线会写进 `lastInputTokens`（source=estimate），直到下一次真实 usage 到达才被清除，期间 `acp_status` 与预检都按不可能的值工作。

修法是步骤 25：把字符质量换算成 token 上界（`Math.ceil(chars/3)`）再参与 `Math.max`。CJK 已由 `defaultCountTokens` 精确计价并承载在 `textEstimate` 里，不会被重复放大；非 CJK 的密集 agent 文本最密约 3 chars/token，除以 3 是保守上界。不采用更激进的估算，避免在真实 token 密度较高时低估而漏掉真正的超窗。

### 39.3 验证

`scripts/fixtures/e2e-mock/gateway.mjs` 新增 `hold` plan（在终止帧或非终止 delta 之后保持连接），`scripts/check-e2e-mock.mjs` 新增 `clientCloseChecks()` 三项：终止帧后关闭不记 abort、不触发 growth 吸收且轨迹仍在；终止帧前关闭仍记 abort 且不记终止；连续 500 的失败 arm 日志落在 token 空间（实测 171,017 字符 → 60,092 tokens）。补丁产物与干净产物重打的字节一致（md5 `24457ebf…` → `eb848331…`），二次运行幂等；`check-e2e-mock.mjs` 35 项全部通过。

未覆盖：真实 DSH 客户端的挂断时序只用本地 mock 复现；native/WS 路径未改；`/3` 是保守上界而非精确 tokenizer。

## 40. 2026-11-25：折叠后首轮锚不住（B27，已被第 41 节取代）

真实会话 `session-f88c1e89`（114 次请求）暴露：一次成功折叠（77,066 tok，`postCtx≈88053`）之后，接下来两条请求的出站仍是未折叠的原始历史（`outbound=756.3KiB` / `766.6KiB`），直到 76 秒后的第三条才降到 `475.4KiB`。三条请求的缓存命中分别是 9.1%、98.5%、15.6%：第一次折叠白付了 213K token 的全量前缀重建，上下文也晚了两轮才降。

日志证据：折叠提交的同一毫秒写了 `[persist] ledger-aligned refs … kept=1 restamped=150 rehomed=86 blocked=3 superseded=236 (#4316 PR3/3)` 与 `[persist] remapped 8 token-snapshot entries onto ledger-aligned refs (#4599)`；随后两条请求都是 `[snapshot-render] legacy fallback (block-unanchored)` 与 `[snapshot-recovery] re-prepared once after block-unanchored; rendered=false`，而同一轮的 `[acp-drift]` 报告 `82/83 covered message id(s) present in resent history`——被覆盖的消息就在客户端重发的历史里，只是统一记录行上的 id 与新块对不上。`remintCoveredLiveIds` 要以上一轮的 `lastPassIds` 为前提才重铸被覆盖消息的编号，提交当轮必然空集；第二条请求仍未对齐，第三条才成。整场会话没有 `slow-ingest`，所以这不是"行还没落盘"，而是 id 空间在该回合内不一致。

修法（步骤 9b）：`loadTranscriptBase` 在 id 匹配为空时改用块自带的覆盖区间匹配行。区间由 `resolveCoverageInterval` 在折叠时写入（`startSeq`/`endSeq`，`ledgerSeq` 口径；`parseRow` 令 `msg.ledgerSeq = seq + 1`），因此同时试 `seq+1` 与 `seq` 两种偏移，取与被覆盖消息数最接近且连续的一组；命中数低于 `max(1, expected/2)` 或高于 `expected*2+16` 时判定不可信，原样返回 `block-unanchored`。id 比较同时补上 `baseIdOf`（剥 `#` 后缀），与 `syncBlocks`/`isCovered` 的口径一致。

边界：只在 id 判据已经失败时生效；`assembleView` 的装配不变（被覆盖行仍按 `coveredSeqUnion` 从视图剔除，摘要仍放在区间之后）；B9 的最新块跳过、B10 的完整性证明、B23 的每条提醒一次折叠都不变。退化路径丢 ACP 标签是同一根因的第二个症状——折叠渲染失败时出站走的是客户端原始消息，引用表里没有它们的 id，标签整体消失，前缀从头改写；锚定成功后该轮回到统一记录视图，标签随之恢复。通用退化（存储不可用、记录为空）仍会丢标签，本轮不改变那条路径，避免送出与当前引用表不一致的旧标签。

## 41. 2026-11-26：折叠后被裁剪的常驻尾巴（B27 重写）

第 40 节的结论不完整。它把故障归为「提交当轮 id 空间不一致」，但真机日志的另一半证据被忽略了：每次折叠后失败的都是**同一类块**，即覆盖会话开头的块（`startSeq` 接近 0），而且下一次请求往往不需要任何 id 修复就恢复正常。按 id 空间不一致解释，无法说明为什么失败恰好卡在「首块 + 首轮」。

重新测量（2026-11-26，`session-343a545a`，折叠后读数）：

| 对象 | 数值 |
| --- | --- |
| 块 b1 覆盖 | seq 5–272，260 个 id |
| 在全量 transcript（`messages` 表）中命中 | **259 / 260**（1 个 `retired_at` 非空） |
| 在渲染行集合（`tailSeqs` 指针）中命中 | **0 / 260** |
| 该会话尾巴状态 | `tailFolded=true`，`tail_json.tailSeqs = [268, 372, 373, 374]`，共 4 条 |
| 对照：从未裁剪的会话 | `tailFolded=false`，指针 1563 条，块命中 1331/1332，渲染正常 |

机理：折叠提交调用 `foldResidentTail`，把 `lastMessages` 换成 `boundedFoldedSnapshot`（按 `persistTailTokens` 预算从尾部反向保留）并置 `lastMessagesFolded=true`。该快照是内存边界，不是渲染数据源。`loadTranscriptBase` 先取 `unifiedMessageIdRows`（全量行），再与 `unifiedTailSeqs`（指针）取交集作为 `rows`。指针被裁到 4 条后，块覆盖区间内的行全部不在 `rows` 里，`wanted.has(rows[i].msgId)` 一个也命中不了，`blockSeqs.size === 0`，于是返回 `block-unanchored`。

第 40 节的区间判据为什么不触发：`__biliSeqAnchor(block, rows, blockSeqs)` 读的是同一份 4 行；最多捞到 seq 268 一条，而闸门要求 `>= max(1, floor(260/2)) = 130`，直接返回 0。真机日志里 `seq-anchor` 全程 0 次，与其说「兜底没生效」，不如说「兜底看错了对象」。

日志规模：整份 `bili.log` 中 `block-unanchored` 526 次、`sticky view` 498 次、`legacy fallback` 18 次、真正走 `active`（渲染成功）4 次。也就是说渲染长期靠 sticky 视图维持，进程重启（内存 pin 丢失）或首折无 pin 时就退到原文——正是 10:55、11:21、11:52 三次尖峰的来源。

修法（步骤 9b 重写）：渲染行集合在「会话标记 `lastMessagesFolded === true`」或「`tailSeqs.length * 2 < 全量行数`」时改用全量 `unifiedMessageIdRows`；块锚定、未覆盖尾巴、区间计算都从同一行集合得出。健康会话（指针等于全量）行为不变。base id 比较（`#` 后缀）保留；旧的 `__biliSeqAnchor` 及其闸门删除，脚本对旧构建提供迁移分支（检测到助手函数即剥离并恢复调用点）。

验证：`check-views.mjs` 新增两项——带折叠标记的会话与仅指针被裁剪的会话都必须渲染全量、保留未覆盖尾巴并剔除被覆盖消息；base 口径用例保留。`check-fold-seam.mjs` 在隔离临时家目录里起真实候选代理与回环 mock 网关：先让一轮请求自然折叠，再把持久化的 `tail_json.tailSeqs` 裁到两条、`tailFolded` 置真，重启代理后驱动下一轮——修复后的构建转发 16.1 KB（原文 38.2 KB）、摘要在场、`block-unanchored` 0 次；同一场景喂 0.8.1 构建则稳定留下 `block-unanchored` 2 次与 `legacy fallback` 1 次。脚本对 HEAD 旧构建重打后与仓库产物逐字节一致（sha256 `db0d2424…`），二次运行幂等，均无 `seq-anchor` 残留。

未覆盖：真实网关的缓存命中恢复（需真机下一轮折叠）；`pluginSnapshot` 非空时的 pin 路径未改；未测 MySQL 后端的 `tail_json` 形态。

## 42. 2026-11-27：同 ID 摘要把折叠锚点挪到尾巴（B10）

会话 `session-080550db` 一次压缩生成 b1/b2。账本记录折叠后第一、第二条请求（#132、#133）的共同前缀长 120,221 字节。当快照同时包含块锚点和库里位于尾部的同 ID 摘要行，内核 `collectSummaryAnchors` 会以同 ID 最后出现的位置为锚点，`rebuildMessages` 在该位置渲染一份摘要。库里的 `acp_summary_b1/b2`（seq 388/389）排在旧工具结果之后，触发时会把摘要拉到那里。

历史离线重放报告对上账本的 120,221 和 182,045 字节，并将 #132→#133 首处差异定位到 b1 对应消息内部。重放中的 `m00376` 字节相同，两轮位置随摘要次序改变。system 87,192 + durable 31,196 = 118,388 字节，加上 wire 框架可粗估 b1 位置。`m00207` 在 #132 排在 b1 后面。两份完整历史请求原文仍未找到。本机一比一重放（原库 + 宿主会话）复现同一形状：候选三轮摘要索引均为 [4,6]、前缀稳定；0.8.2 在第二轮变为 [25,26]，首个不同字节 120,179，与账本 120,221 相差 42 字节。

步骤 10b 在 `assembleView` 为本轮生成锚点的活动块建立摘要 ID 集合。合并数据库行和客户端尾部时跳过同 ID 消息，在块锚点放置一份合成占位。在追加过滤后的尾部前记录 `tailStart`，供 `buildView` 和 `buildAnchoredView` 使用。最终位置由内核的 `pairSafeAnchorIndex` 调整。

`check-views.mjs` 覆盖锚点前、锚点后及客户端尾部的同 ID 摘要、工具对顺序、过滤后的 `tailStart` 和两轮拼接前缀。`check-fold-seam.mjs` 在第一轮折叠出站后向隔离 SQLite 写入位于旧工具对之后的同 ID 摘要行，再通过真实代理向回环网关发送第二轮。0.8.2 的摘要从第 3 条挪到第 8 条，前缀发生变化。候选版两轮各发一份摘要，均在第 3 条，工具调用与结果配对，第二轮的旧消息逐字节一致且仅追加两条消息。`check-fold-matrix.mjs` 用同一代理/网关覆盖 fold 后两轮、fastpath、fork、流式中断、重启、重复摘要位置、多块与退役、纯追加/编辑；候选 8/8，0.8.2 为 5/8（前缀、fork 父锚点、重复摘要位置失败）。详细验证见[本轮审计](audits/2026-11-27-summary-placeholder-dedupe.md)。

去重范围为本轮实际生成锚点的活动块。退役块保留其存储摘要。真实网关缓存命中仍需真机确认。

## 43. 2026-11-30：锚不上时从客户端重建折叠视图（B29）

**现象**：`session-384e9aab`（deepseek-v4.1-flash，154 步、4 轮）在 00:25:11 一次 `compress`（`m00001–m00286` + `m00288–m00395`，92% 活上下文，`degenerate-fold` 警告）之后，出站 body 每两次请求互换：136–245 KiB（35,707–65,272 tok）与 793–870 KiB（233,384–254,107 tok），到会话结束共 8 个周期。统计 requests 154 / inputTokens 21,029,245 / tokensSaved 0。

**日志证据**：坏请求各两条 `[snapshot-render] legacy fallback (block-unanchored)`，随后 `[snapshot-recovery] re-prepared once after block-unanchored; rendered=false`；每个请求都有 `[fold-reconcile] resent history drifted: 391 covered id(s) missing — reanchored 391 (391 positional, 0 by toolCallId, 0 by normalized identity)`；坏请求 `path=full plannedMessages=420 refs={missing:407,newMissing:387}`，好请求 `path=reanchor plannedMessages=4`。

**根因**：消息 id 是内容哈希（`h_<16hex>`）。宿主重渲染历史里的消息后，统一存储的行仍带上一轮哈希，`loadTranscriptBase` 的 `blockSeqs.size===0` 判 `block-unanchored`，`legacyFor` 直接 `return clientMsgs`。折叠标记兜不住：`snapshotMessages` 无条件写 `lastMessagesFolded=false`，只有 `wpHit` 命中才置回真；本次 `watermark fastpath miss (seed-stale)`，落库 `tailFolded=false`、`tailSeqs` 456 条且转位（`[417..424]+[8..411]+[414..465]`，缺 0–7/412/413），B27 的 `seqs.length*2<bySeq.size` 判据（912>466）同样不成立。

**为什么是两步周期**：全量请求把整份历史重新 ingest，下一次请求能锚上并发折叠视图；折叠视图那次只写 4 条尾巴，下一次又锚不上。

**修复（步骤 9c，`patches/client-fold.block.js`）**：HTTP 快照锚定失败且 sticky 无法复用时，在现有折叠对账完成后，从客户端列表按块的 `effectiveMessageIds` 精确选取覆盖消息。引用区间只用于核对位置，接受运行时的 `mNNNNN` 与数字格式。引用重分配时以实际覆盖 ID 定位。只有完整的本轮重锚可证明尚未编号的替换 ID。

各活动块必须有可用摘要，每块在最后一个覆盖位置使用和正常快照相同的 `acp_summary_<blockId>` 占位。现有摘要位置去重，保留的同 ID 消息沿用已存时间戳。四个 HTTP 入口均在出站估算前应用视图，成功后设置 `snapshotRenderTailStart`。证据不足时进入既有降级和恢复流程。

**验证**：`check-client-fold.mjs` 验证覆盖判断和四个入口的顺序，`check-fold-seam.mjs` 在 SQLite 存量 ID 与覆盖 ID 故意错开后验证出站摘要、工具调用结果及前缀字节。详见[审计](audits/2026-11-30-fold-client-fallback.md)。

**未替代的历史**：0.8.1 的「按覆盖区间在行集合里再找一次」仍保持删除（那一条读的仍是被裁剪的行）；本条换的是数据源（客户端消息），不是恢复旧判据。

## 44. 2026-11-30：逐条折叠诊断（B30）

压缩工具的节省量是内核估算。代理原有日志能确认最后的总字节和输入 token，但无法从总量还原每个块只匹配了哪些行，或指出哪些消息进入了最终请求。B30 在快照匹配、折叠命令、四个 HTTP 渲染入口及共享转发点记录元数据。逻辑请求体在传输编码前取指纹，因此无论传输是否压缩，都可和网关解码后的字节核对。诊断使用现有调试开关、日志位置和轮转。字段、回归和边界见[审计](audits/2026-11-30-fold-trace.md)。

按用户要求，B30 在本机状态目录增加独立 SQLite 归档。用同一 `rid` 和 `attempt` 对照入站、插件工具调用和共享转发实际发送的正文。出站保存编码前的正文及进入传输层的头，使用 `body_encoding` 区分正文自身的编码与传输编码。通过写事务串行处理过期、容量淘汰和插入，所有代理实例共享同一状态目录时使用同一上限。写入失败在普通日志中留下跳过原因。归档与 B5 的旧转储标记分别控制。

## 45. 2026-11-30：全量重发快速路径的消息身份（B31）

DSH 会为每条协议消息提供宿主 ID。代理解析时，一条助手消息可以拆成推理与工具调用两条核心消息。Stage 0 为这些分段分配对应的稳定 ID，引用表和压缩块都使用该 ID。旧持久化逻辑将绑定后的核心消息数与 watermark 的协议消息数比较。两数不同时，SQLite 会将新增窗口按内容哈希 ID 写入，引用与正文从这里开始分离。

OpenAI 快速路径命中后，Stage 0 已绑定的核心列表和原解析列表顺序一致。按原窗口的核心消息长度从绑定后列表取尾段落库，引用和快照就能用同一 ID 读取。Stage 0 未绑定时继续使用解析窗口。补丁器用固定上游语句定位此改动，重复构建检查已应用的替换体。事故回放和门禁见[审计](audits/2026-11-30-watermark-fold-identity.md)。

## 46. 2026-12-01：全量重发移除旧推理（B32）

供应商切换后的全量重发改变了推理字段和核心 ID。快照的尾部锚点仍能匹配，但它继续采用旧前缀。下一轮旧 ID 重合率低，原边界推断将这次投影变化记作宿主压缩并裁剪引用。

OpenAI 插件道在全量解析时按顺序对照统一记录中的上轮核心与本次入站。正文、工具身份和保留的推理须逐项相等，仅允许省略旧推理与追加尾部。核验通过后，对账使用已核实的 ID 映射，快照使用当前入站内容并保留原折叠锚点。相同证据用于阻止基于低重合率的边界误判。事故数据及复跑方式见 [B32 审计](audits/2026-12-01-openai-reasoning-replay.md)。

## 47. 2026-12-09：快速路径续轮复用推理重放证据（B32 补充）

**现象**：会话 `session-9ce87fd7-3c8d-40b2-a0a7-dd4983e8138d` 从 `test/deepseek-v4.1-flash` 切到另一个供应商的同一模型后，首轮全量解析已经正确重锚并移除旧推理，续轮命中 `watermark fastpath HIT T=563` 却仍写 `unannounced client history rewrite detected (199/563)`，把 827 个引用裁到 563 条，b1/b2 仍是 active，`archivedBlocks` 为空。

**根因**：`reconcileFoldCoverage` 已算出 `reasoningOnlyDrop` 并判定「fold substrate healthy」，但 outcome 仍是 `kind:"unmatched", unmatched:177`；`detectUnannouncedHistoryRewrite` 只接受 `reanchored/resend && unmatched===0`。B32 的逐项证据又被补丁里的 `wpHit===void 0` 限制在全量解析轮，续轮只剩切换前的旧 ID 参与命中率判断。首轮重锚出的新宿主 ID 也没有写入 `messageRefs.byRaw`。最后 `applyCompactionArchive` 在没有停用块时仍裁剪引用，留下 active 块 + 引用缺失的半清理状态。

**修复**：reconcile 增加 `reasoningOnlyResidual`，只在 repair 模式且剩余未匹配项全是 reasoning core 时为真；边界判断接受该结果，同时保留 `reasoningReplay` 直接证据。快速路径不再跳过 `__biliOpenaiReasoningReplay`，核验通过才抑制边界。重放出的宿主 ID 作为稳定 ID 的引用别名写入 `byRaw`，`byRef` 仍指向稳定 ID。重放行继承稳定行的 `ts`，watermark 的 head 比较忽略 bili 自己的 `ts`/`ledgerSeq`。`applyCompactionArchive` 把活动块的有效/直接消息 ID 并入保留集合，并记录 active 块全部失去引用的异常。冲突账本仍记 `id-churn-adoption`，文案改为已处理的模型/供应商切换。补丁器把 0.8.7 的旧注入作为整体替换，重建时清掉旧 `reasoningReplay` 返回行和重复参数，避免重放路径的新分类字段被短路成死代码。

**验证**：`check-fold-seam.mjs --reasoning-replay` 用宿主 ID 重分配 + 续轮 `fastpath HIT` 复现，并追加一轮再次整体换 ID 的请求（重放建立新别名、无边界、前缀逐字节一致）。保存的 0.8.7 构建 `--expect regressed-087`：`nativeBoundary:true`、`removedRefs:143`；候选：`nativeBoundary:false`、`removedRefs:0`、`newRefs:246`、前缀逐字节一致。负向用例覆盖工具身份变化、删除覆盖范围内的工具结果和整段历史替换。证据与未覆盖项见 [审计](audits/2026-12-09-model-switch-fastpath-replay.md)。

## 48. 2026-12-11：大历史 fork 的延迟解析被误判（B33）

**现象**：父会话最后请求约 67k input token，fork 首轮却发送约 657k，入出站均为 2.2 MiB；第二轮仍约 663k，直到子会话重新压缩才回到约 46k。父子关系已正确写入，已安装 0.8.8 的父关系和继承补丁也与仓库产物一致，因此不是旧补丁未安装。public fork snapshot 提前返回 `SNAPSHOT_UNAVAILABLE: multimodal or opaque content cannot be compared by text`，使后续块、引用与 pin 的继承没有机会执行。

**根因修正**：完整宿主记录未发现图片、音频或文件附件，不能将错误文案当成真实多模态证据；纯推理编码不兼容也只是排查中的假设。大于 1 MiB 的 OpenAI 插件全量重发为了避免常驻整份历史，先用 `synthesizeTopLevel` 解析外围字段并置 `messages=null`。`preparePluginWireMetadata` 在历史物化前检查 `messages ?? input ?? contents`，得到 undefined，错误地持久化了不可比较判定。`rememberPluginMessages` 又仅在请求哈希变化时重算，旧 false 可以一直保留。同一合成请求用完整解析得到 true，用延迟解析得到 false，两个构建都能复现；事故原始请求体未归档，不能称为逐字节事故回放。

**修复**：`patches/fork-wire-comparability.block.js` 对已物化历史保留原校验；对内部延迟占位从原始请求扫描全部消息跨度并逐条校验，不常驻第二份完整历史。`scripts/patch-fork-wire.mjs` 由 proxy/native 两补丁器共用，完整函数边界替换且拒绝不一致的已有块。证明版本使同哈希的旧判定在下一份真实历史到达时重算并落盘，不清空压缩块、引用或用户历史。真实附件、未知内容、解析失败和 fork 冲突仍按原边界拒绝。

**验证与边界**：`check-fork-wire.mjs` 对最终两构建检查解析策略一致、旧判定迁移及字节幂等，并支持保存的旧构建 `--expect-regressed` 对照；`check-e2e-mock.mjs --fork-only` 通过完整 native 收养和真实回环代理验证首发前已有摘要，首发 21,214 B（完整历史 1,388,828 B），覆盖八组相邻场景。分叉点切进压缩块时只能展开实际继承片段，不能采用含父会话未来内容的摘要；本条不承诺所有多模态和跨块分叉都与父末轮一样小。完整门禁与未覆盖项见 [B33 审计](audits/2026-12-11-fork-wire-comparability.md)。

## 49. 2026-12-13：会话上下文页恢复官方完整详情（W8）

**用户可见问题**：DSH NEXT 2.0.25 的会话「上下文」标签打开后空白；插件单独提供的 Web UI 和外部浏览器访问正常。

**根因与归属**：已检查该电脑实际运行版本的桌面包与窗口导航处理：会话页使用 `http://127.0.0.1:18806/__bili/...` 子框架，DSH 只允许应用自有 `dsh-app://app/` 页面作为子框架导航，因此 loopback HTTP iframe 留在 `about:blank`。这是当前 DSH 宿主策略与官方插件嵌入方式的兼容冲突，不是 B19/B21 或 0.1.219 服务端补丁导致的。官方 `billion-context@0.1.219` 客户端确实采用了 iframe 方案（合并 PR [#4086](https://github.com/ranxianglei/billion-context/pull/4086)）；官方在此前已实现、后又替换掉了原生上下文页（PR [#3886](https://github.com/ranxianglei/billion-context/pull/3886)）。DSH issue [#1223](https://github.com/anywhere-labs/dsh-desktop/issues/1223) 的 `dsh-app://app` 同源 iframe 请求标记问题由 [PR #1310](https://github.com/anywhere-labs/dsh-desktop/pull/1310) 修复并在 2.0.18-next 发布。该 PR 只认证自有窗口中精确应用 authority 内的同源 frame；当前 iframe 是 `http://127.0.0.1`，跨出 `dsh-app://app` origin，因此该修复不覆盖本问题。

**首次修复**：在 `scripts/patch-bili-client.mjs` 中恢复轻量原生路径，复用宿主 React runtime 与 status API 的 `contextView`，避免被拦截的 loopback iframe。用户实测后指出该摘要并非原版完整详情，不能作为最终交付。

**后续修正**：保留官方 `/__bili/?embed=1#/session/<sessionId>` 详情路由，并使用 DSH 主进程现有的 `dshDesktop.browser` lease。渲染器为每个 DSH 会话单独申请 partition key，创建带 `data-sidebar-browser-frame` 标记的隔离 webview，先附加 `about:blank#<lease>` 让宿主验证，再在 `dom-ready` 后加载官方详情 URL；导航失败、卸载、会话切换时销毁 webview 并释放 lease，外链交回 DSH 外部打开。没有兼容 bridge 或页面失败时才显示 `contextView` 摘要回退。没有放宽普通 iframe、webview attachment、导航 allowlist、网络分区或 DSH 主进程安全策略；设置页现有 Web UI iframe 不变。所有改动由 patcher 从干净官方 client 派生，不手改生成 bundle。

**验证入口**：`scripts/check-upstream-ux.mjs` 检查最终客户端保留官方会话 URL 和会话 ID、lease 生命周期/标记/inert bootstrap、外链处理、失败/无 bridge 回退、状态与轮询、没有被拦截的普通 iframe、幂等和部分补丁拒绝。已安装 DSH NEXT 2.0.25 的 asar 静态确认包含同版本 browser lease preload 与主进程校验实现；历史日志显示 DSH 使用动态 web 端口（如 60775），和插件代理固定端口 18806 分离。静态检查不能代替用户机器的真实详情渲染，因此未宣称视觉验收；本机后续启动后应确认完整详情、WebView 生命周期与无安全拦截。

## 50. 2026-12-13：会话详情 webview 缩成左上角（W8 二次修复）

**用户反馈**：详情页路由能够打开，但两张实测图都只在会话面板左上角显示约数百像素宽的内容，长提示被窄列折行，详细数据区不可见。独立 Web UI 路由在普通浏览器中内容完整。

**根因**：此前的测试只确认 URL、lease 生命周期和 guest 加载事件，不测实际布局。DSH 会话视图区位于纵向滚动容器，当前 active `.viewArea` 使用 `flex: 1 0 auto; min-height: auto`；插件在横向 flex slot 内渲染 `ContextWebview`，子项没有显式 `flex-grow` 和 `min-width: 0`。webview 的 `width:100%` 因父级按内容收缩而解析到嵌入元素固有宽度附近，详情页因此被缩成窄列；高度链也只依赖不确定的 `height:100%`，没有绑定 DSH 提供的会话可视高度。这是插件这次自定义 WebView 容器布局缺陷，不是官方详情数据损坏或 0.1.219 的上下文计算问题。

**修复**：会话页根容器改用宿主 `--dsh-conversation-viewport-height` 明确设定可见高度（旧宿主回退到视口高度计算，保留 240px 最小高度）；内容行及 WebView React 根、挂载点和 guest 均设 `width:100%`、`min-width:0` 与 flex 填充，内容超长时由详情 Web UI 自己滚动。官方路由、lease/隔离 partition、受限导航和失败摘要回退保持不变，不改 DSH 文件或安全策略。

**内部高度**：DSH NEXT 所带 Electron 用 `:host { display: flex }` 拉伸内部 iframe。插件的 `display: block` 覆盖了这条样式，即使外框已占满，内部文档仍会停在 150px 高。挂载点就绪后和 webview 本身都使用 `display: flex`，与 DSH 侧栏浏览器一致。

**回归**：`check-upstream-ux.mjs` 现在断言宿主视口高度绑定、slot 宽度占满、React guest 和原生 webview 在两轴伸展；生命周期测试同时核对实际传给 guest 的宽高/flex 样式。另以真实 `/__bili/?embed=1#/session/<id>` 页面检查完整详情数据，并在 DSH 等价滚动容器布局中测窗口初始尺寸与缩放后的 guest 宽高；桌面应用的最终重启后视觉验收须与自动布局回归分开记录。

## 51. DSH 兼容性提示（W9）

**需求与证据**：上游 `billion-context@0.1.219` 没有 `engines.dsh` 或 DSH peer 版本范围。dsh.so 市场矩阵截至 2026-12-12 标注该上游包在 DSH `0.2.3-alpha.2`、`0.2.3-alpha.4` 运行验证通过。两个离散测试点不能外推成连续支持区间，官方原包验证也不能当成本定制包获得认证。

**实现**：`scripts/patch-bili-client.mjs` 在会话「上下文」页工具栏增加默认收起的「兼容性说明」，键盘可展开，包含推荐 DSH `0.2.3-alpha.4`、两项上游实测记录、未实测及定制构建边界，并链接公开市场页面。文案明确安装不按 DSH 版本阻拦。当前 DSH 客户端插件上下文未提供可依赖的宿主版本字段，因此提示不冒充动态检测，也不新增 host API、最低/最高版本声明或安装门禁。

**验证**：`check-upstream-ux.mjs` 检查中英文文案、推荐/已测版本、资格边界、辅助说明可展开、外链安全属性、无阻拦表述及干净上游首次打补丁/再次打补丁幂等。离线门禁不证明实际宿主版本或本定制构建的兼容性；真机运行仍应单独验证。


## 52. 按上游验证记录自动提示 DSH 版本（W9）

**历史策略已被取代（2026-12-15）**：本节与第 51、56 节的“仅采用上游精确名单”决定由第 59 节的精确版本并集策略取代；以下保留当时需求、实现及验证边界，相关历史审计不改写。

**需求确认**：用户指定将 dsh.so 对上游 `billion-context@0.1.219` 的公开实测版本直接作为本插件提示判定依据。精确名单为 DSH `0.2.3-alpha.2` 与 `0.2.3-alpha.4`；不把两点扩展为范围。名单以外代表“未列入上游验证清单”，不表示确定不兼容，也不声称本定制构建获得官方认证。

**版本读取**：当前前端 `dshDesktop` bridge 未提供 DSH 内核版本字段，不能用 Electron 或 User-Agent 猜。初版只在代理插件目录向上查找，不能覆盖宿主内核位于另一目录树的 Electron ASAR 环境，且首次失败被永久缓存；该方案已由下述修复替代。`scripts/patch-dsh-runtime.mjs` 在 native 共用 launcher 中从 `process.argv[1]` 宿主入口解析并只读检查 `@deepseek-ai/dsh/package.json` 的身份与精确版本，使用宿主可读 ASAR 的文件系统；经独立子进程环境和既有 watcher 注册/心跳传给代理。普通 Node 不猜 ASAR 路径，代理保留有限本地查找作为 CLI 降级且不永久缓存未知。同一 PID 的有效版本冲突或不同存活宿主版本冲突返回 `null`，缺失/无效报告不覆盖已确认值，死亡宿主报告清除。只读 `GET /__bili/plugin/compatibility` 的 JSON/CORS 契约不变，不修改全局环境、不新增 DSH 主进程 API，也不触及安装规则。

**界面行为**：会话「上下文」页加载时读取一次，点“刷新”时重查。命中精确上游验证名单不提示；其他/未知版本显示可关闭的非阻断提示，保留原有手动兼容性说明与证据链接。“我知道了”按精确 DSH 版本及清单标识保存；换版本或更新验证名单后重新提示。页面仍可浏览完整会话数据，提示不拦截安装、启动或继续使用。

**验证**：`check-dsh-runtime.mjs` 从最终 runtime/launcher chunk 提取实际 helper、watcher 路由、spawn 调用和 heartbeat loop/worker，验证真实 vendor 布局与宿主目录分离、ASAR/普通 Node、精确 manifest、null 后恢复、环境 seed、注册重试、心跳重试、存活/死亡/冲突宿主、JSON/CORS 与旧 helper 迁移/部分补丁拒绝；同步 runtime 检查经 `check-upstream-ux.mjs` 接入候选替换前门禁，完整 launcher 检查接入离线门禁。原客户端 exact-match、不外推、版本隔离确认、中英文、刷新、非阻断与关闭检查保留。离线检查不代表真实 DSH 的读数和视觉验收，本轮不安装候选、不重启 DSH。

## 53. 2026-12-14：bili 设置页 loopback iframe 白屏（W10）

**问题与根因**：0.9.0 把会话「上下文」页中的普通 loopback iframe 改为 DSH 签发的隔离 webview lease，但共享设置 panel 没有一并更新。这个 panel 同时服务 DSH `settings.section` 下的 bili 设置页与 `plugins.bundle.config` 配置页，仍把 `/__bili/?embed=1` 普通 iframe 指向 `127.0.0.1`。DSH NEXT 2.0.25 拒绝该 loopback 子框架导航，故两个入口中的官方 Web UI 都停留为空白；不是代理服务未启动、bili 设置没有注册或包版本未加载。

**修复**：`scripts/patch-bili-client.mjs` 现在将完整 iframe 表达式替换为共用 `ContextWebview`，保留官方页面导航与主题/语言，设置页与 bundle config 分别申请 `bili-context-patch:settings`、`bili-context-patch:bundle-config` lease key；原设置页标题差异、六个页签、“打开 Web UI”入口与加载失败提示均保留。仍不改 DSH 源码、授权策略或上游 vendor 输入。首次补丁锚定完整属性对象并向前覆盖创建 iframe 的调用；对于已经移除 upstream banner 的成品，以 panel 的后续稳定边界识别重复应用，避免幂等检查误报。对部分标记、缺少任一 lease 配置或仍残留 iframe 的产物拒绝静默通过。

**相邻遗漏审计**：检查合并客户端全部 iframe 创建点，W8 会话详情页与 W10 两个设置入口均使用获批 lease；未发现其它 bili loopback UI iframe。共享 panel 的两个注册 slot 由生成客户端运行测试实际渲染，并点击 config 页签验证仍导航到官方 `#/config`。检查时还发现先前 `partialGuest` 负向样例的查找字符串已因参数签名扩展而过期，原 `.replace()` 不会改变候选，导致该回归检查没有真正执行；样例现确认输入已被修改，再验证缺失 helper 会被拒绝。这是测试夹具遗漏，不是新的生产代码故障。

**验证与边界**：`node scripts/install.mjs --build`、`node scripts/check-upstream-ux.mjs`、`node scripts/check-all.mjs --offline`、`npm run check:release`、`node scripts/check-maintenance.mjs` 和 `git diff --check` 的最终结果在本审计后续补记。真实 DSH 窗口中两处入口的启动与视觉显示按安装后可观察结果记录；离线假 React 渲染不冒充 Electron UI 验收。安装不重启运行中的 DSH；用户需完整退出并重开后才能确认当前进程加载到新客户端。

## 54. 2026-12-14：Windows 拆分构建跨 chunk import 重复声明

首次推送 0.9.1 候选后，GitHub Actions 的 Windows / Node 24 在拆分 dist 语法检查失败：`__biliFoldTraceContext` 重复声明。Ubuntu Node 22/24、macOS Node 24 和固定 DSH host 门禁均通过。补丁器用 POSIX `/` 分割 host path，无法识别 Windows `\` 路径对应的已有相对 import，错误地追加同名绑定。

统一用 `splitChunkModule` 规范化两种路径，再生成 esbuild 的相对 chunk specifier；fork timestamp 与 fold-trace 两个接线点均使用此函数。`check-wrapper.mjs` 直接执行真实 `linkSplitHelpers`，验证 POSIX/Windows 生成文本一致、已有 import 扩展而非重复、再次执行字节一致；旧路径逻辑在 Windows 样例确实生成两个 import。候选构建逐文件语法、冒烟与接线回归通过；真实 Windows 结果须由新提交的 GitHub Actions 确认。

## 55. 2026-12-14：WebView 失败后的迟到 lease 与导航事件

发布前独立审查发现共用 `ContextWebview` 在申请超时后只设置 failed，迟到的 lease 仍可挂载；被移除的 guest 的迟到 dom-ready 仍可导航。首次成功加载后，fail 又因 loaded 为 true 忽略后续主框架导航失败，使页面不回退且继续持有 lease。

失败状态现在阻止所有迟到挂载/导航，申请在超时或卸载后完成时立即释放；首次成功不再禁止后续失败清理。subframe 和 `ERR_ABORTED` 仍不误触发回退。精确的旧 helper 支持整体迁移，未知残缺版本继续拒绝。`check-upstream-ux.mjs` 直接执行生成客户端，覆盖超时/卸载前后完成申请、guest 移除后的迟到事件、ready 后主框架失败、忽略子框架/取消事件、订阅清理及仅释放一次，并验证旧 helper 迁移后的字节一致。

## 56. 2026-12-14：DSH 0.3 真实宿主链路适配（0.9.2）

本次不升级 bili/accelerator 来源，针对本机 DSH `0.3.0-rc.1` 隔离测试的缺口修复：

- **W5 fork**：旧 shim 只包 `agents.create(options)`；真实 controller 改为先 `SessionData.fork → sessionData.create` 写 seeded header，再 `agents.createFromData(data, options)`。因此双 AgentRegistry 入口之外，还须在可选 sessionData.create 的正常创建前补 parentSession，保证 JSONL 冷恢复也保留；不改 data 原型、不直接写库。AsyncLocalStorage 保持并发与嵌套隔离。
- **W3 runtime preset**：gate 的非注入上下文查找被 Cordis guard 拒绝并吞掉，之后没有服务迟到跟踪。可选注入先装 registry 覆盖再提供政策；使用 `cordis.original` 和 function wrapper 保留调用者上下文、资源归属和卸载恢复。不改变 isolate 字段或关闭未知插件，native off 仍按原行为。
- **W10 配置页**：共享 panel 渲染通过不证明可寻址。实际管理器使用 `ledger.bundles.has(pkg.name)` 和 `entryKey:pkg.name`，上游 key 为 billion-context，包装包则是 bili-context-patch；由 client patcher 唯一锚点重写，最终 apply/真实 ledger 回归保留旧 key 负向。
- **W3 重试码**：上游组合层完整覆盖列表，遗漏 0.3 默认 INVALID_TOOL_ARGUMENTS。新生成规则保留来源层全部码并补该项与 MALFORMED_RESPONSE，坏形状拒绝、未来码不丢，用户 profile 显式覆盖仍生效。
- **IMG-10a 独立 PI**：新 provider 子路径按独立行根 settingsPath 注册，SettingsForms 只投影 volatile 图片字段，没有 provider 身份。通过 configEditor 实际运行插件/schema/provider 证明后预算，不按 ID 猜测；旧 dict、备份/删除/冷恢复和用户后改保护保留。

版本读取 W9 已由第 52 节修复；已安装旧 0.9.1 缺少第 55 节的 lease 修复，也随完整 0.9.2 安装带入。独立编号 SF-09–SF-14 见 SELF-FIXES，逐项真实检查、完整门禁、安装和未覆盖项见 [适配审计](audits/2026-12-14-dsh-030-compat-fixes.md)。宿主门禁保留默认 alpha.4，仅显式精确 `--host-version 0.3.0-rc.1` 执行新增回归，不扩大 W9 官方名单。

## 57. 2026-12-15：自有生命周期与首次迁移遗漏

复查确认六项缺陷均在包装包自有代码，不归责于官方 bili/accelerator。独立 PI 根行扩展误把 `SettingsForms.describe()` 的活动行列表当成完整配置目录：disabled、暂时退场和另一个宿主的未知行被视为删除，导致 SF-14 原预算备份丢失。备份文件虽然使用唯一临时文件与 rename，但整个 read/merge/commit 未互斥，两个进程可正常退出并覆盖彼此的不同记录。修复须同时处理可见性、writer 归属与完整事务锁，不能仅在缺行时无条件恢复或继续删除。

fork shim 原来每个 owner 独立捕获前一个 wrapper。FIFO 销毁时第一个不能覆盖后来 wrapper，最后一个却恢复已经失活的前驱；属性只读导致安装中途失败时，清理 effect 还没登记，前面已安装的包装泄露。共享 owner 与原描述符恢复、安装事务回滚保证任意销毁顺序，并保留第三方后来包装和并发 ALS 隔离。

首次迁移只凭 JS 条件包含 `bili-context-patch` 判定跟随行，误删用户附加条件；现在按历史真实生成式识别。真实 HMR 的 module-comparison 和 pending 都说明运行期尚未完成协调，不能只检查 package-moved 后就 ready；要求包装 entry 生效，保留重试且不自动重启应用。

永久回归、来源区分和最终隔离结果见 [本轮修复记录](audits/2026-12-15-own-lifecycle-fixes.md)，独立编号 SF-15–SF-20 见 SELF-FIXES。固定官方原包的 fallback/viaFallback 错配本轮不改；不得因自有修复通过就宣称整包无已知问题。

## 58. 2026-12-15：官方 fallback 字段错配与会话详情串页（W8 / SF-21）

**来源与后续授权**：固定官方 bili npm `0.1.219` / build `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b` 的 `handlePluginStatus` 在当前 conversation 无状态而转取 latest 时返回 `fallback: true`。官方客户端 parser 只读 `viaFallback`，官方 `sessionOurs` 也已经存在，并以 fallback 标记决定是否核对 conversationId。字段错配使另一会话可能被当作当前会话；本 fork 的完整详情 WebView 接入放大为同用户其他会话详情可见。这不是 fork 新增 parser/sessionOurs，也不是第 57 节的自有修复。本轮未查询 latest、未升级 vendor，不声称已核查官方最新主线。

用户已单独授权本地修复，官方等价实现后切换；上一轮「只修自有」审计的 fallback 未修结论保持历史事实，只追加后续引用。

**缺反向索引的后续校正**：主线程执行真实 route 时确认 `resolvedConversationId = conversationIdForSession(latest.id) ?? conversationId`；latest session 无反向 conversation mapping 时，响应可回填请求 host-A，实际 latest 却属于 B。因此单靠 conversationId 相等不能放行 latest fallback，声称同 host 的 fallback 也必须拒绝，缺反向索引不是归属证明；不修改后端 wire。

**本地实现**：在 `scripts/patch-bili-client.mjs` 将 parser 规范化为 `viaFallback = o.fallback === true || o.viaFallback === true`，布尔 true 之外不作 truthy 转换；冲突旗标遵循 OR。最终 guard 为 `hostSessionId === void 0 || status?.ok === true && status.viaFallback !== true && status.conversationId === hostSessionId`：已知 host 一概拒绝 latest fallback，包括声称同 host 的响应，只接受有效、非 fallback、exact conversation 匹配；非 fallback 旗标不代替身份核对。缺失、畸形或其他 conversation 均拒绝，无 host 保留原全局 latest。`framed` 除原条件外要求有效 status 且 `status.sessionId === sessionId`；失败后不可继续显示陈旧 guest，切换/刷新晚到不得重新挂载旧会话。无数据、首包等待、旧代理、外链、获批 lease/初始 inert 文档/导航和释放边界不放宽。

**永久回归**：`scripts/check-upstream-ux.mjs` 串联固定官方真实 route 输出 → 最终客户端真实 parser → 实际 contextPanel 动态渲染，检查 foreign/已知 host fallback guest 0、非 fallback 同 conversation guest 1。追加真实后端无 conversation mapping 回填 host 和声称同 host fallback 拒绝的负向，覆盖 missing/malformed/false/legacy/conflicting flags、缺失/畸形 conversationId、无 host latest、status/sessionId 不一致、会话切换/刷新晚到和失败清理，并保留原等待/无数据/旧代理/外链/lease 用例。补丁门禁须有 exact old migration、最终产物字节幂等、partial/duplicate fail-closed 和同一动态链路的固定旧行为负向；不能以正则命中、手写等价猜测或 already patched 代替实际链路。

**官方替代条件**：锁定官方版本及完整 commit/build 来源，去掉本地块后在最终产物通过同等动态正反及幂等门禁，才切换官方实现；保留 W8、SF-21 编号、来源和 test 映射。不凭版本变化或 anchor 漂移认等价，不删除故障回归。

**执行与验收边界**：版本仍为 0.9.2，仅仓库修复、候选生成与隔离测试，不安装/重启/发布，不提交/推送。实际检查、重复构建标识、正式 profile 指纹与资源清理结果据实记录；真实 UI、长期和断电尚未完整验收。完整后续记录见 [会话 fallback 修复审计](audits/2026-12-15-session-fallback-fix.md)。

## 59. 2026-12-15：已验证支持范围采用精确版本并集（W9，0.9.2）

用户明确将 W9 的支持范围改为「上游公开验证通过的精确版本 ∪ 本定制版本地测试通过的精确版本」。当前仅 `0.2.3-alpha.2`、`0.2.3-alpha.4`、`0.3.0-rc.1`：前两项沿用 dsh.so 对上游 0.1.219 的公开 L5 记录，rc.1 依据本定制版既有本地测试记录。来源和测试覆盖边界见 [MAINTENANCE 第 5 节](MAINTENANCE.md#5-环境与新电脑接手)；不称官方认证，不外推 alpha.3、rc.2、0.3.0 正式版或连续区间。

命中并集不提示；未知或未列入本插件已验证支持范围的版本显示可关闭、非阻断提示，不推定不兼容、不阻拦安装或使用。UI 不额外强调两类来源区别，保留手动说明与证据入口；确认按精确版本和支持清单标识保存，清单变化须重新判定。第 51、52、56 节仅采用上游名单的历史决定被本策略取代，历史审计保持原结论。

默认 host 门禁仍固定 alpha.4，rc.1 仍须显式 `--host-version 0.3.0-rc.1`，产品支持并集不等于维护门禁默认接受范围。版本保持 0.9.2，不创建新版本；本节只登记需求和映射，不代表本轮检查通过或安装完成。用户已授权完成后安装本机 DSH，构建、检查及安装由主线程执行并据实记录，文档子任务不执行这些操作。

## 60. 2026-12-15：0.9.2 发布前复核与门禁补全

用户进一步授权提交、推送与发版。发布前定向复核发现自有边界遗漏，登记 SF-22–SF-24：已有 PI 备份后用户改值、备份提交失败会丢 pending 最新恢复基线；fork 开始后新 owner 加入且旧 owner 销毁会 disable 唯一父上下文；正常 heartbeat worker 固定首次 workerData，使首次未知不能恢复。修复须分别保留最新有证据基线与其他 owner 更新、在途血缘和末 owner 停止注入语义，以及能读取 ASAR 的宿主更新同一 worker，不能改上游、放宽证明或仅用锚点检查代替动态回归。

门禁同时补全两个精确宿主 CI 样本 alpha.4/rc.1。Windows 的 fixture 使用 `node:os.tmpdir()` 而非硬编码 `/tmp`；首轮 Windows 全量在 `check-wrapper.mjs` 重复候选构建触及原 45 秒时限（此前首次构建与其他平台通过），将 Windows installer 子检查上限设为 120 秒，其他平台仍 45 秒、外层门禁不变，不减少候选检查或跳过 smoke。首轮 CI 的 macOS、Linux Node 22/24 与两个 host 成功，但 Windows 失败，因此没有据此打标签或发布。

实现、固定旧行为负向、最终全量与 CI 结果、标签和 Release 交付证据均追加到 [W9 与发布复核记录](audits/2026-12-13-upstream-driven-compat-warning.md)；原审计和安装事实不追溯改写。本轮发布不重新安装或重启用户 DSH。

## 61. 2026-12-16：PI 五项同步与纯字节超限的批次（0.9.3）

本机 PI 日志中的逐张退役由两个独立原因造成。包装包只映射三项字节/像素参数，漏了 PI 已支持的图片数与批次，故全局 20 / 15 没有同步；即便补齐，宿主的 `countQuantum` 也只对数量超限生效，纯体积超限仍按最低数量逐张退役。后者由原生错误处理精确执行 N，不是把一批拆成多次。每次新 `image/offload` 都会改变旧消息 projection，导致缓存前缀反复变化。

用户授权在包装包解决：`lib/defaults.js` 为两种 PI 配置同步全部五项，默认总图片预算改为 3584 KiB（3.5 MiB）；`lib/image-offload.js` 前置处理已核实的 PI 预算失败，把最少 N 向上取整到当前全局批次，按当前可卸图片封顶，按失败 source 顺序选择并一次追加宿主标准退役记录。正常请求和摘要恢复共用逻辑，既有 frozen failure 不改，成功后不再进入默认退役。每次失败重新读取配置；取消、未知错误、坏配置及销毁沿用原处理。原生 projection 负责重试和冷恢复；IMG-12 出站还原边界保持原样。

数量/批次新增到备份字段后，历史 unnamed 记录仍固定按旧三项补名，不能拿新五项长度识别旧文件。既有 disabled/暂缺行、writer 归属、锁、用户后改与 pending 保护保留。UI 默认、重置、说明、候选复制和构建标识同步到 0.9.3。

`check-image-offload.mjs` 保留精确旧宿主函数作单张卸载负向，`check-image-offload-host.mjs` 执行所选真实 PI 适配器/预算/Cordis/projection，固定附件和模型传输边界。两者接入 offline 与所有 host CI 样本，后续新版 DSH 先跑真实功能回归再登记支持。覆盖一批、两批、不足一批、数量与纯字节超限、摘要顺序、重复 occurrence、取消、冻结错误、连续追加、冷重放和卸载；详细实测和安装见 [本轮审计](audits/2026-12-16-pi-image-offload-0.9.3.md)。未因此提交、推送、发布或重启应用。

## 62. 2026-12-17：压缩与图片默认写入继承 HMR 事务（SF-27）

本机 DSH 0.3 启用包装包后，压缩默认与 `llm-pi-ai providers.nim` 图片预算同时报 `HMR transactions cannot be nested`。宿主 ConfigEditor 会为每次 Settings 写入调用 HMR 的 `runExclusive`；包装包在首次启用、ready Promise 和 settings/adapter 事件之后用 `queueMicrotask` 安排默认写入，异步回调却继承了原 HMR 的 AsyncLocalStorage 标记，即使原事务已完成仍被当成嵌套。这是本包装包后台排队的遗漏。已有检查的配置编辑替身未经过该队列，无法发现此错误。

`lib/defaults.js` 在安排两个后台 flush 的微任务时调用可选 `hmr.executing.exit`，只让独立后续任务退出继承上下文。Settings / ConfigEditor 仍持有实际串行队列、文件锁和版本核对，真正嵌套仍被拒绝；不改宿主文件、压缩算法、渠道匹配、显式值或 PI 五项默认值。旧宿主没有该接口时沿用原排队。

本机安装引发的真实 HMR 又暴露旧实例的恢复路径：PI restore 正在当前 HMR 事务内，直接写 Settings 会嵌套；若仅退出标记而继续 await，则当前事务等卸载、卸载等排在它之后的写入。HMR 卸载分支先停止 watcher/新任务，交还当前事务，再从退出标记的后续任务等待 idle 并执行原恢复。普通卸载仍等待；备份锁、在途写入记录和新 owner claim 保护不变，不新增定时器。

真实模块再次重载还出现同进程备份锁超时。完整读改写虽受文件锁保护，两个 ESM 实例仍各自争锁；旧写入超过两秒，新实例就提前放弃 claim。`withPiBackupLock` 在文件锁外先按规范路径进入同进程共享队列，新旧模块使用同一队列；队列结束清理，文件锁与跨进程接管证明保持。

`check-settings-hmr-host.mjs` 执行固定真实宿主的 HMR 队列、ConfigEditor 独占写入、SettingsForms、Loader 和 PI 插件，只有临时持久化与 profile composition 使用替身。旧 defaults 同时复现两条生产错误，仅排队修复的中间版另复现恢复报错；恢复修复的中间版再复现锁超时。最终十项覆盖首次启用、事件新增渠道、显式 false/gzip、版本冲突、活配置 br、全部 PI 路由、普通/HMR 卸载、在途写入、实例交接、跨模块慢写入及 claim/队列清理。它接入显式 rc.1 完整 host 与现有 CI；旧版 host / 完整 offline 继续运行。实测记录与实际运行边界见 [本轮审计](audits/2026-12-17-settings-hmr-defaults.md)。

## 63. 2026-12-17：已恢复 ID 变化仍弹压缩警告（SF-28）

账本仅有 `id-churn-adoption`、最新事件 `0 unmatched` 且没有压缩边界时，官方 0.1.219 的 Web 分类仍把它算进残差 `signalN`，点亮“未确认信号”并给出关闭自动压缩/开新会话的通用建议。此前 B32 只纠正了会话诊断建议，没有同步横幅，也保留了“外部改写”头部。

`patch-conflict-adaptation.mjs` 同时修改两个展示函数：已恢复的 ID/model 适配计入静默分类，纯适配说明已恢复且无需处置；混合账本按剩余真实改写、孤块、原生或第三方证据告警。账本、折叠、引用、请求与缓存决策不改。完整旧函数迁移、当前字节幂等和部分/重复补丁拒绝在 `check-upstream-ux.mjs` 中运行，固定旧分类动态复现 20 条误报。

## 64. 2026-12-17：SQLite 时间戳漏读导致持续重存（SF-29）

同一会话的时间已经保存在 `messages.ts`，但 `BatchedViewVerification` 只解析移除了 ts 的内容 JSON，抽样始终报 `fields: ts`；漂移 latch 使每次保存都走 full，三次不收敛后冻结 JSON 副本写入。单进程、单数据库即可复现，不需要第二个 writer 或压缩器。

`patch-storage-timestamps.mjs` 在校验读取器带回有限的列值，含 0；缺列不造时间，旧正文时间继续可读，正文哈希、存储格式及既有 digest 归一化保持。没有输入时间戳时只对齐存储已有的首见时间，不误报这类缺省元数据；正文差异仍检出。正式恢复读取器不改，显示时间仍以已保存的 `tsStamps` 与可见性证明为准，避免开启时间显示时给旧消息套用存储首见时间。干净抽样沿现有逻辑解除 latch 并恢复 delta。`check-storage.mjs` 用真实隔离 SQLite 验证往返、冷重开、50 轮有时间戳/25 轮无时间戳追加、冻结解除、真实 digest/正文变更和精确迁移；不通过一律忽略 ts 或关校验获得通过。事故、来源、最终门禁与安装边界见 [本轮审计](audits/2026-12-17-conflict-adaptation-storage-timestamps.md)。

## 65. 2026-12-20：删除像素还原，保持压缩块与宿主退役衔接（0.9.4）

继续检查连续批次时，固定 bili 的 Responses 拆段转换先删除未知 item/text 字段，本地退役证明因此误接受；仅收紧证明无法找回已经丢失的证据。修复后字段不完整的内容使用原有 whole-item 转换。真实代理又确认 `patchTextParts` 合并文本时删除后段字段，现保持带侧车的原始各段，标签前后缀作为独立文本段；无法唯一定位原文时按原有错误路径降级。完整门禁的严格原段断言还发现单段 part 绑定直接写入标签，可能偏移 annotations；绑定也须核对原生字段，带侧车的单段使用 whole-item 路径。普通无附加字段的转换与合并保持。新增最终函数、真实代理和 240 组有序分批检查，证据与结果见 [连续复核](audits/2026-12-21-retirement-continuity-review.md)。

2026-12-21 再次复核补齐两处边界，见 [复核证据](audits/2026-12-21-retirement-edge-review.md)。PI 启用 `requiresAssistantAfterToolResult` 时在工具与图片载体间插入固定助手过渡消息，原工具 run 误把它当成普通历史而拒绝合法退役；现在以完整工具/图片联合证明处理该固定纯文本形状，按当前投影保留或空置原消息，补偿已证明的消失数。普通助手与带侧车消息不获得省略资格。

另将用户/工具两处分散的第一个 `]` 截断替换为完整原生占位解析。normalized copy 的路径是 JSON 引号内字符串，括号和转义引号不结束占位；同时核对固定说明、尺寸、媒体格式与扩展名。仅有相同身份前缀的任意后缀不能隐藏覆盖编辑。函数及真实代理检查覆盖这些正反路径，原摘要/ref 和 B28 存储诊断保持，源图片不回填。

同日继续检查证明的反面，补齐退役前的完整原生说明：只匹配 preview 开头会误把删除普通文字视为退役。身份改按规范 JSON 名称与末尾附件 SHA 分界，不再按名称里的 SHA 次数猜测。Responses 的消息和文本字段完整核验，未知侧车不进入 canonical 文本重建；异常 occurrence 在安全整数范围外直接拒绝，避免分配循环不前进。前两项以真实代理/SQLite 负向复现，正常 JSON 名称与异常整数由最终函数检查，完整验证见 [证明复核](audits/2026-12-21-retirement-proof-review.md)。

会话 `939c91bd-142d-4e03-8e2a-7bfc0442f098` 的日志有 22 次图片预算退役，每次 10 个 occurrence；大量图片来自同一消息或重复附件。0.9.3 自有还原缓存有两个可复现问题：每张图片单独复制 content 数组，却要求多图占位共用同一个数组对象；缓存只以会话、协议、SHA 寻址，同附件在后续消息出现会覆盖先前消息的证据。现存检查只覆盖小样本与容量，不能证明多图和重复附件都能还原。日志没有完整 bili 每次出站体，不能把所有低命中或 DEAD ref 都归于这两项。

用户明确要求删除还原、DSH 退役后跟随退役，并衔接旧压缩块。只删发送 helper 会让“说明 + 图片”两条 core 变成一条文本，原 ref/块覆盖因 ID 漂移可能被当作历史改写。当前方案不保留新的图片缓存，以同会话完整有序 core 历史和当前投影证明变化：逐个 wire 消息匹配完整附件身份和 occurrence，未退役图片、非图片正文与工具身份保持精确，兼容已允许的旧推理省略。多图和相同 SHA 按消息/位置处理。说明 core 留作空的内部行，原图片 core 承载当前宿主占位并删除所有图片侧车；四协议序列化过滤空行。

证明成功后，以当前 core 行和原块 effectiveMessageIds 调用原 `assembleView`。摘要、blockId、覆盖和双向 ref 不重写；已压缩图片仍由原摘要表示，未压缩图片保留当前占位。证明不足、真实编辑、覆盖缺行或重复时，不进入这条摘要例外，使用当前内容与原有严格对账；不能凭相同 ID 复用失效摘要。未覆盖图片首次退役可以改变前缀，不能承诺消除这次真实变化；其后同投影续聊和冷恢复按完整字节前缀验证。

`scripts/patch-host-image-retirement.mjs` 从固定 0.9.3 helper 的 SHA 校验后整体移除还原、首次/重试调用和跨 chunk 引用，未知/残缺旧形态拒绝；两个新块分别承载证明和当前行视图。IMG-13 拆为 `upload-limit.block.js`，保留四种上传 413/回滚回归。旧键仅兼容识别后忽略，环境变量失效，UI 仅保留五项预算。原还原正向用例被明确删除后的负向与多图/重复/部分退役、现存块、重启和再次压缩等价替代；B9/B10/B28 的安全回归和 IMG-10a 批次回归继续执行。来源与实测见 [本轮审计](audits/2026-12-20-follow-host-image-retirement.md)。

实际代理回归补齐纯图片消息的部分重复退役：宿主重用原 ID 时不覆盖原 ref 归属；六条 core 的短会话首次压缩后没有顺序提示，但完整原文仍在 SQLite，按完整有序 live 行继续核验。该场景保持压缩前后已有摘要与剩余活图的整个 wire 不变，不把缺提示当作历史丢失；缺行、坏顺序和真实历史变化仍拒绝特殊复用。

用户随后要求用原事故 ZIP 验证，真实 PI 转换暴露了初版遗漏：195 个源图片 occurrence 来自工具结果，PI 将其像素移入工具结果后的独立 `user` 载体。全部退役时该载体消失，后面消息的 wire 序号整体前移；仅匹配同一用户消息内说明/图片的实现会拒绝证明，触发旧对账并改变覆盖。当前工具 run 联合核对正文/身份、附件与图片载体，退役占位保留在工具正文，空载体 core 保留原 ID/ref 并在出站过滤。另修复追加载体的生成 ID 冲突：宿主当前 occurrence 计数重用原空载体 ID 时，为新载体/图片生成新的无冲突 ID，不能覆盖原引用或把新图别名到旧图。

外部回放先在旧本地候选上复现 seq 766 的覆盖漂移，补齐工具路径后再在 seq 816 复现追加载体 ID 冲突；这两项分别有最终函数和实际代理的永久回归。seq 2889 的摘要保持原值，但摘要前一条未覆盖工具图片退役、图片载体消失，前缀发生一次合理变化；检查原摘要、覆盖和旧引用，以及其后完整追加/冷恢复前缀，不将首次真实退役变化伪装成缓存保证。回放入口、精确来源和最终结果见上述审计。

实际存储检查还复现退役衔接新增的 `byRaw` 别名没有正文行，虽然旧块/引用和出站已保住，仍产生 B28 缺行告警。证明结果已使用原 canonical ID，无需另写这些别名；保留旧映射并核对冲突，取消额外写入。永久函数检查完整引用表不变，实际代理/原日志逐轮核对 `bili_ref_body_status` 没有 `missing` 并拒绝 `ref-body gap` / `DIGEST DRIFT`，不修改诊断分类或删除旧引用以掩盖问题。

补验的第三项问题是额外 `byRaw` alias：原 core 已按完整证明保留 ID，却再次为当前 host 投影制造没有正文行的别名，引起 B28 的 `ref-body gap`。取消这类多余写入，继续保留旧引用及别名冲突检查。函数回归核对整个引用映射，实际代理和原 ZIP 回放查询 `bili_ref_body_status` 无新增缺行；存储保护和诊断不降级。
