# Message Hub

## npm 包、数据目录和 MCP

包名 `@wuuli/message-hub`，由 `@wuuli/im-hub` 改名而来，需要 Node 22.13 或更高的 22.x 版本。运行 `npm install --global @wuuli/message-hub` 安装正式版，从 PATH 使用下文的命令。全局安装时可用 `npm root -g` 查找 `@wuuli/message-hub` 包目录。局部安装时，包目录为 `<安装目录>/node_modules/@wuuli/message-hub`，三个命令在相邻的 `node_modules/.bin/`。

`message-hub` 用于配置和日常操作。`message-hub-daemon` 运行前台服务，计划任务使用 `--scheduled`。`message-hub-mcp` 使用 stdio，握手名称为 `message-hub`。运行日志使用 `[message-hub]` 前缀。改名过渡期内，包仍提供 `im-hub`、`im-hub-daemon` 和 `im-hub-mcp` 三个旧命令，指向相同入口。Windows MCP 客户端可将 `command` 设为 Node 可执行文件绝对路径，`args` 设为仅含已安装包 `mcp.mjs` 绝对路径的数组。三个入口共用数据目录，MCP 客户端需使用同一系统用户。在外部客户端可用 `bot` 参数显式指定现有 Orca bot。

| MCP 工具 | `message-hub` 命令 | 返回或操作 |
| --- | --- | --- |
| `wake` | `wake <UUID> [--bot <bot>]` | 登记固定会话自动化 |
| `sub` | `sub <目标> --until <时间> [--types <类型,...>] [--note <备注>] [--bot <bot>]` | 验证权限并登记订阅 |
| `subs` | `subs [--bot <bot>]` | 列出有效订阅 |
| `unsub` | `unsub <编号> [--bot <bot>]` | 取消订阅 |
| `inbox` | `inbox [--bot <bot>]` | 领取并确认待取件 |
| `read` | `read <消息编号...>` | 读取 1 至 50 个消息编号的正文 |
| `context` | `context <群或话题编号>` | 最新 10 条上下文，按发送时间倒序 |
| `find-chat` | `find-chat --query <关键词>` | 搜索用户可读群 |
| `find-user` | `find-user --query <关键词> [--json]` | 只读搜索用户并返回 `open_id` 与已有私聊编号 |
| `find-dm` | `find-dm --user <用户编号> [--json]` | 只读查询指定用户的私聊会话编号与状态 |
| `status` | `status` | 查看路由、订阅、游标、登录和任务 |
| `doctor` | `doctor --json` | 逐项报告，包括包、版本、通道、更新结果和 MCP |
| `ack-update` | `ack-update` | 确认并清除回退告警 |
| `reconcile` | `reconcile <完整消息编号> --route <路由> --verified <证据>` 或 `--closed <原因>` | 逐条登记已核实送达或人工结案 |
| `send` | `send (--reply-to <父消息> [--in-thread] \| --chat <会话> \| --to-user <用户>) [--format text\|markdown] --request-key <唯一键>` | 仅在网页发送及 `bots` 档位开启时提供，自动识别当前 Orca bot |

### 网页账号与 LarkAgentX 通道

网页插件默认关闭。使用 `lark-cli` 用户来源时，可在 `config.local.json` 的 `plugins` 数组中启用内置 `web` 或外置 `larkagentx` 通道插件（二选一）。`options.receive`、`options.send` 和顶层 `send.enabled` 分别控制收发。

- 启用 `larkagentx`（`enabled: true`）时，`options.receive` 默认开启（`true`），通过长连接元数据流触发早醒轮询并由官方 `lark-cli` 权威拉取入库；显式配置 `options.receive: false` 可作为应急关断开关。遇登录过期告警一次后停止重连，遇 429 或连续异常自动熔断并退回 60 秒常规轮询。`doctor` 会分别检查 `larkagentx_bridge` 与 `larkagentx_channel`。
- 启用 `web` 时，`options.receive` 默认关闭，在 Windows 交互终端按以下步骤管理账号：

1. 本人在至少 66 列、35 行的 Windows 交互终端执行 `message-hub web login`。用飞书扫描终端二维码，在手机上核对并确认，二维码最多显示 180 秒。
2. `message-hub doctor` 显示当前用户是否能解密凭据以及保存天数。插件启用、存在凭据且通道可用时，它会向飞书请求一张临时票据验证登录。凭据由 Windows 当前用户范围的 DPAPI 保护，密文保存在数据目录的 `web/session.dpapi`。
3. 登录被拒、票据失效、触发限速或网页账号变化会触发熔断。本人核实原因后，在交互终端执行 `message-hub web reset` 并确认桌面提示。登录已失效时再执行 `message-hub web login`。
4. `message-hub web logout` 删除本地密文。请在飞书的设备管理中移除这台网页设备。退出后仍保留本实例的账号校验哈希和熔断状态。

### 网页发送闸门与审计

本阶段提供发送闸门和本地审计。实际发送、撤回等待网页传输接入。默认配置关闭发送。用户来源需要同时开启 `plugins` 中 `web` 的 `enabled`、`options.send` 和顶层 `send.enabled`。`send.trigger` 默认是 `owner`，每条请求先返回 `pending_confirm`，本人在 30 分钟内运行 `message-hub send confirm <发送编号>`，在 Windows 桌面对话框核对去向、父消息摘要、机器人和正文。撤回使用 `message-hub send recall <发送编号>` 并另行确认。

本人可将 `send.trigger` 设为 `bots`，把接收抄送的路由名称填入 `send.notifyRoute`（默认 `default`）。在 `send.bots` 数组里分别配置每个 bot。下面两个示例只使用占位符。

```json
[
  { "bot": "bot:<名称或 UUID>", "chats": ["<群编号一>"], "actions": ["reply", "mention-bot"], "perHour": 5 },
  { "bot": "bot:<另一个名称或 UUID>", "chats": ["<群编号二>"], "actions": ["send"], "perHour": 2 }
]
```

`send` 允许发新消息，`reply` 允许回复。`mention-bot` 须与对应动作和群在同一条规则内。一个 bot 有多条规则时，共用其中最小的每小时限额。未命中白名单的调用方转本人确认，已列入白名单且超出范围的请求会被拒绝。调用方身份取自本机会话，桌面确认和白名单用于防误操作。同一系统用户有权编辑配置。

`threadReplyOnly: true` 限定只能回复已有话题，须同时提供父消息和 `--in-thread`。`onlyMentionBot` 填指定机器人的开放平台编号时，正文只能包含对它的一次提及。两项限制适用于该 bot 在同一群的所有规则。新增 bot、群或动作须经账号本人批准。以本人身份发送时跳过「拉机器人入群」检查。

指定 `--chat <群或私聊编号>` 可发新消息，指定 `--to-user <用户 open_id>` 可按人发起或续发私聊（与 `--chat`、`--reply-to` 互斥，首次私聊或空私聊无需历史消息位置）。指定 `--reply-to <父消息编号>` 可回复，另加 `--in-thread` 进入话题。群聊可单独使用 `--mention-bot`，群内同名机器人需使用编号。可用 `--format text|markdown` 指定纯文本（默认）或 Markdown 富文本格式。正文可用 `--text` 或 `--text-file -` 从标准输入读取。MCP 的参数是 `request_key`、`chat` / `reply_to` / `to_user`、`format`、`in_thread`、`mention_bot` 数组、`mention_user` 数组、`text` 和 `transport`（`web` 或 `larkagentx`）。发送白名单不开放 bot 自动发私聊，现有 `onlyMentionBot` 和 `threadReplyOnly` 约束保持不变。

提及真人使用 `--mention-user <成员编号>` 或 MCP 的 `mention_user` 数组。即使调用方已在白名单中，提及真人或同时提及真人和机器人也要由本人逐条确认。正文中直接输入的 `@` 按文字保留并转本人确认，已自动排除合法邮箱地址、行内代码及代码块中的 `@` 以避免误伤。全员提及、原始提及标签和超出白名单范围的请求会被拒绝。

本人在本机交互终端人工执行 `send` 时，会展示结构化预览（目标类型与接收对象、格式、提及清单与正文预览）并支持单步 `y/yes` 确认；加 `--no-interactive` 可退回两步 `pending_confirm` + `send confirm`。非交互终端、管道输入（`--text-file -`）、MCP 与 bot 调用始终严格走原有闸门与确认机制，不可绕过。

每个请求使用独立的 `--request-key`（仅本机交互终端显式 `--interactive` 可省略自动生成），重试沿用原键。两次尝试至少间隔 5 秒，默认每分钟 2 条、每小时 20 条、每群/每私聊每小时 10 条。同一去向、父消息和格式下 10 分钟内拦截重复内容。外部桥接超时、解析异常或返回 `unknown` 时严格落库为 `unknown` 且不自动重试，请本人核实后再决定操作。`message-hub sends [--limit 条数]` 列出摘要（含格式与私聊目标字段），`message-hub sends show <发送编号>` 查看详情。原文保留 90 天，守护进程每小时及访问发送记录时清理到期原文，保留 SHA-256。`doctor` 显示策略和结果不明的记录数。

### 投递对账

补投判定失败后，服务继续查询对应 Orca 自动化的运行历史 60 分钟，约每分钟一次。即使同批只有一条消息出现了迟到的运行记录，也会只给命中的消息登记已核实送达和建档时间。这个阶段只查询证据。复核期按失败时间计算，重启后沿用原截止时间。仍缺少证据的消息继续出现在 `doctor` 中。

人工处理时，先核对路由、完整消息编号及证据。确认已经收到用 `--verified` 并注明证据来源及时间；确认无需投递用 `--closed` 并注明原因。命令只接受已判定失败且未结案的单条消息。每个路由和消息组合保留首份决定、操作时间、证据或原因，以及本机系统账号的稳定化名。自动复核的操作者记为 `message-hub`，改名前的记录保留 `im-hub`。相同决定和说明重复执行可安全重试。说明中请勿写入姓名、正文、凭据或链接。

`message-hub status` 显示各路由的两类结案数；`message-hub status <完整消息编号> --route <路由>` 可查看该条的审计记录。MCP 的 `status` 使用 `target` 和 `route`，`reconcile` 在这两项之外再传 `verified` 或 `closed`。人工结案不计入已送达。同批其他消息继续独立核实。旧程序能打开升级后的数据库，但不会解释新增的人工结案记录，回退旧版后其 doctor 可能重新显示旧告警。

CLI 与 MCP 的 `read` 和 `context` 只向调用者返回正文。请在本机受信任客户端处理这些结果。安装、剪贴板、批量补投和持续运行仍由本机管理命令处理。

### 数据与旧仓库迁移

Windows 默认目录为 `%LOCALAPPDATA%\message-hub`。其他系统使用 `$XDG_DATA_HOME/message-hub`，缺省为 `~/.local/share/message-hub`。新目录不存在而改名前的 `im-hub` 目录存在时，继续使用 `im-hub` 目录。`MESSAGE_HUB_HOME` 可指定绝对路径；未设置时依次兼容 `IM_HUB_HOME` 和 `FEISHU_BRIDGE_HOME`。目录中有 `config.local.json`、`.bridge/state.sqlite`、`.bridge/bridge.log`、轮转日志和锁文件。安装记录 `installation.json` 和候选代码 `releases/` 独立于业务数据。更新、安装和卸载计划任务均保留业务数据。按系统用户限制该目录的访问权限。

以下是批准切换后的操作顺序。先在包目录以外安装已验证 tarball，准备相同的 Node 和飞书 profile。检查旧 `status` 中各路由的处理中计数，并让 bot 暂停取件、登记和配置写入。待在途请求结束，用 **旧仓库** 的 `uninstall-autostart.ps1` 停服务并移除旧看门狗。

```powershell
$old = (Get-Location).Path  # 从原仓库根目录执行
$data = Join-Path $env:LOCALAPPDATA 'message-hub'
# $pkg 是新安装的包目录绝对路径。
node (Join-Path $pkg 'scripts\migrate.mjs') $old $data
if ($LASTEXITCODE) { throw 'Migration incomplete' }
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $pkg 'scripts\install-autostart.ps1') -DataDirectory $data
```

迁移脚本可省略目标参数，此时使用 Message Hub 的数据目录。工具取得两端运行锁及配置锁，在同一卷移动原配置、SQLite 文件与 sidecar、当前及轮转日志。目标使用空目录，原文件通过重命名移动；遇到同名文件先停止。中断后保持两端服务停止，用同一组参数重试。首次迁移无需另行创建游标。原仓库的 CLI 会转到数据目录下 `installation/node_modules/@wuuli/im-hub` 中的已安装包。恢复 bot 操作后，检查新 `doctor`、游标、订阅计数和最近一轮。

回滚时暂停 bot 操作，用**包内**卸载脚本停新任务，运行 `node <包目录>/scripts/migrate.mjs <数据目录> <旧仓库目录>` 移回包括切换后投递记录在内的最新业务数据。在切换前记录的旧版本检出中运行其旧安装脚本并恢复原 CLI 路径，检查旧 `doctor`。第 0 期沿用原业务库 schema。安装指针和候选代码留在包外数据目录。旧安装保留在主机上时，切换或回滚的服务中断预算约 1 至 2 分钟，取决于在途请求、任务计划程序及轮询间隔。

### 自动更新

`config.local.json` 可增加 `"update": {"enabled": true, "channel": "beta"}`。默认关闭，通道默认 `latest`。`latest` 通道查询正式版标签。`beta` 通道在 `beta` 和 `latest` 标签中选版本号较高的一个，只有一个标签时使用该标签。`next` 通道从 `next`、`beta`、`latest` 三个标签中选择最高版本。`registry` 省略时由本机 npm 配置解析。也可设置为受信任的 HTTPS registry，或离线 tarball 目录绝对路径。离线目录按 `<版本>.tgz` 命名包，用 `dist-tags.json` 将 `latest`、`beta`、`next` 映射为版本。凭据通过本机 npm 配置管理。

服务在轮询结束时检查更新，每个通道完成一次查询后等待 24 小时。如果 Webhook 常规投递、核实补投或 Orca 叫醒在途，则推迟到下一轮。更新期间暂停新的投递，使用 npm 禁用安装脚本，在独立目录安装更高的版本。查询和安装都向 registry 重新核对包信息，发版后几分钟内也不会读到 npm 缓存中的旧版本列表。候选进程离线检查 Node、包名及版本、三个入口、核心模块、CLI 解析、MCP 握手和工具表、配置路由、SQLite 游标及订阅。通过后原子切换安装记录，守护进程释放锁后加载新版。新开的 CLI 和 MCP 会话使用同一版本；已有 MCP 会话重连后加载新版。

候选自检失败时继续运行上一版。`doctor` 的 `update_result` 会显示如 `0.3.0 候选版本离线自检失败，已退回 0.2.0-beta.1。`，直到执行 `ack-update` 或下一次成功更新。读取更新源或安装失败也会在该项报告。每次更新的结果会写入 `.bridge/bridge.log`；失败时附 npm 报错摘要，其中的地址和凭据已隐藏。旧版代码留在本机供核对，业务数据始终使用同一目录。

### 从 `@wuuli/im-hub` 换到新包

计划任务固定调用安装时的启动器。旧启动器只加载 `@wuuli/im-hub` 的版本，自动更新也只按原包名查找，所以已装实例不会自行换到新包。在 Windows 上按以下步骤逐个更换启动器，计划任务名和数据目录保持不变，`state.sqlite` 原地继续使用。请用安装原任务的同一系统用户操作。

1. 记录 `doctor --json`、`status` 和最近一轮的结果，作为对照。
2. 在数据目录以外的新目录安装新包，例如 `npm install --prefix <启动器目录> @wuuli/message-hub@<版本>`。这一步不影响正在运行的服务。
3. 在新包目录运行切换脚本：

   ```powershell
   node .\scripts\switch-launcher.mjs --task-name <原任务名> --data-directory <原数据目录>
   ```

   脚本先核对计划任务的任务名和数据目录，再把原任务定义、`installation.json` 和 `config.local.json` 备份到 `<数据目录>\backups\launcher-<时间>\`。接着用原启动器的卸载脚本停止服务，把 `.bridge\state.sqlite` 及 sidecar 复制到备份目录，然后用原 Node 路径安装新任务。如果安装记录仍指向旧包的槽位，新启动器会改为运行自身版本，并把旧槽位记为 `previous`。任何一步失败，脚本都会自动恢复原任务和安装记录。对已经切换过的任务再次运行，不会做任何改动。服务中断约 1 至 2 分钟。
4. 确认 `doctor` 全部通过、游标继续前进，再用 `test-delivery` 验收投递。

需要回退时，在同一包目录运行 `node .\scripts\switch-launcher.mjs --task-name <原任务名> --data-directory <原数据目录> --rollback`。脚本默认使用最新一次切换的备份，也可以用 `--backup <备份目录绝对路径>` 指定。它只卸载该次切换安装的任务，恢复安装记录，然后按备份的任务定义重新注册并启动原任务。切换不改数据库结构，所以回退不还原 `state.sqlite`，备份里的副本只用于核对。确认新启动器稳定后，再清理旧启动器目录、旧槽位和备份。

## 最快的方式：让你的 Orca bot 来配

把这段话直接发给你的 Orca bot：

> 请按 已安装包里的 AGENTS.md，把飞书小桥接到你自己身上。需要我在浏览器授权飞书或到 Orca 自动化卡片上点 Copy URL 时，再叫我。

Bot 会安装和配置小桥。点完 **Copy URL**，回复「已复制」即可。Webhook 地址留在本机剪贴板与本地配置中。

小桥在 Windows 上使用 当前用户已有的 `lark-cli` 用户登录，每分钟搜索群聊或话题中点名 @当前用户的消息，以及发给 当前用户的私聊。小桥也会汇总指定群的新增消息，并跟进 @过 当前用户的话题。命中的事件通过 webhook 发送给所有符合路由规则的 Orca Bot。Webhook 只携带编号、时间、计数和定位链接。消息正文由 Bot 在本机按编号读取。

群聊或群话题消息只有在提及列表包含 当前用户的 open ID 时才会投递，本人发的消息也按此规则处理。只提及 `@所有人` 的消息、当前用户发出的私聊、机器人消息和已删除消息都会跳过。

小桥对飞书仅做只读搜索，不发送消息、评论或表情，也不改飞书登录、应用权限。唯一例外是机器人来源的表情：默认关闭的[收到表情](#收到时加表情)，以及 bot 主动调用的[处理状态表情](#标记处理状态)。程序可以手动运行，也可以随 Windows 用户登录在后台启动。小桥不开监听端口。文档评论在第二期处理。

## 配置

使用 Node 22.13 或更高的 Node 22 版本，无需安装项目依赖。`lark-cli` 须已有 当前用户的用户登录及 `search:message`、`im:message:readonly`、`im:message.group_msg:get_as_user`、`im:message.p2p_msg:get_as_user` 权限。

1. 在 Orca 里给 bot 建一个 webhook 自动化，粘贴 [自动化提示词](prompts/orca-bot.md)。
2. 在自动化卡片上复制 URL，用 `message-hub set-webhook --from-clipboard --clear-clipboard` 写入数据目录的 `config.local.json`。运行 `message-hub status`，检查是否显示「路由 default 已配置」。

```json
{
  "webhookUrl": "",
  "intervalSeconds": 60
}
```

把 Orca 复制的地址粘贴到 `webhookUrl` 的引号内。也可用 `ORCA_WEBHOOK_URL` 环境变量覆盖 `default` 路由的地址。使用 Orca 自动化卡片生成的 HTTPS 地址。URL 相当于密码，请保留在本地配置或环境变量中。

`intervalSeconds` 可设为 5 至 3600 秒，默认 60 秒。小桥用 Node 直接执行 `lark-cli` 的 `scripts/run.js`，默认从 PATH 和 Windows NVM 中查找。如果入口不在这些位置，在 `config.local.json` 里设置 `larkCliEntry` 为 JS 入口的绝对路径。如果使用非默认的用户 profile，可设置 `larkProfile`。

`message-hub set-webhook` 会从 `config.example.json` 创建缺少的本地配置并写入地址。macOS 用系统剪贴板，Linux 需有 `wl-paste` / `wl-copy` 或 `xclip`。若退出码为 2，配置已保存，剪贴板清理可重试。

设置地址时可加 `--automation-id <UUID>`。已有路由用 `message-hub set-automation --route <名称> --automation-id <UUID>` 关联对应的 Orca 自动化，然后重启小桥。路由对象使用 `automationId`，顶层 `webhookUrl` 的旧配置使用 `defaultAutomationId`。Windows 默认使用 Orca 安装目录的 `orca.exe`，也可配置 `orcaCliEntry` 指向该可执行文件。

## 多个 Bot

在每个 Bot 中各建一个 webhook 自动化，把各自复制的地址填进对应路由的 `webhookUrl`。例如，`alerts` 收点名、私聊、合并提醒和登录失效，`project` 收指定群里的点名、群更新和话题更新。

```json
{
  "watchChats": ["<群编号>"],
  "routes": [
    {
      "name": "alerts",
      "webhookUrl": "",
      "types": ["mentioned", "direct_message", "overflow", "login_expired"]
    },
    {
      "name": "project",
      "webhookUrl": "",
      "types": ["mentioned", "chat_update", "thread_update"],
      "chats": ["<群编号>"]
    }
  ]
}
```

- `name` 必须唯一，只用小写字母、数字和连字符。省略 `types` 时接收全部类型。省略 `chats` 时不限群。`login_expired` 等没有 `chat_id` 的事件只按类型匹配。
- `chats` 是群聊白名单：只有 `chat_id` 命中的群事件才进入该路由。`excludeChats` 是可选的群聊黑名单，取值同样是飞书群聊编号（`oc_` 开头）数组，重复编号自动去重；事件的 `chat_id` 命中其中任一项时该路由不匹配。省略 `excludeChats` 或传空数组表示不排除。
- 没有 `chat_id` 的系统事件（如 `login_expired`、`channel_degraded`、`channel_login_expired`）不受 `excludeChats` 影响，仍按 `types` 正常匹配。`excludeChats` 与 `chats` 同时配置时，先要求通过 `chats` 白名单，再排除 `excludeChats` 命中的群。
- `watchChats` 指定小桥要查询哪些群，`routes[].chats` / `routes[].excludeChats` 筛选已经查到的事件。一次搜索结果可以同时送给多个 Bot。
- 顶层 `webhookUrl` 对应接收全部事件的 `default` 路由，与 `routes` 同时填写时追加到末尾。已有的投递记录与配额自动迁到 `default`。
- 重新启动小桥后，用 `message-hub status` 检查各路由的配置、类型、筛选群数、排除群数、最近送达时间和投递计数。升级前的投递记录可能没有送达时间。

### 让某个群只进专用路由、不重复进兜底路由

兜底的 `default` 路由通常接收所有群。若想让某个群由专用路由独占，又不想把 `default` 改成枚举全部群的白名单，就在 `default` 上用 `excludeChats` 排除该群，并让专用路由用 `chats` 精确接收它：

```json
{
  "routes": [
    {
      "name": "default",
      "orcaBot": "bot:<默认名称或 ID>",
      "excludeChats": ["oc_example1"]
    },
    {
      "name": "project",
      "orcaBot": "bot:<专用名称或 ID>",
      "types": ["mentioned", "chat_update", "thread_update"],
      "chats": ["oc_example1"]
    }
  ]
}
```

这样 `oc_example1` 的群事件只命中 `project`，不会双投 `default`；其他群和私聊仍由 `default` 接收。`login_expired` 等没有群编号的系统告警仍只命中 `default`，不会落到限定了 `types` 的 `project`。示例中的 `oc_example1` 是占位编号，实际使用时替换为真实群编号。

## Orca bot 直投

在 `config.local.json` 的 `routes` 中添加 `{"name":"default","orcaBot":"bot:<名称或 ID>"}`。每次新投递都会查询该 bot 当前的 Home。配置 `orcaChat` 可指定该 bot 的一个现有会话 UUID。直投路由也可设置 `types`、`chats` 和 `excludeChats`。在直投路由上启用 `includeOwnWatchedMessages` 可接收本人在监听群发的消息，默认只接收其他人发的消息。

小桥用当前配置的飞书用户 profile 读取原文，将发送人、时间、原文和定位链接作为外部引用交给本机 Orca。直投每批最多 10 条，超长正文会标明截断。`orca agent send` 返回 Accepted 后，状态库记录 Orca 生成的 request ID 和回执。用 `message-hub status <消息编号> --route <名称>` 查看回执。若 Orca 报告结果未知并给出 request ID，小桥只对该请求重放核实。若未取得 request ID 或重放后仍缺回执，需核实 Orca 会话，再用 `reconcile` 登记结果。

`message-hub doctor` 用只读命令检查 CLI 和目标。需要主动验收时，运行 `message-hub test-delivery --route <名称>`，向该路由当前解析出的 Orca 会话（默认 Home、`orcaChat` 指定会话，或打开中的 `orcaInboxChat` 固定收件会话）发送一条「投递测试，忽略即可」，并输出回执。固定收件会话关闭时会改投唯一 Home。

## 接收发给飞书机器人的消息

每个实例选一个来源。默认的 `lark-cli` 继续用用户身份搜索。选择 `lark-bot` 后，实例按指定 profile 以机器人身份收取 `im.message.receive_v1`，按 `message_id` 去重，沿用本地队列、路由、批次和回执核实。Orca 直投在投递时用同一机器人身份读取正文。事件流只提取元数据，不把事件正文或 CLI 原始诊断写入日志。

### 准备独立实例

1. 请应用管理员确认机器人已订阅长连接消息事件，能接收群内点名和私聊，能按编号读取消息。用 `node <JS入口> event schema im.message.receive_v1 --json` 核对本机 CLI 支持 `bot` 身份、顶层 `message_id` 和 `mentions[].id`。本功能按 lark-cli 1.0.100 的输出格式验证。
2. 在单独的 PowerShell 窗口设置独立目录和任务名。不同机器人应分别配置，保留各自的状态库。计划任务使用安装时指定的目录，手动执行诊断时也要带上这两个环境变量。

```powershell
$env:MESSAGE_HUB_HOME = Join-Path $env:LOCALAPPDATA 'message-hub-example-bot'
$env:FEISHU_BRIDGE_TASK = 'MessageHubExampleBot'
New-Item -ItemType Directory -Path $env:MESSAGE_HUB_HOME -Force | Out-Null
```

3. 将以下配置写入该目录的 `config.local.json`，替换示例 profile、测试群编号和 Orca 目标。示例只接收测试群内点名，直投到目标 bot 的 Home。可以用 `orcaChat` 固定会话。

```json
{
  "sources": [{
    "id": "feishu",
    "type": "lark-bot",
    "profile": "example-bot",
    "allowedChats": ["oc_example"],
    "includeDirect": false
  }],
  "routes": [{
    "name": "bot-inbox",
    "types": ["bot_mentioned", "bot_direct_message"],
    "orcaBot": "bot:example"
  }],
  "conversationWindowSeconds": 8
}
```

群消息仅在 `mentions[].id` 包含当前机器人编号时产生 `bot_mentioned`。省略 `allowedChats` 允许所有群，空数组拒绝所有群。私聊由 `includeDirect` 独立控制，默认为 `true`，产生 `bot_direct_message`。只接收用户消息，排除机器人自身。正式接收所有点名和私聊时，去掉这两个筛选字段。路由的 `chats` 会进一步过滤所有会话，包括私聊。此来源不继承环境变量里的默认 Webhook，不做用户搜索或订阅取件。

### 接收卡片交互

应用的「事件与回调 → 回调配置」选择长连接并订阅 `card.action.trigger`，开通 `im:message:readonly`。在 `lark-bot` 来源上设置 `"cardActions": true`，路由限定了 `types` 时加入 `bot_card_action`。该功能默认关闭。lark-cli 1.0.101 每个应用只允许一个卡片消费者，SDK 自动回复空成功应答。

每次点击按事件编号去重。收件 bot 会看到原卡片消息编号、会话、操作者、时间及控件值。控件值作为外部数据保存在本地队列，Webhook 只接收元数据。按会话分 chat 时，同一卡片的点击进入同一 chat。回调缺少会话类型，限制群或关闭私聊时，只接收能由白名单或已知会话确认符合条件的回调。`doctor` 的 `bot_card_connection` 显示卡片消费者状态。

### 断线补收

消息消费者退出或 CLI 报告底层断线持续 60 秒后，每 30 秒以机器人身份轮询群点名及已知私聊。重连后补读断开窗口，成功后停止轮询。CLI 报告丢事件也会触发补读。每轮重叠 60 秒，与长连接共用消息去重记录。身份查询失败时继续使用同一 profile 的已核实身份，两次连续失败启动轮询，复核发现身份变化时停止。首次启动需要先确认身份。

列群需要 `im:chat:read`，配置 `allowedChats` 后只查指定群。收群点名需 `im:message.group_at_msg:readonly` 或群消息权限，补读群历史需 `im:message.group_msg`。另需 `im:message:readonly` 和私聊权限 `im:message.p2p_msg:readonly`。飞书只允许用户身份列举私聊，机器人从本机已有投递和新消息记录会话编号。断线期间首次联系、卡片点击和文档评论可能无法补齐。

### 机器人回查与手动回补

长连接正常时默认每 5 分钟回查群点名和已知私聊。在 `lark-bot` 来源里设置 `"recheckSeconds": 300` 可调整间隔，范围 60 至 3600 秒。首次回查从启动前一个间隔开始，此后沿用上次成功读到的时间，每轮额外重叠 60 秒。断线补收优先。每个实例的列群和历史请求合计每 5 秒最多 5 次，包含翻页。会话较多时回查耗时会增加。

按时间段补查更早的消息时，在目标实例的环境下执行以下命令。起止时间都要带时区，包含起点，排除终点。

```sh
message-hub backfill --from 2026-12-14T20:30:00+08:00 --to 2026-12-14T21:00:00+08:00
message-hub status
```

命令将请求保存到本地，机器人服务在长连接正常时执行。每次可登记一个时间段，重复登记同一待处理时间段会复用原请求。`status` 显示等待或执行中、已完成、读取不完整。读取不完整时可再次登记原时间段。定期回查和手动回补遵循会话范围和路由，按消息编号去重，只把漏收的消息放进投递队列，跳过历史消息的收到表情。

### 事件消费者探测

每分钟用 `event status --current --json` 探测当前应用的本地总线及本实例已就绪的消费者。连续三次探测失败、消费者缺失，或总线已排入事件而消费者持续没有输出时，重拉对应的本地消费进程。群内安静时保持连接。`doctor` 和 `status` 显示探测异常、最近重拉原因与时间以及定期回查结果。lark-cli 1.0.101 的本地状态缺少飞书远端心跳，远端静默漏收靠定期回查发现。

### 按飞书会话分 chat

在 Orca bot 路由上设置 `"orcaChatPerConversation": true` 后，每个飞书会话进入目标 bot 的一个独立 chat，Home 不再接收这些消息。默认关闭，不能与 `orcaChat` 同时配置。

- 话题群按话题区分。普通群按群和回复的根消息区分，没有根消息的点名归入该群自己的 chat。私聊按对方区分。
- 会话的第一条消息用 `orca orchestration send --chat new --type handoff` 新开 chat，标题为「群名 · 话题标题或 MR 号」，私聊为「私聊 · 对方姓名」。后续消息用 `--chat <ID>` 投到同一个 chat，正文格式与 Home 直投相同，末尾另加一句：这条由 Message Hub 自动投递，不用回复发送方 message-hub。Orca 只有 handoff 和 question 能新开 chat，二者都会请对方回复，而 Message Hub 没有会话接收回复。
- 普通群里没有根消息的点名，之后对它的回复（包括话题回复）进同一个 chat，除非这条回复链已经有自己的 chat。
- 会话与 chat 的对应关系存在实例数据目录的状态库里，重启后沿用。chat 被 Orca 关闭后，下一条消息新开 chat，正文注明接续之前的会话并附话题链接，再更新对应关系。
- 每次发送前生成 request ID 并写入状态库。回应中断或进程重启后，小桥按同一 request ID 重放核实，不会重复新开 chat。
- 重放核实先用只读的 `orca orchestration request-show --request <ID>` 查询原请求。Orca 已记下消息时，直接按记录判定，不再发送。Orca 没有这条请求的记录时，才用 `--retry-request` 按同一 ID 重放，Orca 对同一 ID 最多执行一次。查询超时，或 Orca 仍在处理原请求时，稍后再核实。
- 在发给 Orca 之前就失败的批次，例如读取飞书原文超时，或查询会话列表失败，此时还没有 request ID，小桥稍后会重新投递。
- 核实和重新投递都在失败 1 分钟后进行。之后依次间隔 2、4、8、16 分钟，最多 5 次。仍不成功的批次留给人工，用 `reconcile` 登记结果。
- 群名和群类型以机器人身份读取。读取失败时标题写「飞书群聊」，带话题编号的消息按话题区分。
- `test-delivery` 与状态提醒（`send_receipt`、`login_expired`、`channel_degraded`、`channel_login_expired`）不进入按会话 chat，仍经 Agent Send 发往 Home。

### 固定收件 chat

在 Orca bot 路由上设置 `"orcaInboxChat": "<会话 UUID>"` 后，所有飞书会话都投到目标 bot 的这一个现有 chat，由该 chat 自行分派，不再按会话新开 chat。默认关闭，不能与 `orcaChat` 或 `orcaChatPerConversation` 同时配置。

- 每批消息用 `orca orchestration send --chat <UUID> --type handoff` 投递。标题、正文和末尾的不用回复说明与按会话分 chat 相同：群消息为「群名 · 话题标题或 MR 号」，私聊为「私聊 · 对方姓名」，文档评论为「文档标题 · 文档评论」。群里点名、话题跟帖（`bot_topic_reply`）、私聊和文档评论（`bot_doc_comment`）都按此投递。
- 投递前读取 bot 的会话列表。这个 chat 已关闭时，直接不带 `--chat` 投到 Home。Orca 拒收时，换一个新的 request ID 改投 Home。两种情况都不新开 chat，并在日志里记一行。
- 回应中断或进程重启时，按原 request ID 重放核实，不改投 Home，避免同一批消息投递两次。
- 这个 chat 正在带 Run 时，Orca 把邮件放进该 Run 的信箱，回执写的是 `run:<Run 编号>`。只要它与回执里的 `run_id` 一致，就按投到这个 chat 计。
- 这个 chat 已关闭时，`doctor` 的 Orca bot 路由检查会报错并注明投递将改投 Home。
- `test-delivery` 与状态提醒（`send_receipt`、`login_expired`、`channel_degraded`、`channel_login_expired`）不是飞书会话，不走 handoff，而用 `orca agent send` 按回执核实直接发到这个固定会话；会话打开时回执的 `orcaSessionId` 就是它。
- 固定会话已关闭或不在打开的会话列表中时，这些提醒与普通消息一致改投目标 bot 唯一的 Home，并在日志记一行；无法确定唯一 Home 时返回未发送/待核实状态（`unsent`），稍后重试或人工对账，不会静默投到别处。回应中断按原 request ID 重放，仍指向首次解析出的会话，不重复投递。

### 跟进机器人参与过的话题

在 lark-bot 来源上设置 `"followTopics": true`，并在路由的 `types` 里加入 `bot_topic_reply`（未写 `types` 的路由接收全部类型）。之后，机器人参与过的话题里，没有 @ 它的跟帖也会转给它。默认关闭。

- 参与过指以下两种情况。一是机器人在该话题里被 @ 过：小桥收到点名时，把它的 thread_id、根消息和这条消息本身记入状态库。二是机器人在该话题里回复过：机器人事件不含它自己的消息，所以遇到未记录话题里的回复时，小桥以机器人身份读取该话题最近 50 条消息的发送方，看是否有本应用。同一话题 2 分钟内只读一次。话题的第一条消息和没有 thread_id 的引用回复不读历史。
- 只转跟帖。同群里不属于这些话题的消息、机器人自己的消息、其他应用的消息都不转。`allowedChats` 照常生效。
- 跟帖以 `bot_topic_reply` 类型投递。开启按会话分 chat 时，跟帖进该话题已有的 chat。正文在「时间」下多一行 `话题跟帖 thread_id <omt_…>`，没有 thread_id 时为 `话题跟帖 root_id <om_…>`。
- 话题 30 天没有新消息后不再跟进。读历史失败时跳过这条跟帖，并在日志里记一行，不含消息内容。
- 需要应用已开通「获取群组中所有消息」权限（`im:message.group_msg`），机器人才能收到没有 @ 它的群消息，也才能读取话题历史。

### 收到时加表情

在 lark-bot 来源上设置 `"ackReaction": true` 后，小桥收到 `bot_mentioned` 或 `bot_direct_message` 时，以机器人身份在这条原消息上加一个表情，告诉发送方「收到了，在处理」。默认关闭。

- 默认表情是 `OnIt`。要换成别的，把值写成飞书表情类型，例如 `"ackReaction": "Typing"`。可用类型见飞书开放平台的[表情文案说明](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-reaction/emojis-introduce)。
- 消息通过去重、进入投递队列后立即加，不等投递到 Orca。话题里没有 @ 机器人的跟帖（`bot_topic_reply`）不加，没有匹配路由的消息也不加。
- 同一条消息只加一次。去重记录写入状态库后才加表情，重启或事件重放都不会再加。
- 加表情失败时只在日志里记一行，含类型和消息编号，不含消息内容。不重试，也不影响投递。
- 调用 `lark-cli im reactions create --as bot`，需要应用为机器人身份开通 `im:message.reactions:write_only` 或 `im:message` 之一。

### 标记处理状态

收件的 bot 可以用 `mark` 命令，以本实例机器人的身份在原消息上标「处理中」和「完成」。收到时自动加的表情照旧，两者共用同一个处理中表情。

```powershell
$env:MESSAGE_HUB_HOME = Join-Path $env:LOCALAPPDATA 'message-hub-example-bot'
message-hub mark doing --message om_xxx
message-hub mark done --message om_xxx,om_yyy
message-hub mark done --thread omt_xxx
message-hub mark done --thread om_xxx --dry-run
```

- 用 `MESSAGE_HUB_HOME` 选实例，未设置时读 `IM_HUB_HOME`。命令读取该实例 `config.local.json` 里的 lark-bot 来源，用其中的 profile 以机器人身份读写表情，后台任务运行时也能用。非 lark-bot 实例会拒绝执行。没有全局安装时，用 `node <实例目录>\node_modules\@wuuli\im-hub\cli.mjs mark …` 调用；入口会加载该实例当前启用的版本，所以实例要先更新到带 `mark` 的版本。
- 开启会话合并后，`mark doing` 成功会在本地关联原投递。后续同会话的批次标为「追加更新」，引用最近一条仍在处理的消息编号和可用的 Orca 消息编号。`mark done` 逐条解除关联。自动加表情、预演和失败项都跳过。多路投递时按收件提示加 `--route <路由名>`，例如 `message-hub mark doing --message om_xxx --route bot-inbox`。省略时若有歧义，输出 `routeRequired`，可带路由重试。路由只区分本地进度，飞书表情由同一应用共用。
- `doing`：在 `--message` 指定的消息上加处理中表情。本应用已经加过就不再加。
- `done --message`：先加完成表情，再撤下本应用加的处理中表情。消息上没有处理中表情时也会加完成表情。
- `done --thread`：传话题编号，或话题里任一条消息的编号。小桥读出整个话题，找出所有带本应用处理中表情的消息，逐条换成完成表情，例如同一件事在话题里被 @ 了两次，两条都会换。没有本应用处理中表情的消息不动。不在话题里的普通回复，只处理它本身和它回复的根消息。单个话题最多检查 500 条。
- 只动本应用自己加的表情。用户或其他应用加的同类表情一律不碰。
- 处理中表情取 `ackReaction` 的类型，未设置或设为布尔值时是 `OnIt`。完成表情由 lark-bot 来源的 `doneReaction` 设置，默认 `DONE`，不能和处理中表情相同。
- 重复执行不报错，也不重复加表情。`--message` 可用逗号连接 1 至 20 个消息编号。`--dry-run` 只读，列出将要做的改动。
- 标准输出是一个 JSON 对象。`ok` 为 `true` 时退出码为 0，否则为 1。`messages` 每项包含 `message_id`、`ok`、`result`（`changed`、`unchanged`、`would_change` 或 `failed`）、实际或计划的 `added` 与 `removed` 表情类型，失败时另有 `reason` 和飞书错误码 `code`。话题模式另有 `thread` 和已检查条数 `scanned`。读不到话题、或无法确认应用身份时，`error.reason` 写明原因，不改任何表情。参数或配置有误时不输出 JSON，标准错误输出写明用法或原因，退出码为 1。

```json
{
  "ok": true, "action": "done", "dryRun": false,
  "reactions": { "doing": "OnIt", "done": "DONE" },
  "messages": [
    { "message_id": "om_xxx", "ok": true, "result": "changed", "added": ["DONE"], "removed": ["OnIt"] },
    { "message_id": "om_yyy", "ok": true, "result": "changed", "added": ["DONE"], "removed": ["OnIt"] }
  ],
  "thread": "omt_xxx", "scanned": 6
}
```

- 机器人不在消息所在的群里、或者缺少权限时，对应消息或整个话题报告失败和原因。小桥不会为了读取而拉机器人进群。加、撤表情需要 `im:message.reactions:write_only` 或 `im:message`；读表情需要 `im:message.reactions:read` 或 `im:message:readonly`；读话题消息需要机器人在群里，并能读取群消息。
- 读话题时先用 `im reactions batch_query` 按每批 20 条查找，某一批查询失败时改为逐条读取。

### 接收云文档评论

在 lark-bot 来源上设置 `"docComments": true`，并在路由的 `types` 里加入 `bot_doc_comment`。之后，云文档（docx、doc、sheet、wiki 等）里 @ 机器人的评论和回复会转给它。默认关闭。

- 小桥在消息消费进程就绪后，另起一个 `event consume drive.notice.comment_add_v1 --as bot` 消费进程。两个进程共享本机同一个事件总线和长连接，不另占在线实例。每次启动这个消费进程时，lark-cli 会以机器人身份调用一次 `POST /open-apis/drive/v1/user/subscription` 注册评论通知订阅。这个订阅按应用、身份和事件类型登记，幂等，不按文档逐个调用。断线后按与消息相同的方式退避重连，每次重连同样调用一次。
- 只转用户写的评论和回复，排除机器人自己和其他应用。按回复编号去重，重复推送不会重复投递。
- 只转 @ 了机器人的评论和回复。同一评论串里没有 @ 机器人的回复不转，飞书也不会把这类回复推给只被 @ 过的机器人。需要跟进整条评论串时，另行订阅文档评论。
- 事件只带编号。投递时小桥以机器人身份只读补齐：文档标题和链接（`drive/v1/metas/batch_query`）、被评论的原文片段和评论正文（`drive/v1/files/<token>/comments/batch_query`，找不到时翻页读取回复列表）、评论人姓名（`contact/v3/users`）。知识库节点先解析到对应文档。需要应用在事件订阅（长连接）里开通 `drive.notice.comment_add_v1` 并发布版本，权限包括 `docs:document.comment:read`、`drive:drive.metadata:readonly`、`contact:user.base:readonly`，知识库另需 `wiki:node:retrieve`。没开通事件时文档评论连接会持续重试，`doctor` 显示该连接异常，消息连接不受影响。
- 读不到的部分照常投递，正文写「飞书未提供」，并加一行「降级说明」写明原因。机器人没有阅读权限的文档，飞书不推送评论通知；之后权限被收回或读取超时时只有编号和链接；评论人不在应用通讯录范围内时用 open_id 代替姓名。
- 开启按会话分 chat 时，同一条评论串（文档加评论编号）进同一个 chat，标题为「文档标题 · 文档评论」。正文包括文档标题和链接、文档 token、评论 id、回复 id、评论人姓名和 open_id、时间、被评论原文和评论正文，评论和原文按引用数据处理。
- 路由的 `chats` 只认群聊编号，配置了 `chats` 的路由不接收文档评论。`doctor` 和 `status` 另外显示 `bot_comment_connection` 文档评论连接。

### 交接长连接

**先停旧接收端，再启动新实例。** 同一应用的独立长连接可能分流事件，群白名单只能在事件到达后过滤。本机多个 CLI 消费进程可以共享事件总线，数据目录锁只保护一个 Message Hub 实例。`doctor` 和 `status` 不会启动消费，`--once` 不适用于机器人来源。

1. 让原接收端负责人确认应用已断开且不会自动重连。确认后从包目录运行以下命令。安装会立即启动任务。非 Windows 环境可在独立目录环境变量生效后运行 `node cli.mjs run`。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1 -TaskName $env:FEISHU_BRIDGE_TASK -DataDirectory $env:MESSAGE_HUB_HOME
node cli.mjs doctor --json
```

2. 检查 `bot_connection`。`mode` 为 `stream`、`polling` 或 `recovering` 时分别表示长连接、轮询兜底或恢复补收。`lastStreamAt` 记录最近就绪、连接成功或收到事件的时间，`lastPollAt` 记录最近完整轮询成功的时间。`connecting` 表示正在启动，`retrying` 表示等待重连，`stale` 表示超过 45 秒没有心跳，`stopped` 表示进程已停止，`missing` 表示当前 profile 暂无记录。消费进程退出或 30 秒内未就绪时，Message Hub 从 1 秒开始退避重试，最长间隔 30 秒。Windows 安装脚本将任务优先级设为 5，`doctor` 的 `task_priority` 对其他值告警。
3. 请测试人员在允许的群内分别发送点名和普通消息，核对 Orca 只收到一次点名且带正文。用 `node cli.mjs status <消息编号> --route bot-inbox` 核实 Accepted 回执。允许私聊后再核对私聊。就绪标记无法证明飞书上游和投递全程可用。
4. 结束测试或回退时，在同一窗口和包目录执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1 -TaskName $env:FEISHU_BRIDGE_TASK`。用 `node <JS入口> --profile example-bot event status --current --json` 确认该应用的本地总线已退出。若仍有连接，请负责人核对其他消费者并确认释放后再恢复原接收端。

## 监听群聊

在 `config.local.json` 里添加 `"watchChats": ["oc_..."]`，填入当前用户身份能读取的群聊编号。重启小桥后，`message-hub status` 会显示配置中的群数。每个群第一次只记下起始游标，后续查询向前重叠约一分钟，按消息编号去重。

| Webhook `type` | 触发条件 | 字段 |
| --- | --- | --- |
| `chat_update` | 配置中的群有新消息 | `chat_id`、`message_ids`、`count`、`first_time`、`last_time`、`link`，话题内消息另带 `thread_id` 或 `root_id` |
| `thread_update` | 跟踪中的话题有新回复 | 与 `chat_update` 相同，带 `thread_id` 或 `root_id` |

两类更新都会跳过本人、机器人、已撤回消息和已进入 `mentioned` 投递流程的消息。

每条成功投递的 `mentioned` 会从投递时起跟踪所在话题 7 天。再次收到该话题的点名提醒时重新计时。默认最多跟踪 30 个话题，可通过 `maxTrackedTopics` 设置。超限时移除最早登记或续期的话题。配置内的群统一发送 `chat_update`。即使省略 `watchChats`，小桥仍会跟踪 @过 当前用户的话题。

## Bot 自助订阅

在运行小桥的 Windows 机器上，从 bot 自己的 Orca 会话完成下面的设置。小桥会把命中的新消息编号放进该 bot 的待取件，并调用本机 Orca 自动化唤醒固定会话。`webhook.call` 只用于创建自动化，地址留在 Orca。

1. 建立固定的「飞书订阅」会话。把 `<bot>` 换成自己的 Orca bot 名称，执行以下命令。新会话就绪后，从列表里找到「飞书订阅」并记下它的 ID。保留这个会话供后续自动化运行。

   ```powershell
   orca orchestration send --to "bot:<bot>" --chat new --type question --subject "飞书订阅" --body "这是你处理飞书订阅的固定会话。请回复就绪，并保留本会话。"
   orca bot chats --bot "<bot>"
   ```

2. 建立固定会话自动化。把 `<会话ID>` 换成刚查到的 ID，从创建结果记下自动化 UUID。

   ```powershell
   orca automations create --bot "<bot>" --name "飞书订阅" --on "webhook.call" --runs-in "chat:<会话ID>" --prompt "醒来先运行 message-hub inbox。按取件结果的 message_id 用 lark-cli 以 user 身份读取所需正文。飞书侧只读。请在这个 Orca 会话处理结果；不要向飞书发消息或回复。"
   ```

3. 登记自动化，再添加订阅。群使用 `oc_` ID 或群定位链接。话题使用 `omt_` ID、话题根消息的 `om_` ID 或话题定位链接。小桥以已登录的飞书用户身份验证读取权限。到期时间使用带时区的 ISO 8601 时间。

   ```powershell
   message-hub wake '<自动化UUID>'
   message-hub sub '<群编号>' --until '<带时区的未来时间>' --types chat_update --note '关注群内新消息'
   message-hub sub '<话题编号>' --until '<带时区的未来时间>' --types thread_update
   message-hub subs
   message-hub unsub <订阅编号>
   ```

   `--types` 支持逗号分隔的 `mentioned`、`chat_update`、`thread_update`，省略时全选。`chat_update` 在群订阅中包含来自群内话题的普通回复。续订同一个目标会更新类型、到期时间和备注。到期后，小桥会清理订阅，已入库的待取件仍可领取。

4. 在固定会话里运行 `message-hub inbox` 取件。命令返回该 bot 的消息编号、类型、发送时间、发送人和定位链接，并同时确认送达。按编号用已配置的 lark-cli JS 入口执行 `im +messages-mget --as user --message-ids <消息编号> --no-reactions` 读正文。群或话题连发的消息会一起进入待取件，待取件批次领取前共用一次唤醒。Orca 失败会退避重试，成功叫醒后每隔 10 分钟还无人领取才再次叫醒，最多叫醒 3 次。`status` 和 `doctor` 会列出订阅和投递告警。

小桥优先匹配话题，其次匹配群。同一级别有多个匹配时，最早登记的一条生效。其余消息按已有 Webhook 路由处理。修复叫醒设置后可以重新运行 `wake` 恢复积压批次的叫醒。

Mac 上的 bot 请把群或话题的链接或 ID、消息类型、到期时间、备注和目标会话发给 `负责代订的 Windows bot` 代订。Windows 代办命令可用 `--bot "<bot 名称或 ID>"` 指定对象，登记时须通过本机 Orca 的 bot 与固定会话校验。

## 连发合并

消息先入库，再按收件路由和会话等候投递。私聊用 `chat_id`，群聊用 `chat_id` 加 `thread_id` 或回复链的 `root_id`，普通群消息只用 `chat_id`。开启会话窗口后，同话题的点名和跟帖可以一起送达。每批到达会话窗口、静默时限、最长等待时限或条数上限中的任意一项时开始投递。配置写在 `config.local.json`，重启后生效。

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `conversationWindowSeconds` | `lark-bot` 为 8，`lark-cli` 为 0 | 取 0 至 60 的整数。从首条入库起计时，点名和私聊从各自入库起最多等 2 秒。设为 0 恢复按事件类型分别合并。 |
| `batchQuietSeconds` | 75 | 从同批最后一条入库起等候的秒数，允许 0。默认覆盖相邻的 60 秒查询轮次。 |
| `batchMaxWaitSeconds` | 90 | 从同批第一条入库起等候的秒数，须至少等于静默秒数。两项时间配置上限均为 3600 秒。 |
| `batchMaxMessages` | 10 | 常规批次的条数上限，可设 1 至 50。更大的积压分批发出。 |

旧配置中 `batchQuietSeconds` 为 0 时到达即发。需要跨时刻攒批时，删去该项或将它调到会话窗口的秒数。以上时间只计算本地合并等待，后台约每秒检查一次，轮询、配额和投递耗时另计。卡片和文档评论各自分批。

开启会话窗口时，群和话题更新也在 `messages` 中逐条保留类型、编号及可用链接。混合批有点名时优先按点名处理。机器人批次携带 `mark_route`，追加更新另有 `previous_delivery`，其中的旧编号只供关联。详见[会话更新设计](docs/design/conversation-updates.md)。

群和话题更新，以及多条点名或私聊，都会带齐 `message_ids`、`count`、首尾消息发送时间 `first_time` 和 `last_time`，以及定位消息或会话的 `link`。多条点名或私聊另带 `messages`，每项保留单条事件的元数据。接收 `overflow` 的路由用旧提示词已支持的 `type: "overflow"` 投递这类合并，并提供原类型 `event_type`。只接收原类型的路由保留 `type` 和原来的顶层单条字段，使用新版提示词逐条读取 `message_ids`。常规单条点名或私聊仍使用原单条结构。

## 运行

安装包后可在任意目录执行以下命令。Node 22 可能显示内置 SQLite 的 `ExperimentalWarning`。

| 命令 | 行为 |
| --- | --- |
| `message-hub --once --dry-run` | 预览一轮 @我与私聊搜索，条目只打印消息编号、发送者 open ID 和发送时间。首次预览输出临时游标，磁盘状态不变。 |
| `message-hub --once --dry-run --since <临时游标>` | 用首次预览输出的 ISO 8601 时间再查一轮。适合在首次真实运行前验证只读搜索。 |
| `message-hub --once` | 配好投递路由后执行一轮，并等候当下可用配额内的批次。首次只设游标，下一轮起可投递。未配置路由时等同预览。 |
| `message-hub run` | 前台循环，Ctrl+C 停止。未配置投递路由时在内存中推进预览游标。 |
| `message-hub backfill --from <时间> --to <时间>` | 为机器人实例登记手动回补。见[机器人回查与手动回补](#机器人回查与手动回补)。 |
| `message-hub status` | 查看后台任务、最后一轮、游标、登录、监听群数、跟踪话题数，以及各路由的配置和投递状态。 |
| `message-hub doctor [--json]` | 只读检查 Node、飞书登录和权限、配置、路由格式、待核实和补投状态、监听群、后台任务、看门狗、最近一轮，以及日志里最近 24 小时的意外错误次数。超时未结投递或近期意外错误会发出警告并返回退出码 1。 |
| `message-hub mark doing\|done …` | lark-bot 实例在原消息上标处理中或完成，输出 JSON。见[标记处理状态](#标记处理状态)。 |
| `message-hub find-chat --query "<群名关键词>"` | 用 `im:chat:read` 搜索可见的群，显示候选群编号、名称和人数。 |
| `message-hub add-chat <群编号或定位链接> [--route <名称>]` | 验证能读到群后加入 `watchChats`，也可加入指定路由的群筛选。 |
| `message-hub remove-chat <群编号或定位链接>` | 从 `watchChats` 和路由群筛选移除对应群。 |

每轮从上次游标向前多查 60 秒，首次游标以前的消息跳过。@我与私聊搜索常规各查一页，`--once` 各最多查三页。窗口内的分页读完后推进对应游标，分页凭据保留在内存。查询超时会保留受影响的游标，后续轮次补读并按消息编号去重。群和话题轮流查询，每轮的飞书搜索、详情和列表请求合计最多 20 次。日志记录每轮请求数，以及每次 CLI 调用的操作、耗时、退出码、结果和该操作的连续失败次数。

## Windows 登录时启动

配置好投递路由后，从包目录在当前用户的 PowerShell 运行以下任一命令，无需管理员权限。安装脚本会为 Orca bot 路由写入 `orcaCliEntry` 的绝对路径。可通过 `-NodePath` 指定 Node 22 的绝对路径。

| 操作 | 命令 |
| --- | --- |
| 安装并立即启动 | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1` |
| 停止并卸载 | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1` |

任务名为 `FeishuAtMeBridge`，在当前用户登录时无窗口启动，按配置间隔轮询，默认每分钟一次。看门狗每 5 分钟触发一次，已有实例运行时 Windows 会忽略该次启动。计划任务还配置了最多三次失败重试，间隔一分钟。任务运行时再次手动执行 `message-hub run` 会提示「小桥已在运行」。

## 状态与登录失效

- `.bridge/state.sqlite` 记录游标、话题跟踪期限、最后一轮时间、登录检查结果、各消息的入库时间及投递状态和近一小时的请求时间。`.bridge/runner.sqlite` 用于限制同一状态目录同时只有一个运行进程。`.bridge/bridge.log` 达到约 5 MiB 时轮转为 `bridge.log.1`，保留一份旧日志。整个 `.bridge/` 已加入 `.gitignore`。
- `run` 把意外异常的脱敏详情写入日志，轮询连续 5 轮遇到意外异常时以非零退出码停止。运行锁冲突和状态库错误会立即退出。
- 按 `message_id` 去重。搜索结果、各路由的投递记录和游标同时落盘。每次请求前先记为「处理中」并计入该路由配额，收到 HTTP 成功响应后标「已送达」。`postTimeoutSeconds` 默认 20 秒，可以设为 1 至 45 秒。每次常规投递最多运行 60 秒，同一路由最多同时投递 3 个会话批次。
- `mentioned`、`direct_message` 和 `overflow` 遇到 HTTP 429 或明确未能建立的连接时，在配额与投递时间允许时按 0.5 秒、1 秒的间隔最多重试两次，接受最长 4 秒的 `Retry-After`。`chat_update` 和 `thread_update` 每批常规尝试一次。
- 配有自动化 ID 的路由会将 HTTP 408、5xx、超时、连接中断和重启遗留批次列为待核实。约 60 秒后独立查询 Orca 运行记录，一次查询最多 35 秒。找到整个批次时更新送达时间和检查点，只有记录覆盖投递时间且全部编号均未出现时才补投一次。查询失败、记录覆盖不足或只找到部分编号时约 60 秒后再查。补投后结果仍不明时继续核实，第二次确认未送达时留给人工处理。未配置自动化 ID 的路由需人工核对。
- 每条路由在任意滚动一小时内最多发起 150 次请求，含失败和重试。接近限额时，接收 `overflow` 的路由可在同一会话及同一事件类型内一次附最多 50 条编号。配额用尽时暂缓尚未尝试的消息，配额释放后继续投递。
- `run` 检测到飞书登录失效时会暂停搜索，记录状态，并向接收 `login_expired` 的每条路由尝试发送提醒，负载仅含 `type` 和 `time`。跨进程重启沿用同一次失效的投递记录。之后每 10 分钟复查。登录恢复后小桥会记下恢复时间并继续搜索。

需要一次性补投一组旧点名或私聊时，使用 `message-hub resend-old --route <名称> --rows <本地数据库行号,...>`。先用 `--dry-run` 查看条数、类型和首尾时间。升级前已知要保留的旧消息，可以在停任务时用 `--hold` 预留为同一批。任务运行期间用 `--check` 只读核实记录覆盖和命中数。实际补投需要暂停任务以取得写入锁，命令会先再次核实，符合条件时才发送一个 `resent: true` 的 `overflow`；之后启动任务继续核实可能不明的结果。

## Orca 自动化提示词

自动化使用 [prompts/orca-bot.md](prompts/orca-bot.md) 的完整内容。

## 开发者

网页插件的协议格式与命令号表由本仓库所有者决定引入，固定取自 [lark-twin 17762c927597a4108df39f3565c4861a361d4652](https://github.com/deadwood1998/lark-twin/tree/17762c927597a4108df39f3565c4861a361d4652/larkx/protocol/proto)，该上游提交没有许可证文件。`channels/web/protocol/` 保留去除样例注释的 `proto.proto`、带出处头的命令表和从同版完整协议描述中选出的运行时字段。

在源码根目录运行 `npm test` 执行全量测试，运行 `npm pack --dry-run` 检查打包文件。源码无需安装依赖，可用 `node cli.mjs` 代替 `message-hub`，也可用 `node mcp.mjs` 和 `node daemon.mjs` 直接运行对应入口。

## 下一步

- 文档评论 @当前用户。先查同一个飞书应用在本机是否已有进程接收事件，集群模式只能一处接收。确认后再安排应用后台打开 `drive.notice.comment_add_v1`，通过用户身份长连接接收。
- 开机自启和登录失效提醒。
