# Agent Integration Architecture (`docs/AGENT_INTEGRATION.md`)

> Updated: 2026-12-02
> Verified against: Orca `1.4.284`, Orca Plugin Host API `1.10`, Orca Runtime CLI.

## 1. Core Principle: 100% Orca Runtime Driven (No Direct Raw CLI Spawning)

Feishu Agent Bridge delegates **all** agent discovery, session creation, multi-turn messaging, and transcript reading exclusively through **Orca's own runtime** (`orca` CLI local IPC + `orca.host.call`), with **zero fallback to standalone raw agent CLIs**.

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
| Continue a chat | `orca agent send` → `orca agent wait` | Each turn appears as a regular user message with its own history and quote. The bridge matches the receipt to the bound session and reads the reply for that turn. |
| Continue a terminal session | `orca terminal create` → `orca orchestration send` | The bridge sends mail through a temporary relay terminal in the same workspace and closes the relay after delivery. |
| Stream & read assistant replies | `orca agent show` + `orca agent read orca_session_id:<id> --environment local --json` | Polls structured conversation entries (`user` / `assistant` / `error`) and streams updates back to Feishu cards. |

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

Agent inheritance: an empty `BotConfig.agentId` means “use the bound workspace's creation-time agent” (`createdWithAgent` from `orca worktree list`, falling back to the first open agent in `worktree ps`). An empty `BotConfig.model` means “do not pass `--model`”, so the agent's own configured default model applies. Orca does not record a creation-time model separately, so this is the only faithful inheritance path. An explicit agent/model in the panel overrides the workspace default.

---

## 5. Reply Formats & AI Quick Replies

| Format | Feishu transport | Notes |
|---|---|---|
| `card` | `msg_type: interactive` (Card JSON 2.0, optional CardKit 2.0) | Only format that supports live streaming and group quick-reply buttons. |
| `markdown` | `msg_type: post` with a single `tag: 'md'` element | Native Markdown rendering, no card frame. Sent once at completion. |
| `text` | `msg_type: text` | Markdown is flattened to plain text. Sent once at completion. |

A turn can contain several assistant messages (tool/image progress plus the final answer). The bridge uses **message order**, not text matching: only the turn's last assistant message becomes the card body; earlier assistant messages are passed as `processNotes` and rendered inside the existing collapsible `collapsible_panel`. No substring filtering or content-based truncation is used.

The execution-confirmation card shows the task preview with `确认执行` and `取消` buttons. When workspace details are enabled, the working directory and any configured model appear above the task. Resolved cards replace the buttons with a status note.

Quick replies are entirely model-generated: the prompt asks for one final `<followups>a | b | c</followups>` line only when a natural next step exists. `extractAiFollowUps()` strips the tag, drops generic/over-long items, and keeps at most three; P2P uses Feishu `pushFollowUp` bubbles, group/topic cards use callback buttons. There is no static fallback set, so a reply without a tag shows no quick entries.

The rule block is deliberately one compact, bracket-delimited line because it is re-injected on every relayed turn:

```text
[FEISHU_BRIDGE] Answer here; no orchestration reply. Image: `![alt](/abs/path)`. Quick replies: only when 2–3 topic-specific next steps fit, end with `<followups>a|b|c</followups>` (≤12 chars each); else omit. [/FEISHU_BRIDGE]
```

All bridge-injected content is wrapped this way (`BOT_ROLE_AND_RULES`, `BUSINESS_CONTEXT`, `STRICT_READ_ONLY_MODE`) so it is easy to distinguish from the user's own message. The image and quick-reply syntax use backticks so a chat client does not render them as an image or HTML tag.

Context is layered instead of repeated:

1. The bridge sends the bot's `systemPrompt` and optional `contextDir` pointer **once per Orca binding**. A new binding or changed settings reset `SessionRecord.contextSynced`. When recent context is enabled, each group or topic turn, including a card follow-up, fetches fresh history independently of this flag. The prompt places that history and any direct quote before the user's question.
2. **Large business context**: set `contextDir`. The injected block is only a pointer: read `AGENTS.md` / `CLAUDE.md` / `.feishu-rules.md` in that directory and follow it, reading only what the task needs. The bridge never pastes the directory contents.
3. **Workspace conventions**: the Orca agent already reads the workspace's own `AGENTS.md`/`CLAUDE.md`; `contextDir` is for context that lives outside the workspace or is shared by several workspaces.

Working reactions use `im.v1.messageReaction.create` / `.delete` (`im:message` already covers both). The default `OnIt` falls back to `EYES` / `THUMBSUP` when a tenant rejects an emoji type; failures never block the task.

Bot configs are written both to Orca plugin storage (`fab:bots:v1` + `fab:bots:meta:v1`) and to `~/.feishu-agent-bridge/bots.json` (mode 0600). On load the newer snapshot wins; an empty host store is restored from the mirror and re-synced. The mirror contains only non-secret config; `App Secret` / tokens remain exclusively in Orca's encrypted `secrets:own` store, so a plugin-id namespace change still requires re-entering the App Secret once.
