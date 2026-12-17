# Agent Integration Architecture (`docs/AGENT_INTEGRATION.md`)

> Updated: 2026-12-02
> Verified against: Orca `1.4.284`, Orca Plugin Host API `1.10`, Orca Runtime CLI.

## 1. Core Principle: 100% Orca Runtime Driven (No Direct Raw CLI Spawning)

Feishu Agent Bridge uses the public `orca` CLI and Plugin Host API (`orca.host.call`) for agent discovery, session creation, multi-turn messaging, and transcript reading. For paired environments, the CLI handles authentication and routing when given `--environment`.

Restoring a closed Chat tab on this branch uses **private Orca interfaces**. The worker loads the matching CLI runtime from `app.asar.unpacked` and uses its local client or saved paired connection. This depends on Orca's package layout and protocol and is incompatible with [community directory requirements](https://github.com/evanbiz08/feishu-agent-bridge/issues/21).

Why this matters:
1. **Live Visibility in Orca UI**: Every Feishu conversation opens and updates a real **`飞书 · <Bot Name>`** Chat / Agent session right inside the target Orca workspace so you can watch tool calls, file reads, and diffs live in Orca.
2. **Single Source of Truth for Models & Accounts**: Directly inherits the model, reasoning effort, account, and MCP servers configured inside Orca (`Settings → Agents`), without reading private `~/.claude` / `~/.codex` / `~/.pi` files.

---

## 2. How Orca Host API & Orca Runtime CLI Work Together

| Responsibility | API / Command Used | Notes |
|---|---|---|
| Read workspaces & active path | `orca.host.call('workspace.list')` / `workspace.readContext` + `orca worktree ps/list --environment local --json` | Merges host rows (folder workspaces, focused id) with CLI rows (`createdWithAgent`, `address.worktree`). The panel binds an exact workspace id. |
| Encrypted secrets & storage | `orca.host.call('secrets.*')` & `orca.host.call('storage.*')` | Stores `App Secret` in Orca secret storage (`secrets:own`) and bot/session state in private storage (`storage:own`). |
| Status bar keep-alive & alerts | `orca.host.call('statusBar.update')` & `orca.host.call('notifications.show')` | Keeps the worker alive while enabled and sends desktop notifications on errors. |
| List available Orca agents | `orca agent installed --environment local --json` | Returns exact agents enabled in Orca (`claude`, `claude-agent-teams`, `codex`, `pi`, `antigravity`, etc.) and the user's default agent. |
| Start first turn in workspace | `orca agent launch --environment local --agent <id> --worktree <selector> --prompt <text> --json` + `orca chat rename` | `<selector>` comes from the bound workspace's `address.worktree` (or `id:<worktreeId>` / `folder:<id>`), never from the active directory. Opens a Chat/Terminal titled `飞书 · <Bot Name>`. |
| Restore a closed Chat tab | `orchestration.partyLocation` → `session.tabs.list` → `agentSession.reveal` | Resolve the current session after `/clear`, verify its workspace, and reopen only a missing tab. Paired hosts use caller-scoped navigation. |
| Deliver follow-up turns | `orca agent send` + `orca agent wait` for Chat, `orca orchestration send` for terminals | Chat delivery uses the original binding and a per-turn receipt. Terminal follow-ups keep the short-lived relay terminal. |
| Stream & read assistant replies | `orca agent show` + `orca agent read orca_session_id:<id> --environment local --json` | Polls structured conversation entries (`user` / `assistant` / `error`) and streams updates back to Feishu cards. The `[FEISHU_RUN_ID:...]` marker associates results, restart recovery, and terminal stop attempts with the originating turn. |

---

## 3. Unified `AgentAdapter` Contract

All Orca-installed agents implement `AgentAdapter` via `OrcaAgentAdapter` (`src/worker/agents/adapters.ts`), so when Orca Plugin Host API adds native JS methods for structured Chat launch/send/read in a future `1.x` minor version, swapping the transport inside `OrcaAgentAdapter` requires zero changes to the pipeline or UI.

---

## 4. Workspace Identity & Harness Inheritance

Orca worktree ids are full `<repo-id>::<path>` values; folder workspaces use ids such as `folder:<uuid>`. A path alone is not a stable identity: several workspaces may point at the same directory, and the active workspace can change between messages.

| Layer | What it uses |
|---|---|
| Panel | `WorkspaceOption.id` is persisted as `BotConfig.workspaceId` (no longer just `cwd`). |
| Dispatch | Resolves the exact id from the merged `workspace.list` + `worktree ps/list` result; a missing bound workspace fails loudly instead of falling back. |
| Adapter | Passes `workspaceId`, `workspaceSelector` (`address.worktree`), `workspaceName`, `workspacePath`, and the resolved agent to the runner. |
| Launch | `orca agent launch --worktree <selector>`; never trusts the focused/active directory when an id is bound. |

Agent inheritance: an empty `BotConfig.agentId` means “use the bound workspace's creation-time agent” (`createdWithAgent` from `orca worktree list`, falling back to the first open agent in `worktree ps`). An empty `BotConfig.model` means “do not pass `--model`”, so the agent's own configured default model applies. Orca does not record a creation-time model separately, so this is the only faithful inheritance path. An explicit agent/model in the panel overrides the workspace default. The panel's model list is read through the worker's `agents.models` RPC, which calls `orca agent models --agent <id> --environment <env> --json` and also accepts a model catalog returned in an Orca error response (for example a signed-out provider); when no catalog is available the panel falls back to manual model ID entry.

---

## 5. Reply Formats & AI Quick Replies

| Format | Feishu transport | Notes |
|---|---|---|
| `card` | `msg_type: interactive` (Card JSON 2.0, optional CardKit 2.0) | Only format that supports live streaming and group quick-reply buttons. |
| `markdown` | `msg_type: post` with a single `tag: 'md'` element | Native Markdown rendering, no card frame. Sent once at completion; optional CoT progress underneath. |
| `text` | `msg_type: text` | Markdown is flattened to plain text. Sent once at completion; optional CoT progress underneath. |

A turn can contain several assistant messages (tool/image progress plus the final answer). The bridge uses **message order**, not text matching: only the turn's last assistant message becomes the card body; earlier assistant messages are passed as `processNotes` and rendered inside the existing collapsible `collapsible_panel`. No substring filtering or content-based truncation is used.

The execution-confirmation card is deliberately minimal: the task text plus `✅ 确认执行` / `取消` actions, with an optional workspace path/model line above the task (controlled by `showWorkspace`). Resolved cards replace the buttons with a status note. Quick-reply card buttons refresh the originating group/topic history before dispatching the follow-up.

Quick replies are entirely model-generated: the prompt asks for one final `<followups>a | b | c</followups>` line only when a natural next step exists. `extractAiFollowUps()` strips the tag, drops generic/over-long items, and keeps at most three; P2P uses Feishu `pushFollowUp` bubbles, group/topic cards use callback buttons. There is no static fallback set, so a reply without a tag shows no quick entries.

The rule block is deliberately one compact, bracket-delimited line because it is re-injected on every relayed turn:

```text
[FEISHU_BRIDGE] Answer here; ignore Orca botRequest/handoff JSON; no orchestration reply. Quick replies: only when 2–3 topic-specific next steps fit, end with `<followups>a|b|c</followups>` (≤12 chars each); else omit. [/FEISHU_BRIDGE]
```

Local files and images are declared separately through the `[FEISHU_FILE_OUTPUT]` instruction. The Agent writes them into a per-session directory and appends `<files><file name="name.ext">/path</file></files>` to the reply; the bridge uploads only canonical paths inside that directory, embeds images up to 10 MB and sends larger images/other files via `im.v1.file.create`. Markdown image syntax and bare local paths are not treated as upload requests.

All bridge-injected content is wrapped this way (`BOT_ROLE_AND_RULES`, `BUSINESS_CONTEXT`, `STRICT_READ_ONLY_MODE`, `FEISHU_FILE_OUTPUT`) so it is easy to distinguish from the user's own message. Text coming from users, chat history, quotes, forwards and linked documents has matching host tags escaped (`escapeHostTags`) before it is concatenated into a prompt.

Context is layered instead of repeated:

1. **Once per Orca binding**: `SessionRecord.contextSynced` tracks whether the bot's `systemPrompt` and optional `contextDir` pointer have been delivered. A new binding, a manually selected Orca Chat, `/new`, or a changed System Prompt/contextDir resets it; the next turn injects the block once. Every later turn sends only the user message + the compact Feishu line.
2. **Large business context**: set `contextDir` (supports `~` and workspace-relative paths). The injected block is only a pointer: it names the resolved directory and lists the actual top-level Markdown rule files (priority: `AGENTS.md`, `CLAUDE.md`, `README.md`, `rules.md`, `.feishu-rules.md`, then other `.md` files). The agent reads only what the task needs; the bridge never pastes the directory contents.
3. **Workspace conventions**: the Orca agent already reads the workspace's own `AGENTS.md`/`CLAUDE.md`; `contextDir` is for context that lives outside the workspace or is shared by several workspaces.
4. **Recent chat history**: the first turn of a session fetches recent group/topic messages (`historyContextEnabled` / `historyMaxMessages`); follow-up turns fetch only user messages after the previous Feishu trigger (`followUpHistoryEnabled` / `followUpHistoryMaxMessages`). Older configs migrate from `autoFetchThreadContext` / `chatContextMessageLimit`. History keeps sender names and mention identities, filters system/CoT/control noise, downloads bounded attachments, reads linked docs, and clips each message to `historyMaxCharsPerMessage` (default 500).
5. **Linked Feishu docs**: docx/wiki links in user text, voice transcripts or merged forwards are read by the bridge itself with tenant identity (up to 3 docs / 10 embedded images, bounded time and size). Failure reasons are passed to the Agent so it tells the user instead of trying to fetch them.

## 6. Safety, Recall and Restart Recovery

- **Offline filter**: messages created before the bot connection started are ignored by default (`ignoreOfflineMessages: false` opts out).
- **Recall**: the worker subscribes to `im.message.recalled_v1`. A recalled trigger cancels its own Feishu task, skips the final reply, and preserves session history.
- **`/stop`**: cancels the current Feishu task. If the corresponding local or paired Orca Chat turn is still running, stop it manually in Orca. For terminals, the bridge checks the turn marker and terminal state before attempting to send Escape through `orca terminal send`.
- **Follow-up delivery** uses one background `orca agent wait` while polling the transcript for live chunks. When `agent show` reports no places and `agent read` confirms the same idle Chat, the bridge checks the tab before sending. If it cannot verify the workspace or restore a readable tab, it keeps the binding and asks the user to reopen the Chat manually and resend. Only `agent_unknown` before delivery triggers a replacement. The binding changes after a successful launch.
- **Open-run journal**: each started task writes a record to `~/.feishu-agent-bridge/open-runs.json` (0600), updated with its Orca binding, card and progress refs, and deleted when answered/cancelled. On worker start, records younger than 24 hours are resumed: the bridge waits for the bot client, polls the journal-marked Orca turn, updates the original card or sends a final Markdown/text reply, and otherwise tells the user to resend.
- **Native progress**: for Markdown/text replies with `cotProgressEnabled`, the bridge creates a Feishu CoT progress component via `/open-apis/im/v1/message_cot` and reports start, tool calls and completion; failures degrade silently to normal replies.

Working reactions use `im.v1.messageReaction.create` / `.delete` (`im:message` already covers both). The default `OnIt` falls back to `EYES` / `THUMBSUP` when a tenant rejects an emoji type; failures never block the task.

Bot configs are written both to Orca plugin storage (`fab:bots:v1` + `fab:bots:meta:v1`) and to `~/.feishu-agent-bridge/bots.json` (mode 0600). On load the newer snapshot wins; an empty host store is restored from the mirror and re-synced. The mirror contains only non-secret config; `App Secret` / tokens remain exclusively in Orca's encrypted `secrets:own` store, so a plugin-id namespace change still requires re-entering the App Secret once.
