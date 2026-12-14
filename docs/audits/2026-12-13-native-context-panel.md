# DSH NEXT 会话上下文页白屏修复审计

日期：2026-12-13  
范围：插件仓库 `billion-context-patched`，并按用户授权安装至本机 desktop profile；不修改 DSH Desktop 仓库，不启动或重启 DSH。

## 现象与结论

DSH NEXT 2.0.25 中打开会话「上下文」页为空白；同一代理的 Web UI 可直接打开，外部浏览器也能访问。运行中的标签页由插件客户端创建 `http://127.0.0.1:18806/__bili/...` 子框架；实际桌面包的子框架导航检查阻止该 loopback HTTP URL，iframe 因此保持 `about:blank`。

结论：这是**DSH 桌面子框架安全策略与插件采用的嵌入方式之间的兼容问题**。页面空白不是模型请求、上下文数据计算或 B19/B21 服务端补丁造成的。上游官方 `billion-context@0.1.219` 当前客户端也用 iframe，所以官方包在这类宿主策略下会遇到相同显示问题；这不等于官方插件在所有 DSH 版本/运行环境中都坏掉。

相关公开依据：

- 官方 PR [#3886](https://github.com/ranxianglei/billion-context/pull/3886) 最初加入 DSH 原生 Context tab，读取 `/__bili/plugin/status` 的 `contextView`，直接由 DSH React runtime 渲染。
- 官方后续 PR [#4086](https://github.com/ranxianglei/billion-context/pull/4086) 按维护方向将该标签改为嵌入 Web UI 自己的会话页，即当前 `0.1.219` 所采用的实现。
- DSH issue [#1223](https://github.com/anywhere-labs/dsh-desktop/issues/1223) 的 `dsh-app://app` 同源 iframe 请求标记问题由 [PR #1310](https://github.com/anywhere-labs/dsh-desktop/pull/1310) 修复并在 2.0.18-next 发布。该 PR 明确只认证精确应用 authority 内的同源 frame；本次 loopback `http://127.0.0.1` 属于另一 origin，因此这个官方修复不直接覆盖当前情况。

## 修复内容

- 维护入口：`scripts/patch-bili-client.mjs`。每次构建从干净的官方 `dsh-native-client.js` 派生客户端；官方 vendor 输入保持原样。
- 会话上下文标签改为使用宿主已有 React runtime 原生渲染 `contextView`，不再创建 loopback Web UI iframe，也不依赖 iframe 可用性探测。
- 状态请求继续按当前 host session ID 请求 `/__bili/plugin/status`，10 秒轮询；组件卸载清理定时器并忽略迟到响应。保留手动刷新和“打开 Web UI”按钮。
- 分开显示首次请求前等待、正常上下文卡片、当前版本尚无数据、旧代理未返回 `contextView`、请求失败等状态。
- 设置页中的 Web UI iframe 不变；不修改 DSH 导航/安全策略，不新增 React 或其他依赖。

## 回归检查

`scripts/check-upstream-ux.mjs` 对最终合并客户端检查：

- 原生 `contextView` 状态解析和卡片渲染；未知分类/事件键不会破坏渲染；
- “旧代理缺字段”与“当前代理显式无数据”可区分，首请求等待分支优先；
- 会话组件不含 iframe、iframe 探测或旧 iframe 门闩；轮询卸载时清理并抑制迟到结果；
- 补丁可重复应用；部分补丁被拒绝；官方设置页保留原有页面。

## 验证结果

- `node scripts/install.mjs --build`：通过；从干净官方 vendor 客户端生成候选，维护入口报告已应用 native context、移除上游横幅及文案适配。
- `node scripts/check-upstream-ux.mjs vendor/billion-context/dist/index.js lib/client.js vendor/billion-context/dist/agent/dsh-native.js`：通过。新增 W8 断言在真实合并客户端上通过。
- `node scripts/check-all.mjs --offline`：通过，20 个离线检查入口全部成功；mock E2E 46 项通过、零跳过（本地 gateway HTTP 117 次、WS 5 次）。
- `check-maintenance` 最终检查为 59 个稳定 ID、49 篇文档及 192 个本地链接，全部通过。

静态/离线检查不能替代 DSH NEXT 2.0.25 的真实页面和自动更新联动验证；当前 profile 已安装候选，但尚未在真实应用页面确认渲染。本次没有启动或重启用户 DSH。


## 本机安装记录

- 安装目标：`~/.dsh/profiles/desktop/plugins/bili-context-patch`，版本 `0.9.0`；内置官方基线 `billion-context@0.1.219`。
- 构建标识：`5b37be4ef79f3a2aeabbd7199c0891bc945040ef5322fc1ec383487e125b8fc5`，与仓库候选一致。安装目录共 259 个交付文件；除安装器写入本机元数据的 `package.json` 外，其余 258 个文件逐文件 SHA-256 均与候选一致，无缺失或多余文件。安装前备份保留了旧 `0.9.0` 构建标识 `5ce827aa37a824be72bffa0295e79d2bd9813daadfb93d3c6af5b9e1dddca7e2`。
- profile 已有插件依赖、列表项和配置接线；安装器报告 `profile: already wired`、`profile patch: already wired`，未迁移或改写用户配置，`node_modules/bili-context-patch` 仍指向该插件目录。
- 安装前完整备份：`~/.dsh/backups/bili-context-patch-0.9.0-pre-native-context-20261213/bili-context-patch`。
- 正式安装器的候选 smoke 检查通过；安装后再对实际安装目录运行 `check-upstream-ux`，其中原生上下文页渲染、状态兼容、轮询清理和补丁完整性检查通过。
- 未启动或重启 DSH，因此真实 2.0.25 会话上下文页仍待用户重启后实测；本记录不把静态验证描述成真实界面验收。


## 后续修正：恢复官方完整详情页

用户在本机确认安装后虽然不再空白，但显示的是 W8 首次修复增加的 `contextView` 汇总卡，缺少原版 Web UI 中的详细会话数据。该反馈说明“原生卡片能显示”不等于目标已恢复；汇总卡只能做兼容回退，不能取代详情页。

### 方案

- 保留官方原生 client 的 `/__bili/?embed=1&lang=...#/session/<sessionId>` 详情路由。
- 使用 `bili-context-patch:session:<sessionId>` 为每个会话单独申请 partition key，再通过 `dshDesktop.browser.acquire(workspaceKey)` 向 DSH 主进程申请 lease；创建标记 `data-sidebar-browser-frame="webview"`、partition 和 lease name 完全匹配的 `<webview>`，只从 `about:blank#<lease>` 初始文档附加。等 webview `dom-ready` 后，再调用 `loadURL` 前往官方详情地址。
- 主进程现有的 attachment 校验与安全 webview policy 保持原样，不回退到普通 iframe，不开任意 Electron 能力，也不改 DSH 源码。webview 在组件卸载、会话切换或加载失败时移除并释放 lease；guest 请求开新窗口时交还宿主的外链处理。
- 详情页加载失败或宿主没有兼容 browser bridge 时，用 API 提供的 `contextView` 汇总回退，并告知用户可以用顶部按钮打开完整 Web UI。

### 宿主兼容性核对

- 静态读取安装的 `/Applications/DSH NEXT.app` 2.0.25-next `app.asar`：preload 暴露 `dshDesktop.protocolVersion: 1` 及 browser `acquire`/`release`/`onOpenRequested`；主进程注册相应 IPC，webview attachment handler 要求主进程签发的 lease、`about:blank#<lease>` 初始 URL、相同 partition，并强制 `sandbox`、`contextIsolation`、`webSecurity` 与网络隔离。webview 主框架只接受无凭据 HTTP(S) 且非应用 Host 端口的导航。
- 历史 DSH host 地址由启动时动态分配（日志示例 60775），与 bili 代理的 18806 不同；应用安全规则保留并继续禁止访问当前 DSH Host authority。没有运行中的 DSH，因此本轮未测新 profile 的实际动态端口或 WebView 页面视觉效果。

### 回归与结果

- `scripts/patch-bili-client.mjs` 从干净官方 client 派生详细页 webview 路径；不改官方 vendor 输入及生成 bundle 手工文件。
- `scripts/check-upstream-ux.mjs <candidate index.js> <candidate lib/client.js> <candidate dsh-native.js>` 通过。新增运行时测试覆盖 lease acquisition、inert bootstrap、marker/name/partition、dom-ready 后详情 URL、会话路由、外链转交、成功后卸载释放、无 bridge 与加载失败摘要回退及不重复释放。
- 本修正首轮构建通过完整 `node scripts/check-all.mjs --offline`（20 个入口；mock E2E 46 项，零跳过）并已安装至 `~/.dsh/profiles/desktop/plugins/bili-context-patch`。首轮构建记录的客户端哈希为 `3066b8eaa9d07fc2ac41c2b1635fdb9f9b85cdb34c18410da90dbe4bf59044a1`；后续重建版本见下方最终复核。安装器报告 profile 与配置接线已存在，没有改用户配置；没有启动或重启 DSH。

### 最终安装产物复核

- 复核时本机已安装版本为 `0.9.0`，`patchBuild.id` 为 `e0f2acdc0fb8cf55d254cc03f7b9e31874e8d4420606bfbe83ffc2bb33a70e8a`，与仓库 `package.json` 一致。
- 安装目录和仓库候选的 `lib/client.js` SHA-256 均为 `d4fd5ebd85271c3dcbaf113993a4593e843b6adeb9e1c4a5396d8c0aa9f297ba`；`vendor/billion-context/dist/index.js` SHA-256 均为 `826e00febb0d6271c2ac9976f3d49d72960ef5571fc62cfdc74fa71c8fe6da52`。
- 已在实际安装目录执行 `check-upstream-ux`：通过，确认完整会话路由、DSH WebView lease、降级摘要与加载失败回退均在当前安装产物中。
- 最终候选再次执行 `node scripts/check-all.mjs --offline`：20 个检查入口全部通过；mock E2E 46 项通过、零跳过。
- 仍未启动或重启 DSH；最终详细页的真实 WebView 加载和视觉呈现尚需你下次打开 DSH 后确认。

### 尚待本机确认

完整详情页需要 WebView 在该 profile 的实际隔离网络中访问本机插件服务。安装候选后重开 DSH/新会话实测若不能加载，应依据 WebView 的实际拒绝日志与 URL 逐项排查；不能通过放宽 host-origin denylist 来绕过。
## 二次修复：会话 WebView 只占左上角窄框

### 现象与根因

用户实测两张图确认：官方详情路由已加载，但页面只占会话区域左上角的窄列，提示文字被挤成竖向折行，详情内容不可见。此前门禁只检查了路由、lease 生命周期和 `did-finish-load`，没有检查实际布局尺寸，这是验证缺口。

对照 DSH NEXT 2.0.25 自带的会话布局：`conversation.view` 位于纵向滚动区，active `.viewArea` 使用 `flex: 1 0 auto; min-height: auto`；插件又把 `ContextWebview` 放在横向 flex 行中，但没有给子项宽度增长和 `min-width: 0`。因此 webview 的 `width:100%` 没有可确定的宽父级，guest 按自身固有尺寸收缩，和截图中的小窄框吻合。高度则只依赖自动高度链里的 `height:100%`，没有绑定宿主实际会话视口。

截图中的橙色文案是旧会话升级到 0.1.219 后的兼容提醒；它本身不是布局异常或数据损坏证明，修复尺寸后仍可能正常出现，但应能在完整宽度下阅读。

### 修改和验证

- 将插件根视图高度绑定到 DSH 提供的 `--dsh-conversation-viewport-height`，提供旧宿主回退与 240px 最小高度；会话内容行、React WebView 根、挂载点和 guest 明确填满宽度并允许 flex 收缩/增长。详情自身继续负责长页面滚动；未改 DSH 安全策略、WebView lease 或隔离分区。
- `check-upstream-ux.mjs` 增加宿主视口高度、满宽 slot、guest 两轴扩展的断言与运行时样式检查。
- 使用本机真实 `/__bili/?embed=1&lang=zh#/session/<sessionId>` 详情页做浏览器布局检查，外层按 DSH `conversation.view` flex/scroll 结构承载：窗口 1800×934 时 guest 为 1800×882；将外层改为 950×620 后 guest 自动变为 950×568。两种尺寸下均确认“用量统计”等详情数据已加载，内容无横向溢出；详情文档通过内部纵向滚动浏览。浏览器布局复现器中的旧样式对照将 guest 挤到 300px；这不是在 DSH Electron 进程内直接测得的旧 guest bounds。
- 最终 `node scripts/check-all.mjs --offline`：20 个入口通过；mock E2E 46 项通过、零跳过。已安装目录上的 `check-upstream-ux` 也通过。

### 安装与真实应用边界

- 已安装版本仍为 0.9.0；本次 `patchBuild.id`：`0581e5ee09b53793a2bbd24dd2419f60a722517e847a3bfcb07aaac2d6a91b34`。安装目录和候选各 259 个文件，只有安装器记录上游版本/仓库路径/生成时间的 `package.json` 有元数据差异，其余文件一致；profile 依赖和配置接线已保留。
- 安装时 DSH NEXT 已运行。没有强制关闭或重启用户应用，因此它当前进程仍可能在用安装前的客户端；本次浏览器尺寸检查也不冒充 DSH Electron WebView 的最终视觉验收。**必须在下次完整重启 DSH 后再确认真实窗口**；如果仍窄，再按新 WebView 的实际 computed bounds 继续定位。

## 三次修复：Electron 内部页面仍只显示 150px 高（2026-12-13）

### 新的实测与更正

用户再次截图显示：宽度已经恢复，但提示卡仍只露出上半段，随后出现的会话信息页也只显示很短一截。上节的 Flex 行宽度与宿主视口修复没有覆盖 Electron `<webview>` 的内部页面高度；此前用普通浏览器只测到了外层容器，因此关于“guest 已填满高度”的结论不成立，不能作为真实显示正常的依据。

只读检查当前 `/Applications/DSH NEXT.app` 的 Electron Framework 后确认：DSH 所用 webview shadow host 通过 `:host { display: flex; }` 提供布局，内部 iframe 仅设置 `flex: 1 1 auto` 和 `width: 100%`，没有显式高度。插件却在 React 行内样式中把 webview host 指定为 `display: block`，覆盖了 Electron 的 flex host 样式；内部 iframe 因而保留 Chromium 默认的 150px 高度，父层即使很大也只显示这段。这与用户图中“顶端卡片显示、下面空白、内容被截断”相符，是插件 WebView 样式与 DSH Electron 内部实现不兼容，不是官方 0.1.219 上下文数据或会话内容丢失。

### 修复与可复核验证

- webview guest 使用 `display: flex`，不再覆盖 Electron 的内部撑开机制；加载完成后显示的挂载节点也改为 flex 容器。
- `patchBiliClientBundle` 的已修复识别现在要求完整 webview helper 字节存在，避免把漏了布局修复的半旧实现误判为已完成；检查加入 flex host 样式断言以及把它退回 `display:block` 时必须拒绝的负向回归。
- 读取本机真实详情路由，确认 DOM 已有会话统计数据。随后用浏览器对照 Electron 的实际 shadow host 与内部 iframe CSS：外层 `1000×700` 时，host 为 block 的 iframe 实测 `1000×150`；改为 flex 后为 `1000×700`。这是复现 Electron 内层布局规则的浏览器行为测试，不冒充实际 DSH Electron 窗口验收。
- 重新构建后，完整 `node scripts/check-all.mjs --offline`：20 个检查入口全部通过，mock E2E 46 项通过、零跳过；`check-upstream-ux.mjs` 对生成客户端通过。实际安装文件生效仍需完全退出并重开正在运行的 DSH，再复看该会话详情页；离线门禁不代替真实 Electron 窗口验收。

### 二次布局修复安装记录

- 重跑完整离线门禁：20 个入口全部通过，mock E2E 46 项、零跳过；末尾 `check-maintenance`、`git diff --check` 和构建客户端 UX 检查通过。
- 已使用维护安装器更新当前 desktop profile：`~/.dsh/profiles/desktop/plugins/bili-context-patch`。版本仍为 `0.9.0`，新旧同版构建的 `patchBuild.id` 已更新为 `3ae4f89c7a18e5e7a07921dc7c7f1024fd8ea249b96ba9715539ff9f5b6f9390`。仓库与安装目录 `lib/client.js` 的 SHA-256 均为 `ea180cd1ba128ba5d57a3b6806197d61ede86c4c15c28aeff572c1a8167f49db`；对安装目录重新执行的 `check-upstream-ux` 通过。
- 安装时 DSH NEXT 仍在运行，未强退或重启现有进程。因此已确认文件安装正确，但**实际桌面窗口重启后的最终视觉验收尚未完成**；需完整退出并重新打开 DSH 后检查完整统计与事件列表是否能纵向滚动显示。不要把浏览器 CSS 复现或离线检查当作这一步的替代。
