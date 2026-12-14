import type { BridgePlugin } from '../types'

const DOC = `### 审批卡隐私

- 打开 **显示工作目录** 时，任务正文上方会显示工作路径和已配置的模型。
- 关闭时，确认卡直接从任务正文开始。
- 该设置同时作用于待审批卡片，以及批准/取消后的卡片。
- 任务本身的工作目录不会改变，Agent 仍在原来的工作区执行。

插件只改确认卡的展示，不改变审批权限、任务内容或执行路径。`

const DOC_EN = `### Approval Card Privacy

- Enable **Show working directory** to display the working path and any configured model above the task.
- With the setting off, the card starts with the task.
- The setting applies to the pending card and the approved/rejected card.
- The task still runs in the same working directory; only the card presentation changes.

The plugin does not change approval permissions, task content or the execution path.`

export const approvalCardPrivacyPlugin: BridgePlugin = {
  meta: {
    id: 'approval-card-privacy',
    name: '审批卡隐藏工作目录',
    nameEn: 'Approval Card Privacy',
    version: '1.0.0',
    author: 'Feishu Agent Bridge',
    description: '隐藏审批卡中的工作目录和模型，适合群聊、转发和截图。',
    descriptionEn:
      'Hide working directories and model names on approval cards.',
    category: 'presentation',
    builtin: true,
    defaultEnabled: false,
    hooks: ['beforeConfirm'],
    docs: DOC,
    docsEn: DOC_EN,
    configSchema: [
      {
        key: 'showWorkingDirectory',
        label: '在审批卡中显示工作目录',
        labelEn: 'Show working directory in approval cards',
        type: 'boolean',
        defaultValue: false,
        description: '关闭后，确认卡直接从任务正文开始。',
        descriptionEn: 'When off, the card starts with the task.'
      }
    ]
  },

  beforeConfirm(ctx) {
    return { showWorkspace: ctx.config.showWorkingDirectory === true }
  }
}
