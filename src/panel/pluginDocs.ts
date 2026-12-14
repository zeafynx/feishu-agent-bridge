export const PLUGIN_STARTER_TEMPLATE = `export default {
  meta: {
    id: 'my-custom-plugin',
    name: '自定义示例插件',
    version: '1.0.0',
    author: 'Community',
    description: '演示安全的斜杠命令拦截、消息增强与持久化存储。',
    docs: '启用后发送 /hello 名字。关闭“交给 Agent”时直接回复；开启时继续交给 Agent。',
    category: 'command',
    defaultEnabled: false,
    commands: ['hello'],
    configSchema: [
      {
        key: 'greeting',
        label: '打招呼前缀',
        type: 'string',
        defaultValue: '你好'
      },
      {
        key: 'continueToAgent',
        label: '交给 Agent 继续处理',
        type: 'boolean',
        defaultValue: false
      }
    ]
  },

  async onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }

    const prefix =
      typeof ctx.config.greeting === 'string' && ctx.config.greeting.trim()
        ? ctx.config.greeting.trim()
        : '你好'
    const target = ctx.args.trim() || '世界'
    const storageKey = ctx.bot.id + ':count'
    const oldCount = await ctx.storage.get(storageKey)
    const count = typeof oldCount === 'number' && Number.isFinite(oldCount) ? oldCount + 1 : 1
    await ctx.storage.set(storageKey, count)

    if (ctx.config.continueToAgent === true) {
      return {
        action: 'continue',
        reply: '已触发 /hello，正在交给 Agent 处理…',
        modifiedText: '请用自然、简短的语气对 ' + target + ' 说：' + prefix
      }
    }

    return {
      action: 'handled',
      reply: prefix + '，' + target + '！这是当前 Bot 的第 ' + count + ' 次问候。'
    }
  }
}
`

export const PLUGIN_STARTER_TEMPLATE_EN = `export default {
  meta: {
    id: 'my-custom-plugin',
    name: 'My Custom Plugin',
    version: '1.0.0',
    author: 'Community',
    description: 'Demonstrates safe slash-command interception, prompt enhancement, and storage.',
    docs: 'Enable the plugin, then send /hello Name. It can reply directly or continue to the Agent.',
    category: 'command',
    defaultEnabled: false,
    commands: ['hello'],
    i18n: {
      zh: {
        name: '自定义示例插件',
        description: '演示安全的斜杠命令拦截、消息增强与持久化存储。',
        fields: {
          greeting: { label: '打招呼前缀' },
          continueToAgent: { label: '交给 Agent 继续处理' }
        }
      }
    },
    configSchema: [
      {
        key: 'greeting',
        label: 'Greeting prefix',
        type: 'string',
        defaultValue: 'Hello'
      },
      {
        key: 'continueToAgent',
        label: 'Continue to Agent',
        type: 'boolean',
        defaultValue: false
      }
    ]
  },

  async onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }

    const prefix =
      typeof ctx.config.greeting === 'string' && ctx.config.greeting.trim()
        ? ctx.config.greeting.trim()
        : 'Hello'
    const target = ctx.args.trim() || 'World'
    const storageKey = ctx.bot.id + ':count'
    const oldCount = await ctx.storage.get(storageKey)
    const count = typeof oldCount === 'number' && Number.isFinite(oldCount) ? oldCount + 1 : 1
    await ctx.storage.set(storageKey, count)

    if (ctx.config.continueToAgent === true) {
      return {
        action: 'continue',
        reply: 'Triggered /hello, forwarding to the Agent…',
        modifiedText: 'Greet ' + target + ' naturally and briefly using: ' + prefix
      }
    }

    return {
      action: 'handled',
      reply: prefix + ', ' + target + '! This is call #' + count + ' for this Bot.'
    }
  }
}
`

export const PLUGIN_API_DOC_MD = `# 插件开发接口文档

外部插件是运行在 Worker 进程里的单文件 ESM 模块，安装目录为：

\`\`\`text
~/.feishu-agent-bridge/plugins/<name>.mjs
\`\`\`

> 插件没有沙箱，导入时顶层代码会立即执行，并拥有 Worker 的本机权限。只导入可信源码。\`password\` 仅掩码显示，不是加密密钥存储。

## 一、官方内置插件

当前有 4 个官方插件，均默认关闭且不能卸载：

### 自定义斜杠命令（\`slash-custom\`）

- \`/ping => pong\`：直接回复并拦截，不进入 Agent。
- \`/review -> 请审查：{{args}}\`：替换参数后继续交给 Agent。
- 适合固定回复和提示词快捷入口。

### 审批卡隐藏工作目录（\`approval-card-privacy\`）

- 默认隐藏工作区、路径和模型，审批卡直接从任务正文开始。
- 同时作用于待审批、已批准和已拒绝卡片。
- 只改变展示，不改变真实执行目录、权限或任务参数。

### 群聊回复位置（\`group-reply-position\`）

- 控制普通群顶层 @ 时，在话题中回复还是直接发到群里。
- 默认 \`thread\`；已有话题和私聊保持原样。
- 只改变发送位置，不改变 session key 或 Agent 执行。

### 可信来源通知（\`trusted-source-notification\`）

- 在普通用户消息解析前校验其他飞书机器人发送的 PR 通知。
- 发送者 Open ID 和群范围独立保存在插件配置中，不读取或修改 Agent 允许名单。
- 指定群可使用当前 Bot 的群选择器；任意群必须显式选择。
- 当前只记录脱敏诊断，不启动 Agent，也不执行 GitHub 写操作。

## 二、让 AI 生成插件时的约束

把本页提供给 AI，并明确要求：

1. 生成单文件 \`.mjs\`，只导出 \`export default { meta, ...hooks }\`。
2. 外部插件显式设置 \`defaultEnabled: false\`。
3. 只实现真正需要的 Hook；不要写 \`meta.hooks\`，宿主会自动检测。
4. \`commands\` 只是展示元数据；\`onCommand\` 必须判断 \`ctx.command\`，不匹配时返回 \`pass\`。
5. 对配置、参数和 storage 数据做类型与空值检查。
6. 只有处理原始应用/机器人事件时才使用 \`beforeMessageParse\`；用户事件必须返回 \`pass\`。
7. 不依赖 \`onEvent\` 或自定义卡片按钮回调，它们当前不可用。
8. CLI 必须使用 \`ctx.exec(command, args, options)\`，禁止拼接 shell 命令。
9. 不记录 token、密码、完整隐私消息或本机敏感路径。
10. 说明使用的 Hook、拦截/放行行为、安全风险和人工验证步骤。
11. 不虚构本页没有的 API。

## 三、最小示例

\`\`\`js
export default {
  meta: {
    id: 'hello-command',
    name: 'Hello 命令',
    description: '响应 /hello。',
    docs: '启用后发送 /hello 名字。',
    category: 'command',
    defaultEnabled: false,
    commands: ['hello'],
    configSchema: []
  },
  onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }
    return { action: 'handled', reply: '你好，' + (ctx.args.trim() || '世界') + '！' }
  }
}
\`\`\`

## 四、meta 字段

- \`id\`：必填；2–64 位，只能使用 \`[a-zA-Z0-9._-]\`。
- \`name\`：必填；显示名称。
- \`nameEn\`：英文名称。
- \`version\`：默认 \`1.0.0\`。
- \`author\`：默认 \`Community\`。
- \`description\` / \`descriptionEn\`：中英文简介。
- \`docs\` / \`docsEn\`：插件卡片中的 Markdown 说明。
- \`i18n\`：多语言名称、简介和字段文案。
- \`category\`：\`command\`、\`context\`、\`postprocess\`、\`event\`、\`presentation\`；默认 \`command\`。
- \`defaultEnabled\`：宿主默认值为 \`true\`；外部插件应显式使用 \`false\`。
- \`commands\`：仅展示，不自动注册命令。
- \`configSchema\`：声明式配置表单，默认空数组。

只有 \`id\` 和 \`name\` 是加载必填项。\`builtin\`、\`sourcePath\` 和 \`hooks\` 由宿主生成；手写 \`meta.hooks\` 会被忽略。

\`id\` 必须唯一。重复 ID 会由后加载的插件替换先注册的插件，因此不要使用官方插件 ID，也不要让多个外部文件共用同一 ID。

## 五、真实执行顺序

\`\`\`text
beforeMessageParse（原始事件）
→ 用户消息解析与规则/白名单检查
→ resolveReplyTarget
→ 内置 /new、/stop、/start
→ onMessage
→ onCommand
→ 多模态与历史消息处理
→ beforePrompt
→ Agent 调度
→ beforeConfirm（仅需要审批时）
→ Agent 执行
→ afterReply
→ 默认发送（未 suppress 时）
→ afterSend
→ onError（仅 Agent 失败时）
\`\`\`

官方插件先运行，外部插件按文件名升序运行。Hook 抛出的异常会被捕获并写日志，通常不会终止后续插件链。

## 六、通用 ctx

除 \`beforeMessageParse\` 外，普通消息/Agent Hook 使用以下通用上下文；早期 Hook 尚无会话 key 或回复目标。

- \`locale\`：Worker 系统语言产生的 \`zh\` 或 \`en\`，不一定等于面板语言。
- \`bot\` / \`stats\` / \`runtime\`：当前 Bot、统计和运行状态。
- \`sessionKey\`：当前会话 key。
- \`chatId\` / \`chatType\` / \`threadId?\`：会话和话题信息。
- \`senderOpenId?\` / \`messageId\`：用户和来源消息信息。
- \`config\`：schema 默认值与当前 Bot 保存值的浅合并。
- \`reply(text)\`：按当前回复目标发送文本。
- \`sendMarkdownCard(title, md, footer?)\`：发送标准 Markdown 卡片。
- \`sendCard(card)\`：发送完整卡片 JSON；不代表自定义按钮回调可用。
- \`sendMessage(chatId, text)\`：向指定 chat_id 主动发文本。
- \`storage.get/set/delete\`：插件 ID 级 JSON 存储。
- \`exec(command, args, options?)\`：无 shell 的 CLI 执行。
- \`log(level, message)\`：写入插件日志。

## 七、Hook 行为

### \`beforeMessageParse\`

最早运行，在宿主用户消息解析器之前收到原始 \`im.message.receive_v1\` 事件。上下文只有 \`locale\`、\`bot\`、\`rawEvent\`、\`config\`、\`storage\`、\`fetchCardContent(chatId, messageId)\` 和 \`log\`。

- \`rawEvent\` 是 \`unknown\`，必须逐字段校验，不能相信显示名或正文自称身份。
- \`fetchCardContent\` 只在宿主核对同一 message/chat、未删除且仍为交互卡片后返回内容。
- 返回 \`pass\` 继续；返回 \`handled\` 停止整个消息入口。
- 处理机器人事件的插件必须让用户事件返回 \`pass\`，避免截断正常消息。

### \`resolveReplyTarget\`

最早运行。字段：\`sourceChatType\`、\`effectiveChatType\`、\`isTopLevelGroupMention\`、\`replyInThread\`、\`replyToMessageId?\`。返回 \`{ replyInThread?, replyToMessageId? }\`。

### \`onMessage\`

字段：\`rawText\`、\`messageType\`、\`attachmentCount\`。此时附件正文尚未解析，只有数量。

### \`onCommand\`

字段：\`command\`、\`args\`、\`rawText\`。\`command\` 已转小写且不含斜杠。插件收不到内置 \`/new\`、\`/stop\`、\`/start\`。

\`onMessage\` 与 \`onCommand\` 返回：

- \`{ action: 'pass' }\`：不处理。
- \`{ action: 'handled', reply?, card? }\`：回复后结束，不进入 Agent。
- \`{ action: 'continue', reply?, card?, modifiedText?, extraContext? }\`：修改文本或上下文后继续。

### \`beforePrompt\`

字段：\`prompt\`。返回 \`{ prompt?, extraContext?, abort?, reply?, card? }\`。使用 \`abort: true\` 时应同时给用户反馈，避免静默结束。

### \`beforeConfirm\`

只在需要审批时运行。字段包括 Agent、工作区、\`cwd\`、提示词预览、模型和回复位置。返回 \`{ agentName?, workspaceName?, cwd?, showWorkspace?, card? }\`。

它只修改展示，不修改真实执行参数。自定义 \`card\` 必须保留批准/拒绝 action、token 和 botId，否则无法审批。

### \`afterReply\`

字段：\`prompt\`、\`replyText\`、\`ok\`、\`durationMs\`。返回 \`{ replyText?, suppress?, extraReply?, extraCard? }\`。一旦任意插件设置 \`suppress: true\`，后续插件不能恢复默认发送。

### \`afterSend\`

默认发送阶段后异步运行。即使已 suppress 也会运行，此时 \`sentMessageId\` 可能为空。

### \`onError\`

仅 Agent 返回失败时运行。插件自身异常不会触发它。

### 当前不可依赖

- \`onEvent\`：类型中保留，但没有运行时分发器。
- \`onCardAction\`：只可能收到宿主已识别的非保留 action（目前主要是宿主生成的 \`followup\`）。任意自定义 action 会在进入插件前被拒绝；\`approve\`、\`reject\`、\`fab_*\` 由宿主直接处理。它不是通用自定义按钮 API。

## 八、configSchema

支持 \`boolean\`、\`string\`、\`password\`、\`number\`、\`select\`、\`radio\`、\`textarea\`、\`tags\`、\`chat-picker\`、\`kv\`、\`notice\`、\`divider\`。

- 通用字段：\`key\`、\`label\`、\`labelEn\`、\`description\`、\`descriptionEn\`、\`placeholder\`、\`defaultValue\`。
- 数字支持 \`min\` / \`max\`；选择项使用 \`options: [{ value, label, labelEn? }]\`。
- \`tags\` 保存为字符串数组；\`kv\` 保存为字符串键值对象。
- \`chat-picker\` 保存 chat_id 字符串数组，可手填或从当前 Bot 已加入的群中选择；只修改插件配置，不修改 Agent allow/deny 列表。
- \`visibleWhen: { key, equals }\` 可按同一插件另一字段的精确值控制显示。
- \`notice\` / \`divider\` 只展示，不保存值。
- \`password\` 只掩码显示，不加密。

## 九、存储与 CLI

- storage 按插件 ID 隔离，但同一插件的所有 Bot 共用；需要隔离时使用 \`ctx.bot.id + ':key'\`。
- 只存 JSON 值；\`get → set\` 不是原子操作，并发写入可能覆盖。
- 卸载源码不会删除 plugin-data。
- \`ctx.exec\` 不经过 shell，命令和参数必须分开传入。
- 命令必须在 Worker PATH 中；默认超时 8000ms，范围 500–30000ms。
- 返回 \`{ stdout, stderr, exitCode }\`；不要把未校验输入变成命令、cwd 或危险参数。

## 十、安装与审查

1. 导入 \`.mjs\` / \`.js\` 文件或粘贴源码。
2. 检查名称、版本、Hook、命令和配置。
3. 为目标 Bot 启用并保存。
4. 验证插件关闭、配置缺失、pass、handled、continue 和失败路径。
5. 在日志中查找 \`[plugin:<id>]\`。

导入 AI 代码前确认：默认关闭、无混淆或远程下载执行、无敏感日志、输入有校验、CLI 无 shell 拼接、storage 隔离合理、不依赖未开放 Hook，并覆盖私聊、顶层群 @、已有话题和 Agent 失败等相关场景。
`

export const PLUGIN_API_DOC_MD_EN = `# Plugin SDK Documentation

External plugins are single-file ESM modules executed inside the Worker process. They are installed under:

\`\`\`text
~/.feishu-agent-bridge/plugins/<name>.mjs
\`\`\`

> Plugins are not sandboxed. Top-level module code runs immediately on import and has the Worker's local privileges. Install reviewed, trusted source only. A \`password\` field is UI masking, not encrypted secret storage.

## 1. Official built-in plugins

Four official plugins are available. All are disabled by default and cannot be uninstalled.

### Custom Slash Commands (\`slash-custom\`)

- \`/ping => pong\`: reply directly and intercept before the Agent.
- \`/review -> Review this: {{args}}\`: replace the arguments and continue to the Agent.
- Intended for fixed replies and prompt shortcuts.

### Approval Card Privacy (\`approval-card-privacy\`)

- With workspace details hidden, the approval card starts with the task.
- Applies to pending, approved, and rejected cards.
- Presentation only; execution directory, permissions, and task parameters do not change.

### Group Reply Position (\`group-reply-position\`)

- Selects thread or group delivery for a top-level group @mention.
- Defaults to \`thread\`; existing topics and direct messages are unchanged.
- Delivery placement only; session keys and Agent execution do not change.

### Trusted Source Notifications (\`trusted-source-notification\`)

- Authenticates PR notifications from another Feishu bot before normal user parsing.
- Sender Open IDs and group scope live only in plugin configuration and never change Agent allow-lists.
- Selected groups use the current Bot's joined-group picker; any-group scope must be explicit.
- Accepted events currently produce redacted diagnostics only and never start an Agent or perform GitHub writes.

## 2. Instructions for AI-generated plugins

Give this page to the AI and require it to:

1. Produce one \`.mjs\` file exporting \`export default { meta, ...hooks }\`.
2. Set \`defaultEnabled: false\` explicitly.
3. Implement only required hooks. Do not declare \`meta.hooks\`; the host detects real functions.
4. Treat \`commands\` as display metadata. \`onCommand\` must inspect \`ctx.command\` and return \`pass\` when unmatched.
5. Type-check config, arguments, and stored values.
6. Use \`beforeMessageParse\` only for raw application/bot events; user events must return \`pass\`.
7. Never depend on \`onEvent\` or custom card button callbacks; they are not currently usable.
8. Use \`ctx.exec(command, args, options)\`; never concatenate shell commands.
9. Never log tokens, passwords, complete private messages, or sensitive local paths.
10. Explain hooks, interception behavior, risks, and manual verification.
11. Do not invent APIs not documented here.

## 3. Minimal example

\`\`\`js
export default {
  meta: {
    id: 'hello-command',
    name: 'Hello Command',
    description: 'Handles /hello.',
    docs: 'Enable it, then send /hello Name.',
    category: 'command',
    defaultEnabled: false,
    commands: ['hello'],
    configSchema: []
  },
  onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }
    return { action: 'handled', reply: 'Hello, ' + (ctx.args.trim() || 'World') + '!' }
  }
}
\`\`\`

## 4. meta fields

- \`id\`: required; 2–64 characters from \`[a-zA-Z0-9._-]\`.
- \`name\`: required display name.
- \`nameEn\`: optional English name.
- \`version\`: defaults to \`1.0.0\`.
- \`author\`: defaults to \`Community\`.
- \`description\` / \`descriptionEn\`: localized summaries.
- \`docs\` / \`docsEn\`: Markdown guide in the plugin card.
- \`i18n\`: localized name, description, and field strings.
- \`category\`: \`command\`, \`context\`, \`postprocess\`, \`event\`, or \`presentation\`; defaults to \`command\`.
- \`defaultEnabled\`: host default is \`true\`; external plugins should explicitly use \`false\`.
- \`commands\`: display metadata only; it does not register commands.
- \`configSchema\`: declarative form fields; defaults to an empty array.

Only \`id\` and \`name\` are required for loading. \`builtin\`, \`sourcePath\`, and \`hooks\` are host-generated. A user-provided \`meta.hooks\` value is ignored.

The \`id\` must be unique. A later plugin with the same ID replaces the earlier registration, so never reuse an official ID or share one ID across external files.

## 5. Actual execution order

\`\`\`text
beforeMessageParse (raw event)
→ user parsing and trigger / allow-list checks
→ resolveReplyTarget
→ built-in /new, /stop, /start
→ onMessage
→ onCommand
→ multimodal and history enrichment
→ beforePrompt
→ Agent dispatch
→ beforeConfirm (confirmation-required tasks only)
→ Agent execution
→ afterReply
→ default delivery unless suppressed
→ afterSend
→ onError for failed Agent results
\`\`\`

Built-ins run first. External plugins then run in filename order. Hook exceptions are caught and logged and normally do not stop later plugins.

## 6. Base ctx

All regular message/Agent hooks use this base context except \`beforeMessageParse\`, which runs before a session key or reply target exists.

- \`locale\`: \`zh\` or \`en\` from the Worker host locale, not necessarily the panel locale.
- \`bot\` / \`stats\` / \`runtime\`: current Bot configuration, statistics, and runtime state.
- \`sessionKey\`: current session key.
- \`chatId\` / \`chatType\` / \`threadId?\`: chat and topic information.
- \`senderOpenId?\` / \`messageId\`: sender and source message information.
- \`config\`: shallow merge of schema defaults and saved per-Bot overrides.
- \`reply(text)\`: send text to the current reply target.
- \`sendMarkdownCard(title, md, footer?)\`: send a standard Markdown card.
- \`sendCard(card)\`: send raw card JSON; this does not make custom action callbacks available.
- \`sendMessage(chatId, text)\`: proactively send text to a chat_id.
- \`storage.get/set/delete\`: plugin-ID-scoped JSON storage.
- \`exec(command, args, options?)\`: shell-free CLI execution.
- \`log(level, message)\`: write a scoped plugin log.

## 7. Hook behavior

### \`beforeMessageParse\`

Runs first, before the host user-message parser, with the raw \`im.message.receive_v1\` event. Its context contains only \`locale\`, \`bot\`, \`rawEvent\`, \`config\`, \`storage\`, \`fetchCardContent(chatId, messageId)\`, and \`log\`.

- \`rawEvent\` is \`unknown\`; validate every field and never trust display names or identity claims in message text.
- \`fetchCardContent\` returns content only after the host verifies the same message/chat, deletion state, and interactive type.
- Return \`pass\` to continue or \`handled\` to stop the entire inbound path.
- Plugins handling bot events must return \`pass\` for user events.

### \`resolveReplyTarget\`

Runs first. Fields: \`sourceChatType\`, \`effectiveChatType\`, \`isTopLevelGroupMention\`, \`replyInThread\`, and \`replyToMessageId?\`. Return \`{ replyInThread?, replyToMessageId? }\`.

### \`onMessage\`

Fields: \`rawText\`, \`messageType\`, and \`attachmentCount\`. Attachment contents are not enriched yet; only the count is available.

### \`onCommand\`

Fields: \`command\`, \`args\`, and \`rawText\`. The command is lowercase without \`/\`. Plugins do not receive built-in \`/new\`, \`/stop\`, or \`/start\`.

\`onMessage\` and \`onCommand\` return:

- \`{ action: 'pass' }\`: do nothing.
- \`{ action: 'handled', reply?, card? }\`: optionally reply, then stop before the Agent.
- \`{ action: 'continue', reply?, card?, modifiedText?, extraContext? }\`: modify and continue.

### \`beforePrompt\`

Receives \`prompt\` and returns \`{ prompt?, extraContext?, abort?, reply?, card? }\`. An aborted request should include user feedback to avoid silent termination.

### \`beforeConfirm\`

Runs only when confirmation is required. It receives Agent, workspace, cwd, prompt preview, model, and reply-position fields. Return \`{ agentName?, workspaceName?, cwd?, showWorkspace?, card? }\`.

It changes presentation only, not real execution arguments. A replacement card must preserve valid approve/reject actions, token, and botId.

### \`afterReply\`

Receives \`prompt\`, \`replyText\`, \`ok\`, and \`durationMs\`. Return \`{ replyText?, suppress?, extraReply?, extraCard? }\`. Suppression is sticky; later plugins cannot restore default delivery.

### \`afterSend\`

Runs asynchronously after the delivery stage. It still runs after suppression, so \`sentMessageId\` may be undefined.

### \`onError\`

Runs only for a failed Agent result. Plugin exceptions do not trigger it.

### Not currently dependable

- \`onEvent\`: present in types, but no runtime dispatcher calls it.
- \`onCardAction\`: plugins can only see host-recognized, non-reserved actions (currently mainly the host-generated \`followup\`). Arbitrary custom actions are rejected before plugins; \`approve\`, \`reject\`, and \`fab_*\` are handled directly by the host. This is not a general custom-button API.

## 8. configSchema

Supported types: \`boolean\`, \`string\`, \`password\`, \`number\`, \`select\`, \`radio\`, \`textarea\`, \`tags\`, \`chat-picker\`, \`kv\`, \`notice\`, and \`divider\`.

- Common fields: \`key\`, \`label\`, \`labelEn\`, \`description\`, \`descriptionEn\`, \`placeholder\`, and \`defaultValue\`.
- Numbers support \`min\` / \`max\`; choices use \`options: [{ value, label, labelEn? }]\`.
- \`tags\` stores \`string[]\`; \`kv\` stores a string map.
- \`chat-picker\` stores a chat_id string array and can choose from groups joined by the current Bot; it never updates Agent allow/deny lists.
- \`visibleWhen: { key, equals }\` conditionally shows a field using an exact sibling-field value.
- \`notice\` and \`divider\` are display-only.
- \`password\` masks the UI only; it is not encrypted.

## 9. Storage and CLI boundaries

- Storage is scoped by plugin ID but shared by all Bots using that plugin. Prefix keys with \`ctx.bot.id + ':key'\` when isolation is needed.
- Store JSON values only. Read-modify-write is not atomic, so concurrent updates can overwrite each other.
- Uninstalling source does not delete plugin data.
- \`ctx.exec\` does not use a shell. Pass the executable and argument array separately.
- The executable must be on the Worker PATH. Timeout defaults to 8000ms and is clamped to 500–30000ms.
- It returns \`{ stdout, stderr, exitCode }\`. Never turn unchecked user input into a command, cwd, or dangerous argument.

## 10. Install and review

1. Import a \`.mjs\` / \`.js\` file or paste source.
2. Inspect the displayed metadata, hooks, commands, and configuration.
3. Enable it for the intended Bot and save.
4. Verify disabled, missing-config, pass, handled, continue, and failure paths.
5. Inspect logs for \`[plugin:<id>]\`.

Before importing AI-generated code, confirm that it is disabled by default, contains no obfuscation or download-and-execute logic, validates inputs, avoids sensitive logs and shell concatenation, uses suitable per-Bot storage keys, does not depend on unavailable hooks, and covers relevant DM, top-level group mention, existing-topic, and Agent-failure cases.
`
