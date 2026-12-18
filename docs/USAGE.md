# 使用说明

[返回首页](../README.md) · [更新记录](../CHANGELOG.md) · [文档目录](README.md)

## 插件商店安装

在 DSH Market 的目录管理中添加[发行目录](https://raw.githubusercontent.com/No-ni/billion-context-patched/main/market/plugins.json)，从该目录安装 **bili-context-patch**，随后启用。也可在「设置 → 插件」使用发行包地址：

```text
https://github.com/No-ni/billion-context-patched/releases/latest/download/bili-context-patch.tgz
```

包内自带所需运行文件，无需先安装 billion-context 或模型请求加速器。

首次启用自动停用原版 `billion-context`、`dsh-plugin-model-request-accelerator`，并迁移旧加速器配置。包装包已有值优先，渠道选择与禁用状态保留。原版仍出现在插件列表时，应显示关闭；两个设置页继续由本插件提供。

## 更新与重载

在插件管理器中更新 bili-context-patch。插件页安装的副本通过插件管理器更新；从本地仓库安装的副本也可使用「模型请求加速」页面底部的更新入口。

DSH Market 按安装来源查找更新。通过发行目录登记的 GitHub Release 安装，按钮会显示 `vX.Y.Z`。以前用 `github:No-ni/billion-context-patched` 安装的副本沿用 Git 提交更新，需要从发行目录重新安装一次，才能改用版本更新。

更新宿主代码后需要重载插件或重启 DSH，更新代理代码后需要重新启动 bili 代理。DSH 提示需要重启时按提示操作。仅重启代理不会重载包装包的宿主代码。

手动安装可使用下节命令重新部署并重启代理。已有配置会保留。

## 手动安装

已克隆本仓库且本机可运行 Node.js 时，在仓库根目录运行：

```sh
node scripts/install.mjs
node scripts/restart.mjs
```

安装脚本使用仓库自带的 vendor，并在替换正式构建前运行检查。更新仓库后重新运行安装即可，无需先卸载。其他 profile 的参数用法见[维护说明](MAINTENANCE.md)。

## 设置与默认值

bili 面板的「配置」页管理上下文压缩、缓存钥匙和图像设置。「模型请求加速」设置页管理渠道开关、请求压缩算法和耗时信息。

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `promptCache.routing` | `enabled` | 支持路径上启用缓存钥匙；显式 enabled / auto / disabled 保留 |
| `compress.nudgeGrowthTokens` | `80000` | 两次折叠之间的压缩增长阈值；显式值优先 |
| `maxRequestImages` | `20` | 支持的 DeepSeek 与 PI 路由每条请求最多保留的图片数 |
| `imageOffloadCountQuantum` | `10` | 超限时每批退役的图片数，不能大于上限 |
| `requestImageMaxBytes` | `153600` | PI 路由每张图片的请求编码目标（150 KiB） |
| `requestImagePixelBudget` | `1440000` | PI 路由每张图片的像素预算 |
| `maxRequestImageBytes` | `3670016` | PI 路由单次请求图片总上限（3.5 MiB / 3584 KiB） |

图像卡先修改页面草稿，点击保存后对下一条请求生效。「恢复默认」写回五项预算默认值并删除旧版的图片行为键，其他配置保留。同名环境变量仍然优先；页面展示文件中的配置。

### 指定中转渠道

主机名为 `www.didudidu.asia` 或 `154.219.111.56` 的渠道仅补缺失的 `enabled: true` 与 `encoding: auto`。按主机匹配，重命名渠道不影响；服务或渠道稍后出现时也会补齐。

`auto` 在支持的路径上优先 br，可在不支持或拒绝 br 时回退 gzip；`gzip` 只尝试 gzip。手动关闭、显式算法、null、配置表达式及显式全局 gzip 不会被默认值覆盖。其他主机需在加速器设置页自行开启。

### 图片预算

0.7.5 起插件不再折叠、压缩或改写图片，也不注入图像使用约定；历史图片按上游行为在后续请求中重发。插件把五项 DSH 原生预算参数写进宿主：支持的路由每条请求最多 20 张、超限每批退役 10 张；PI 路由每图目标 150 KiB、像素预算 1,440,000、单请求总量 3.5 MiB。PI 的数量与批次同样读取全局配置；数量或体积超限时，宿主恢复入口把最少退役数量向上取整到批次，现存图片不足一批时取实际数量。正常对话与压缩摘要均使用宿主标准 `image/offload` 记录并重试，不删除附件，也不修改已保存的消息正文。PI 五项设置在停用插件时按备份恢复；DeepSeek 的两项原生数量设置仍按原有规则保留。

这些数字在 bili「配置」页的图片卡里可改；退役数量不能超过上限。旧配置里的 `imageRetention*`、`imagePrompt`、`imageRescaleMaxDim` 不再生效，点「恢复默认」会顺手删除。

### 快照渲染与诊断

插件道的服务端快照渲染遵守本地标记及 snapshot live/shadow 开关，安装本包不自动复制机器上的标记或灰度配置。需要调整时按[行为规范 B2](SPEC.md#b2插件道快照渲染)和[维护说明](MAINTENANCE.md)核对当前环境。

请求正文诊断落盘默认关闭，仅在诊断标记存在时开启。历史缓存命中率不代表所有渠道的预期效果。

## 常见问题

### 更新后原版卡片还在

插件管理器保留原版的安装所有权，卡片可能仍显示；首次启用后原版应关闭，由 bili-context-patch 提供功能。确认本包已启用且已加载刚安装的版本，按提示重载或重启。

### 指定渠道没有变成开启

确认主机名精确匹配上述两个地址。如果已有手动关闭或其他显式设置，本包会保留它们。算法中的「自动」就是优先 br；实际传输可查看加速器的请求信息。

### 用调试日志排查压缩

在 bili 设置打开「调试日志」，复现后在本机 `bili.log` 中搜索 `[fold-trace]`。先按会话 ID 找到相关记录，再按 JSON 的 `rid` 查看同次请求。一次请求可能多次出站，用 `attempt` 区分。事件字段和读法见[逐条折叠诊断](audits/2026-11-30-fold-trace.md)。

当 `archive` 事件显示 `saved` 时，可在 bili 状态目录下的 `fold-archive/requests.sqlite` 查看正文。归档路径取 `XDG_STATE_HOME`，默认与 `bili.log` 位于同一状态目录。把查询中的 `替换为实际 RID` 换成日志中的值。

```sh
archive="${XDG_STATE_HOME:-$HOME/.local/state}/billion-context/fold-archive/requests.sqlite"
sqlite3 -readonly "$archive" "
  SELECT stage, attempt, headers, body_encoding,
         CASE WHEN body_encoding = '' THEN CAST(body AS TEXT) END AS body_json
  FROM capture WHERE rid = '替换为实际 RID' ORDER BY id;
"
```

`inbound` 是代理处理后的入站正文，`tool` 是插件工具调用正文，`outbound` 是对应出站尝试的逻辑正文。空的 `body_encoding` 表示正文没有传输编码。正文仍有编码时，可按 `body_encoding` 读取并解码 `body` BLOB。正文中的原始工具参数和内嵌附件随正文保存。选定的协议与诊断请求头保留值，包括调用者提供的请求编号。其余请求头保留名称，值显示为 `null`。

记录在 72 小时后到期，由代理每五分钟或下次写入时清理。归档达到 240 MiB 有效载荷或 4096 条时优先淘汰最旧的记录，SQLite 主文件最大 256 MiB。单条超出 16 MiB 时会显示 `record-too-large`，仍可查看普通诊断日志。关闭调试后新请求停止采集，已有内容继续清理。代理停机期间到期的记录在下次启动时清理。

### 日志出现条目未找到

某些 DSH 版本或未装过原版的 profile 没有被组合层引用的原版条目，可能出现 skipped / not-found 警告。重复路由、重复账本或 startup failed 属于另一类错误；反馈时附版本、加载方式与相关日志。

### 功能没有立即变化

图像设置保存后从下一条请求生效。宿主代码需要重载插件或重启 DSH；代理代码需要重启 bili 代理。代码更新与配置保存的生效时机分别见上文。

## 卸载

在「设置 → 插件」卸载 bili-context-patch，也可运行：

```sh
dsh plugin --profile desktop remove bili-context-patch
```

本包停用后，其子插件随之停用。此前已停用的原版插件如需继续使用，可在插件页重新启用。

## 验证范围

检查范围与每次交付证据见[文档目录](README.md)中的审计记录。自动检查、实际宿主模块检查和安装包检查覆盖不同范围，不代表真实 DSH 页面、整机重载或真实模型请求已经验证。
