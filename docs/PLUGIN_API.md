# Feishu Agent Bridge 插件开发接口文档

插件是在 Worker 进程中直接执行的单文件 ESM 模块，用来拦截或增强飞书消息、调整 Agent 提示词、改变审批卡展示、改写最终回复，以及记录任务结果。

外部插件放在：

```text
~/.feishu-agent-bridge/plugins/<plugin-name>.mjs
```

也可以在面板的「插件」页通过本地文件路径或粘贴源码导入。导入成功后，还需要为目标 Bot 单独启用并保存配置。

> 安全提示：插件没有沙箱，会以 Feishu Agent Bridge Worker 的本机权限运行。模块导入时，顶层代码会立即执行；插件也可以读写本机文件、访问网络，并通过 `ctx.exec` 启动本机命令。只安装你信任且审查过的源码。`password` 配置只是在界面中掩码显示，不是加密的密钥保险箱。

## 1. 官方内置插件

当前有 4 个官方插件。它们都默认关闭，并且只能禁用，不能卸载。

### 1.1 自定义斜杠命令（`slash-custom`）

按行配置简单的 `/命令`，无需编写插件代码：

```text
/ping => 🏓 pong!
/review -> 请审查以下内容，重点关注边界条件与潜在 Bug：{{args}}
```

- `=>`：直接回复并拦截，后续插件和 Agent 不再处理。
- `->`：把 `{{args}}` 替换成命令参数，将展开后的文本继续交给 Agent。
- 可配置放行给 Agent 前是否先发送提示消息。
- 适合固定回复、提示词快捷入口和轻量工作流；复杂逻辑应使用外部插件。

### 1.2 审批卡隐藏工作目录（`approval-card-privacy`）

控制确认卡是否显示本地工作区、工作目录和模型信息。

- 默认配置 `showWorkingDirectory: false`，卡片直接从任务正文开始。
- 同时影响待审批卡以及批准、拒绝后的卡片展示。
- 只改变展示内容，不改变实际工作目录、审批权限、任务内容或执行参数。
- 适合群聊、截图或转发场景，避免暴露本机路径。

### 1.3 群聊回复位置（`group-reply-position`）

控制普通群聊中「顶层 @ 机器人」时，审批卡和最终结果发到哪里。

- 默认配置 `position: 'thread'`：在原消息的话题中回复。
- `position: 'group'`：直接在群里回复，并引用原提问。
- 已经在话题内发起的请求始终留在该话题。
- 私聊不受影响。
- 只改变发送位置，不改变 session key、权限判断或 Agent 执行逻辑。

### 1.4 可信来源通知（`trusted-source-notification`）

在普通用户消息解析前校验其他飞书机器人发送的 PR 通知。

- 发送者 Open ID、群范围和已选群全部保存在该 Bot 的插件配置中，不读取或修改 Agent 的允许用户/允许群。
- 只相信事件中的结构化应用发送者、结构化 @、租户、群 ID 和可见 PR URL；显示名、正文自称身份、隐藏卡片值都不能授权。
- `chat` 范围可用插件内的群选择器选择当前 Bot 已加入的群；`anyGroup` 必须显式选择。
- 当前只记录脱敏诊断和已核实发送者，不启动 Agent，也不执行 GitHub 写操作。

## 2. 交给 AI 时可直接使用的任务说明

建议把本文件一并提供给 AI，并附上下面的约束：

```text
请为 Feishu Agent Bridge 编写一个单文件 ESM 插件（.mjs）。

要求：
1. 只导出一个 `export default { meta, ...hooks }` 对象，不使用项目内私有模块。
2. `meta.id` 使用 2–64 位 [a-zA-Z0-9._-]；明确填写 name、version、author、description、docs、category、defaultEnabled、commands、configSchema。
3. 外部插件默认使用 `defaultEnabled: false`，由用户为每个 Bot 手动启用。
4. 只实现需求真正需要的 Hook；不要填写 `meta.hooks`，宿主会从实际函数自动识别。
5. `commands` 只用于界面展示；`onCommand` 内必须再次判断 `ctx.command`，不匹配时返回 `{ action: 'pass' }`。
6. 对 `ctx.config`、消息文本、命令参数和 storage 数据做类型检查；不要假设配置一定存在。
7. 只有确实需要处理原始应用/机器人事件时才使用 `beforeMessageParse`；用户事件必须返回 `{ action: 'pass' }`，且所有原始字段都要当作不可信输入。
8. 不要依赖 `onEvent`，当前没有运行时分发器。
9. 不要设计依赖自定义卡片按钮回调的功能；当前任意自定义 action 不会从飞书入口转发给插件的 `onCardAction`。
10. 不拼接 shell 命令。需要执行 CLI 时使用 `ctx.exec(command, args, options)`，命令和参数分开传入，并限制超时。
11. 不记录 token、密码、完整消息、隐私路径等敏感数据；`password` 字段不是加密存储。
12. 返回完整可导入源码，并在代码后说明：使用的 Hook、配置项、拦截/放行行为、安全风险和人工验证步骤。
13. 不虚构本文未声明的 API；不确定时选择更小、更安全的实现。
```

## 3. 最小可运行插件

```js
export default {
  meta: {
    id: 'hello-command',
    name: 'Hello 命令',
    version: '1.0.0',
    author: 'Community',
    description: '响应 /hello 命令。',
    docs: '启用后发送 `/hello 名字`。',
    category: 'command',
    defaultEnabled: false,
    commands: ['hello'],
    configSchema: []
  },

  onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }
    const name = ctx.args.trim() || '世界'
    return { action: 'handled', reply: `你好，${name}！` }
  }
}
```

只有 `meta.id` 和 `meta.name` 是加载必填项，但建议显式写全元数据，方便审查、维护和 AI 后续修改。

## 4. `meta` 元数据

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 必填。2–64 位，只能包含字母、数字、`.`、`_`、`-`；也是配置和持久化存储的命名空间。 |
| `name` | `string` | 必填。插件显示名称。 |
| `nameEn` | `string?` | 英文名称。 |
| `version` | `string?` | 默认 `1.0.0`。 |
| `author` | `string?` | 默认 `Community`。 |
| `description` | `string?` | 简介，默认空字符串。 |
| `descriptionEn` | `string?` | 英文简介。 |
| `docs` / `docsEn` | `string?` | 插件卡片内折叠显示的 Markdown 使用说明。 |
| `i18n` | `Record<string, LocalePack>?` | 多语言名称、简介和字段文案。 |
| `category` | `string?` | `command`、`context`、`postprocess`、`event` 或 `presentation`；默认 `command`。 |
| `defaultEnabled` | `boolean?` | 没有 Bot 级设置时是否启用；宿主默认 `true`，但外部插件强烈建议显式设置为 `false`。 |
| `commands` | `string[]?` | 仅用于界面展示，不会自动注册或过滤命令。 |
| `configSchema` | `Field[]?` | 声明式配置表单，默认 `[]`。 |

以下字段由宿主生成，外部插件不要依赖自己填写的值：

- `builtin`：外部插件固定为 `false`。
- `sourcePath`：宿主记录安装后的绝对路径。
- `hooks`：从导出对象上真实存在的 Hook 函数自动识别；手写的 `meta.hooks` 会被忽略。

`id` 必须与官方和其他外部插件保持唯一。当前注册逻辑遇到重复 ID 时会以后加载的插件替换先注册的插件，因此不要用官方插件 ID，也不要让多个外部文件共用同一 ID。

### 多语言

简单中英文可使用 `nameEn`、`descriptionEn`、`labelEn`、`descriptionEn`。更多语言可以使用：

```js
i18n: {
  zh: {
    name: '示例插件',
    description: '中文简介',
    fields: {
      greeting: {
        label: '问候语',
        description: '回复前缀',
        placeholder: '你好'
      }
    }
  }
}
```

## 5. 实际执行顺序

同一个 Hook 中，官方插件先运行，外部插件随后按文件名升序运行。插件抛出的异常会被捕获并记录，通常不会主动终止后续插件链。

```text
beforeMessageParse（原始事件；早于用户解析器）
→ 用户消息解析
→ 触发规则 / 白名单 / @ 检查
→ resolveReplyTarget
→ 内置 /new、/stop、/start（命中后直接结束，不进入插件命令 Hook）
→ onMessage
→ onCommand
→ 暂停状态检查、多模态与历史消息处理
→ beforePrompt
→ 进入 Agent 调度
→ beforeConfirm（仅任务需要确认时）
→ Agent 执行
→ afterReply
→ 默认发送（未被 suppress 时）
→ afterSend
→ onError（仅 Agent 返回失败结果时）
```

注意：`resolveReplyTarget` 实际发生在内置命令前；`beforeConfirm` 属于 Agent 调度阶段，不会在每条消息上触发。

## 6. 通用 `ctx`

除 `onCardAction` 和保留的 `onEvent` 外，Hook 都会收到以下基础字段和方法：

`beforeMessageParse` 是例外：此时还没有用户消息、会话 key 或回复目标，只提供它自己章节中列出的早期上下文。

| 字段 / 方法 | 说明 |
| --- | --- |
| `ctx.locale` | `'zh'` 或 `'en'`，来自 Worker 所在系统的 locale，不一定等于面板语言。 |
| `ctx.bot` | 当前完整 Bot 配置。不要输出其中可能敏感的本机路径或标识。 |
| `ctx.stats` | 当前 Bot 统计信息。 |
| `ctx.runtime` | 当前连接状态和活跃任务数。 |
| `ctx.sessionKey` | 当前会话 key。 |
| `ctx.chatId` | 当前飞书会话 ID。 |
| `ctx.chatType` | `p2p`、`group` 或 `topic`。顶层群 @ 可能已被映射为 `topic`。 |
| `ctx.threadId` | 话题 ID，可能不存在。 |
| `ctx.senderOpenId` | 发送者 open_id，可能不存在。 |
| `ctx.messageId` | 当前来源消息 ID。 |
| `ctx.config` | `configSchema` 默认值与该 Bot 保存值的浅合并结果。 |
| `await ctx.reply(text)` | 按当前回复目标发送纯文本。 |
| `await ctx.sendMarkdownCard(title, markdown, footer?)` | 发送标准 Markdown 卡片。 |
| `await ctx.sendCard(card)` | 发送完整飞书交互卡片 JSON。发送成功不代表自定义按钮回调可用。 |
| `await ctx.sendMessage(chatId, text)` | 主动向指定 `chat_id` 发送文本。使用前应确认目标范围和权限。 |
| `ctx.storage.get/set/delete` | 插件 ID 级 JSON 持久化。详见第 10 节。 |
| `await ctx.exec(command, args, options?)` | 无 shell 的 CLI 执行接口。详见第 10 节。 |
| `ctx.log(level, message)` | 写入插件日志；level 为 `info`、`warn` 或 `error`。 |

## 7. Hook 参考

### 7.1 `beforeMessageParse(ctx)`

在 `im.message.receive_v1` 原始事件到达后、宿主用户消息解析器之前运行。适用于需要基于结构化事件字段识别应用/机器人发送者的插件，不适合普通文本增强。

上下文仅包含：

- `locale`、`bot`、`config`、`storage`、`log`；
- `rawEvent: unknown`：原始飞书事件，插件必须逐字段做类型、空值和长度检查；
- `fetchCardContent(chatId, messageId)`：只读取同一条交互卡片，并由宿主核对返回条目的 `message_id`、`chat_id`、删除状态与消息类型；不匹配或无权限返回 `undefined`。

返回：`{ action: 'pass' } | { action: 'handled' } | void`。

- `pass` / `void`：继续下一个早期插件，全部结束后进入宿主用户解析器。
- `handled`：停止整个消息入口，不再进入用户解析、规则或 Agent。
- Hook 异常会记录后继续；插件不能把异常当作授权成功。
- 处理应用事件时，必须明确让 `sender_type: user` 返回 `pass`，否则会截断正常用户消息。

### 7.2 `resolveReplyTarget(ctx)`

最早运行，用于选择审批卡、过程消息和最终结果的回复位置。

附加字段：

- `sourceChatType`：用户真实发送位置。
- `effectiveChatType`：经过顶层群 @ 到话题映射后的类型。
- `isTopLevelGroupMention`：是否为普通群顶层 @。
- `replyInThread`：当前是否在话题中回复。
- `replyToMessageId?`：当前引用或回复的消息 ID。

返回：`{ replyInThread?, replyToMessageId? } | void`。后运行的插件会看到前一个插件已更新的值。

### 7.3 `onMessage(ctx)`

对每条通过规则检查、且未被内置命令处理的消息触发。

附加字段：`rawText`、`messageType`、`attachmentCount`。

此时图片、语音、文件和合并转发内容尚未完成解析，只有附件数量，不要在这里读取附件正文。

### 7.4 `onCommand(ctx)`

当当前文本能解析成 `/command` 时触发。`command` 已转为小写且不含 `/`，`args` 已去除首尾空白，`rawText` 是当前插件链处理后的文本。

内置 `/new`、`/stop`、`/start` 在此之前处理，因此插件收不到这三个命令。`commands` 只是展示信息，必须自行判断 `ctx.command`。

`onMessage` 与 `onCommand` 共用返回协议：

```ts
{ action: 'pass' }
{ action: 'handled', reply?, card? }
{ action: 'continue', reply?, card?, modifiedText?, extraContext? }
```

- `pass`：不处理，继续下一个插件。
- `handled`：可先发送 `reply`/`card`，然后结束整个入站链，不再进入 Agent。
- `continue`：可发送提示、改写后续文本并注入上下文，然后继续下一个插件和 Agent。
- `modifiedText` 会成为后续插件看到的文本。
- 多个 `extraContext` 按插件顺序收集，随后放到最终用户内容之前。

### 7.5 `beforePrompt(ctx)`

多模态和历史上下文处理后、发给 Agent 前运行。附加字段为当前 `prompt`。

返回：`{ prompt?, extraContext?, abort?, reply?, card? } | void`。

- `prompt` 替换当前提示词。
- `extraContext` 会添加到当前提示词前面。
- `abort: true` 结束本次请求；建议同时返回 `reply` 或 `card`，否则用户会看到静默终止。

### 7.6 `beforeConfirm(ctx)`

只在需要审批确认卡时运行。

附加字段：`agentName`、`workspaceName?`、`workspaceId?`、`cwd`、`promptPreview`、`model?`、`replyInThread`、`isTopLevelGroupMention`。

返回：`{ agentName?, workspaceName?, cwd?, showWorkspace?, card? } | void`。

- `showWorkspace: false` 隐藏默认卡片中的工作区、目录和模型。
- 修改 `cwd` 等字段只改变卡片展示，不改变 Agent 的真实执行参数。
- `card` 必须是完整确认卡，并自行保留有效的批准/拒绝 action、`token` 和 `botId`；遗漏会导致无法审批。
- 多个插件返回 `card` 时，后运行者覆盖前一个结果。

### 7.7 `afterReply(ctx)`

Agent 完成后、默认结果发送前运行。附加字段：`prompt`、`replyText`、`ok`、`durationMs`。

返回：`{ replyText?, suppress?, extraReply?, extraCard? } | void`。

- `replyText` 改写传给后续插件及默认发送逻辑的正文。
- `extraReply` / `extraCard` 会立即额外发送。
- 任意插件设置 `suppress: true` 后，该次默认发送保持被抑制；后续插件不能恢复。

### 7.8 `afterSend(ctx)`

默认发送阶段结束后异步运行。附加字段：`prompt`、`replyText`、`ok`、`durationMs`、`sentMessageId?`。

即使 `afterReply` 抑制了默认发送也会运行，此时 `sentMessageId` 可能是 `undefined`。适合尽力而为的归档和统计，不应承担必须完成的主流程。

### 7.9 `onError(ctx)`

只在 Agent 返回失败结果后异步运行，附加字段：`prompt`、`error`、`durationMs`。

插件自身抛出的异常只会被宿主记录，不会进入 `onError`。

### 7.10 当前不可依赖的 Hook

- `onEvent`：类型和 Hook 检测中保留，但当前没有运行时分发器，不会被调用。
- `onCardAction`：运行时只可能把宿主已识别的非保留 action（目前主要是宿主生成的 `followup`）交给插件。任意自定义卡片 action 会在到达插件前被飞书入口拒绝；`approve`、`reject` 和 `fab_*` 由宿主直接处理。它不是通用自定义按钮 API，当前不要生成依赖自定义按钮回调的插件。

## 8. `configSchema`

| `type` | 值 / UI | 常用属性 |
| --- | --- | --- |
| `boolean` | 布尔开关 | `defaultValue` |
| `string` | 单行文本 | `placeholder`、`defaultValue` |
| `password` | 掩码单行文本 | `placeholder`、`defaultValue`；仅遮挡显示，不加密 |
| `number` | 数字输入 | `min`、`max`、`defaultValue` |
| `select` | 下拉单选 | `options: [{ value, label, labelEn? }]` |
| `radio` | 单选按钮组 | `options: [{ value, label, labelEn? }]` |
| `textarea` | 多行文本 | `placeholder`、`defaultValue` |
| `tags` | 字符串数组 | `placeholder`、`defaultValue: string[]` |
| `chat-picker` | 多个 `chat_id` + 当前 Bot 群选择器 | `placeholder`、`defaultValue: string[]` |
| `kv` | 字符串键值表 | `defaultValue: Record<string, string>` |
| `notice` | 只读说明 | `label`、`description` |
| `divider` | 只读分组标题 | `label` |

所有字段通用属性包括 `key`、`label`、`labelEn`、`description`、`descriptionEn`。`visibleWhen: { key, equals }` 可让字段仅在同一插件的另一个字段等于指定布尔、字符串或数字时显示。需要读取的字段应使用稳定且唯一的 `key`。配置合并是浅合并，嵌套对象不会递归合并。

`chat-picker` 保存字符串数组。用户既可手动填写真实 `chat_id`，也可按需调用 `bots.listChats` 从该 Bot 已加入且返回可核实 ID 的群中选择；选择只修改当前插件草稿，仍需保存 Bot 配置，不会自动申请权限、读取群消息或写入 Agent 的 allow/deny 列表。

## 9. 完整命令插件示例

```js
export default {
  meta: {
    id: 'hello-counter',
    name: '问候计数器',
    nameEn: 'Hello Counter',
    version: '1.0.0',
    author: 'Community',
    description: '响应 /hello，并记录每个 Bot 的调用次数。',
    descriptionEn: 'Handles /hello and stores a counter per Bot.',
    docs: '发送 `/hello Evan`。开启“交给 Agent”后，会把问候请求继续交给 Agent。',
    docsEn: 'Send `/hello Evan`. Enable “Continue to Agent” to forward the request.',
    category: 'command',
    defaultEnabled: false,
    commands: ['hello'],
    configSchema: [
      {
        key: 'greeting',
        label: '问候语',
        labelEn: 'Greeting',
        type: 'string',
        defaultValue: '你好'
      },
      {
        key: 'continueToAgent',
        label: '交给 Agent 继续处理',
        labelEn: 'Continue to Agent',
        type: 'boolean',
        defaultValue: false
      }
    ]
  },

  async onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }

    const greeting =
      typeof ctx.config.greeting === 'string' && ctx.config.greeting.trim()
        ? ctx.config.greeting.trim()
        : '你好'
    const target = ctx.args.trim() || '世界'
    const storageKey = `${ctx.bot.id}:count`
    const oldValue = await ctx.storage.get(storageKey)
    const count = typeof oldValue === 'number' && Number.isFinite(oldValue) ? oldValue + 1 : 1
    await ctx.storage.set(storageKey, count)

    if (ctx.config.continueToAgent === true) {
      return {
        action: 'continue',
        reply: `已收到第 ${count} 次 /hello，正在交给 Agent。`,
        modifiedText: `请用自然、简短的语气对 ${target} 说：${greeting}`
      }
    }

    return {
      action: 'handled',
      reply: `${greeting}，${target}！这是当前 Bot 的第 ${count} 次问候。`
    }
  }
}
```

## 10. 存储、CLI 与并发边界

### `ctx.storage`

- 存储文件按插件 ID 隔离，但同一插件的所有 Bot 共用一份数据。
- 需要 Bot 隔离时使用 `${ctx.bot.id}:key` 这样的 key。
- 仅保存可 JSON 序列化的值；不要保存函数、循环引用或敏感凭据。
- `get → 修改 → set` 不是原子操作。并发消息可能互相覆盖，计数器只适合低并发或允许近似的场景。
- 卸载插件只删除插件源码，不删除 `~/.feishu-agent-bridge/plugin-data/` 中的数据。

### `ctx.exec`

```js
const result = await ctx.exec('git', ['status', '--short'], {
  cwd: ctx.bot.cwd,
  timeoutMs: 5000
})
```

- 不经过 shell，必须把命令和每个参数分开传入；不要传 `git status` 这样的整串命令。
- 可执行文件必须存在于 Worker 的 `PATH`。
- 默认超时 8000ms；最小 500ms，最大 30000ms。
- 返回 `{ stdout, stderr, exitCode }`；启动失败或超时可能抛异常，应按需求捕获。
- 不要把未经校验的用户输入变成可执行文件名、工作目录或危险参数。

## 11. 安装、重载与排错

1. 保存为 `.mjs` 或 `.js`，导出默认插件对象。
2. 在面板「插件」页导入文件或粘贴源码。
3. 检查插件卡片中的名称、版本、Hook、命令和配置是否符合预期。
4. 为目标 Bot 启用插件并保存。
5. 用不影响真实业务的消息验证 `pass`、`handled`、`continue` 和失败路径。
6. 查看面板日志中的 `[plugin:<id>]` 记录。
7. 修改外部文件后，在插件页执行重载；外部插件会重新按文件名排序加载。

常见问题：

- 加载失败：检查默认导出、`meta.id` 格式、语法和顶层 import。
- 插件可见但不执行：检查目标 Bot 是否启用、Hook 名称是否正确，以及内置命令是否提前拦截。
- 命令无响应：`commands` 不负责路由，确认 `onCommand` 判断了小写 `ctx.command`。
- 配置看似丢失：确认已保存当前 Bot；不同 Bot 的启用状态和配置独立。
- 卡片按钮无回调：当前自定义 action 不会路由给外部插件，这是能力边界，不是插件代码问题。
- 插件异常后链路仍继续：Hook 异常会被捕获和记录；如需正常拦截，请返回协议值，不要依赖抛异常。

## 12. AI 生成代码审查清单

导入 AI 生成的插件前，至少确认：

- [ ] 只有可信的单文件源码，没有混淆代码、远程下载后执行或可疑顶层副作用。
- [ ] `meta.id` 合法且不会与已安装插件冲突。
- [ ] `defaultEnabled` 明确为 `false`。
- [ ] 只实现必要 Hook，没有依赖 `onEvent` 或自定义 `onCardAction`。
- [ ] `onCommand` 对不匹配命令返回 `pass`。
- [ ] `handled`、`continue`、`abort` 和 `suppress` 的选择符合预期，不会静默吞消息。
- [ ] 所有 `ctx.config`、storage 和用户输入都做了类型、空值、长度及范围校验。
- [ ] 没有记录或发送 token、密码、本机路径、完整隐私消息等敏感信息。
- [ ] `ctx.exec` 不使用 shell 拼接，有固定命令、参数白名单、合理 cwd 和超时。
- [ ] storage key 是否需要按 Bot 隔离；并发覆盖是否可接受。
- [ ] 自定义确认卡保留了审批 action、token 和 botId；不需要时优先使用宿主默认卡。
- [ ] 失败路径有清晰日志和用户反馈，但不会把内部异常细节直接暴露给群聊。
- [ ] 已人工验证私聊、顶层群 @、已有话题、插件关闭、配置缺失和 Agent 失败等相关场景。

## 13. 当前能力边界

- 插件 API 没有稳定版本协商字段；升级 Bridge 后应重新核对本文和实际行为。
- 外部插件不是 npm 包系统，宿主不自动安装依赖。优先使用 Node 内置模块或部署环境已有能力。
- 插件运行在 Worker 内，没有资源配额和进程隔离；耗时 Hook 会延迟消息链路。
- `onEvent` 尚未分发，自定义卡片 action 尚未开放给外部插件。
- 配置不是密钥管理系统，storage 也不是事务数据库。
- Hook 异常默认记录后继续，不能把抛异常当作控制流程。
