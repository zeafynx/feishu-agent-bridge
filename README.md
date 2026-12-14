![Feishu Agent Bridge：飞书发任务，Orca 工作区执行，飞书流式卡片回复](assets/cover.webp)

# Feishu Agent Bridge（飞书智能体桥接）

将 **飞书（Feishu）/ Lark** 机器人通过官方 `WSClient` 长连接接入本机 **Orca Coding Agent**（`Claude Code`、`Codex CLI`、`Pi`、`Gemini CLI`），无需公网服务器或内网穿透。

## 安装

```sh
orca plugin install evanbiz08/feishu-agent-bridge
```

这是在本机执行代码的社区插件。请先审阅代码和 Orca 的权限摘要，再按 Orca 打印的指纹确认安装。仅允许信任的用户使用，建议绑定专用工作区；把群加入允许群等于允许群成员发起任务。

## 从源码构建

需要 Node.js 22+、npm 和 Orca CLI。在仓库根目录运行：

```sh
npm ci
orca plugin types .
npm run typecheck
npm run build
orca plugin validate .
```

---

## 快速使用指南（在 Orca 中如何打开）

启用本插件后，请先在 Orca 左侧**打开或进入任意一个会话 / 工作区（Workspace）**，然后任选以下两种方式打开配置界面：

### 方式 A：在中间/左侧主工作区标签页宽屏打开（推荐）
1. 进入任意一个工作区后，点击主编辑区顶部标签栏的 **`+` 号按钮**；
2. 在下拉菜单中点击 **`Feishu Agent Bridge`**（或按 `Cmd/Ctrl + Shift + P` 搜索 `Feishu Agent Bridge`），即可以独立宽屏主标签页打开完整控制台。

### 方式 B：在右侧常驻边栏打开
1. 进入任意一个工作区后，点击窗口右上角的 **「展开右侧边栏布局」** 按钮；
2. 在右侧工具栏顶部图标栏中，点击 **机器人图标（`Feishu Bridge`）** 即可打开面板。

> *关于最左侧工作区列表栏（Worktree Sidebar）的说明*：Orca 当前插件规范（Host API 1.10）中，`contributes.sidebarCards` 仍为预留字段（必须为空数组），暂未开放第三方插件挂载到最左侧会话树列表；因此本插件同时提供了 **主编辑区标签页（Main Tab）** 与 **右侧边栏面板（Right Sidebar）** 两种入口。

---

## 接入飞书机器人的两种方式

首次使用时点击 **「接入第一个机器人」**；已有机器人时点击列表旁的 **「+」**：

### 1. 扫码 / 浏览器一键授权（推荐，零手动配置）
- 基于飞书官方 SDK `Lark.registerApp` 设备授权流，在弹窗中直接生成二维码与授权链接。
- 使用**手机飞书 / Lark 扫码**，或点击 **「在浏览器中打开授权页」** 一键确认：
  - 自动创建机器人应用并开启 **机器人能力**；
  - 自动开通消息读写权限、订阅 `im.message.receive_v1` 长连接事件与 `card.action.trigger` 卡片回调；
  - 自动拉取 `App ID`、`App Secret`、机器人头像，并自动将扫码人的 `open_id` 加入允许的发送者名单与管理员列表。

### 2. 手动输入已有应用凭证
若已有飞书开放平台企业自建应用，可按以下 5 步检查配置后填入 `App ID` 与 `App Secret`：
1. 登录 [飞书开放平台](https://open.feishu.cn/app)（或国际版 [Lark 开放平台](https://open.larksuite.com/app)）创建企业自建应用，并在「应用能力」开启 **机器人**。
2. 在「权限管理」开通：`im:message`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`。
3. 在「事件与回调 → 事件配置」选择 **使用长连接接收事件（WebSocket）**，添加 `im.message.receive_v1`。
4. （可选，用于“需确认模式”审批卡片）在「回调配置」选择 **长连接** 并添加 `card.action.trigger`。
5. 在「版本管理与发布」创建版本并发布。

**最近聊天上下文**：在「高级 / 开发者功能」可为每个机器人单独设置群聊或话题的历史消息拉取条数（1–50，默认 50）。需要飞书消息列表权限；只将过滤、截断后的近期内容作为上下文，不影响私聊和会话保留轮数。

---

## 核心特性

- **多机器人独立运行**：每个机器人拥有独立的飞书长连接、规则模板、绑定工作区、并发上限与启停开关。
- **机器人头像**：从飞书返回的头像地址读取并缓存图片，无需面板连接外部图床。
- **显式工作区绑定**：在面板中选择具体的 Orca 工作区（worktree 或 folder workspace），按工作区 ID 精确执行；多个工作区共享同一目录时也不会串。默认直接复用该工作区创建时的 Agent 与默认模型。
- **确认与过程展示**：执行确认卡显示任务正文和确认、取消按钮，可按设置显示工作目录和模型。每轮只有最后一条 Assistant 消息作为正文，之前的思考/看图/中间消息进入可折叠的「执行过程」面板。
- **三种回复形态**：交互卡片（支持 CardKit 2.0 流式与群聊快捷按钮）、Markdown 富文本气泡、纯文本气泡。
- **AI 生成快捷追问**：模型根据本轮内容决定是否生成 2–3 条简短追问；没有合适内容就不显示，不会每轮都塞同一组。
- **处理中表情**：可开关；任务开始时在用户原消息上贴 `OnIt`，成功、失败或停止后自动移除。
- **配置持久化**：机器人配置除写入 Orca 插件存储外，还会以 0600 权限镜像到 `~/.feishu-agent-bridge/bots.json`，避免 Orca 更新或 dev/安装切换导致插件存储命名空间变化后机器人消失。
- **上下文分层**：角色 / System Prompt / 业务上下文只在会话首次同步时注入一次；大量业务上下文建议放进「上下文 / 规范目录」，Agent 按需读取目录内的 `AGENTS.md`、`CLAUDE.md` 或 `.feishu-rules.md`，不会每轮重复塞入上下文窗口。每轮只保留一行极简飞书协议。所有系统注入块都用 `[FEISHU_BRIDGE]`、`[BOT_ROLE_AND_RULES]`、`[BUSINESS_CONTEXT]`、`[STRICT_READ_ONLY_MODE]` 这类方括号边界包起来，用户自己的消息保持原样，模型更容易区分指令与用户内容。
- **统一 Agent 适配层**：自动检测本机已安装的 Coding Agent，所有执行都通过 Orca 工作区会话完成。
- **可扩展插件系统**：内置插件集中在面板顶部的折叠区、默认关闭且不可卸载；外部 `.mjs` 插件支持安装/卸载、按 Bot 配置、声明式 UI 组件、插件自带文档，以及原始事件 `beforeMessageParse`、展示 `beforeConfirm`、路由 `resolveReplyTarget` 等 hooks。开发外部插件前请阅读 [插件开发接口文档](./docs/PLUGIN_API.md)。
- **会话记忆与内置指令**：按机器人和私聊或群聊持久化上下文，同群各话题共用会话，支持 `/new`、`/stop`、`/start`。
- **任务超时**：默认 600 秒（10 分钟），面板可调 10–3600 秒；旧版 120 秒默认值会自动迁移到 600 秒，超时回复会提示当前限制。
- **三档安全控制**：默认开启允许名单与群聊 `@` 触发；“只读”仅向 Agent 提供提示，不强制文件系统只读；确认卡仅批准整次任务（请求者或管理员均可批准），不逐条审批命令。自动执行不等待确认。
- **可信来源通知插件（默认关闭，仅诊断）**：发送者与群范围独立保存在插件配置中，不复用 Agent 允许名单；通过精确 `open_id`、结构化 @、唯一 PR、租户与去重校验后，只记录脱敏诊断并记住已核实的来源发送者，不启动 Agent，也不提供 GitHub 写路径。详见 [docs/trusted-bot-notifications.md](./docs/trusted-bot-notifications.md)。

---

## 新开或续聊 Orca 会话

同一机器人在同一飞书群中复用一个 Orca 会话，包括不同成员和话题的提问。飞书回复仍按原消息定位。新建群会话的标题形如 `产品讨论群 · 飞书 · 助手`；已有应用可开通 `im:chat:read` 以显示群名，读取失败时显示群 ID。升级前已按话题创建的 Orca 会话可继续回看，旧聊天记录不会自动合并。若要另起对话，在飞书发送 `/new`：下一条消息新开 Orca 会话，保留工作区 / Agent / 模型设置，不删除原 Orca 会话。`/start` 显示当前绑定与就绪状态。

在插件 **会话记录** 页，可为某个私聊或群聊选择「下条消息新开会话」或「选择已有 Orca Chat」。只有当前绑定工作区、相同 Agent、空闲且未绑定到其他飞书对话的 Chat 可选；不会恢复已关闭的历史会话。绑定到群聊后，该会话的后续回复会发到群里，请确认上下文适合共享。

任务运行或等待确认时不能切换。续聊时会短暂出现一个 `Feishu Bridge · relay` 终端，这是插件自己的 Orca 发件端，发送后自动关闭。不将飞书消息键入裸终端，也不会调用独立的 Agent CLI。Windows 上由 PowerShell 完成发送。

---

## 权限声明（Capabilities）

| 权限 | 用途说明 |
|---|---|
| `storage:own` | 在插件私有目录保存机器人非敏感配置、规则、会话上下文与统计数据。 |
| `secrets:own` | 将 `App Secret`、`Verification Token`、`Encrypt Key` 交给 Orca 凭据存储，不随项目提交；具体保护方式由宿主决定。 |
| `notifications:show` | 当飞书连接断开、凭证失效或 Agent 任务异常时发送桌面通知。 |
| `workspace:read` | 读取当前 Orca 工作区列表与焦点路径，方便一键绑定 Agent 工作目录。 |

---

## 隐私与合规声明

- **完全免费开源**：无付费墙、无 License 校验。
- **零遥测与零追踪**：不收集任何用户行为或统计数据。
- **数据流向**：飞书/Lark 处理消息和卡片；Orca 将任务交给你配置的 Agent。模型提供商、工具或 MCP 服务可能收到提示词、代码和上下文。对话历史保存在本机 Orca 和插件存储；不要把敏感会话绑定到群聊。

本项目以 MIT 许可发布。Orca、飞书和 Lark 的名称及标识属于各自权利人；本项目不是官方插件。

开发与集成架构详见 [docs/AGENT_INTEGRATION.md](./docs/AGENT_INTEGRATION.md)。
