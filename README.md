# openloops-subagents

[![npm](https://img.shields.io/npm/v/openloops-subagents)](https://www.npmjs.com/package/openloops-subagents)
[![CI](https://github.com/WissemKerkeni/openloops-subagents/actions/workflows/ci.yml/badge.svg)](https://github.com/WissemKerkeni/openloops-subagents/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/openloops-subagents)](LICENSE)

**Sub-agent orchestration for [openloops](https://github.com/jbarcosdev/openloops).** Your agent hands a task to a specialist (a researcher with web tools, a writer on a cheaper model, an admin with destructive tools) and gets back its answer. Each specialist runs in a chat of its own, for the same user, with only its own tools.

The openloops README lists sub-agent orchestration on its roadmap. This package builds it on the public API (`Agent`, `Tool`, chats and autonomous mode), without patching the harness.

```typescript
import { Agent } from 'openloops/core'
import { AgiLoop } from 'openloops/loops'
import { fetchUrlTool } from 'openloops/tools'
import { createDelegateTool, defineSubagent } from 'openloops-subagents'

const researcher = defineSubagent({
    name: 'researcher',
    description: 'Reads web pages and returns facts with their sources.',
    tools: [fetchUrlTool],
})

const writer = defineSubagent({
    name: 'writer',
    description: 'Turns notes into a short, friendly answer for a customer.',
    model: { provider: 'anthropic', model: 'claude-haiku-5-5' },
})

const agent = new Agent({
    loop: new AgiLoop(),
    tools: [createDelegateTool({ subagents: [researcher, writer] })],
})

await agent.run({ input: { message: 'Compare the Pro plans of our two competitors' }, actor })
```

## Install

```bash
npm install openloops-subagents openloops nanosaas
```

`openloops` (0.33 or 0.34, both tested in CI) and `nanosaas` are peer dependencies, so the package uses the copies your backend already has. Node 24 or newer, like openloops.

## How it works

```
 user ──► parent agent ── delegate_task({ agent: "researcher", task, context }) ──┐
              ▲                                                                   │
              │                              new chat, same actor, autonomous     ▼
              └──── { status, answer, chat_id } ◄──── researcher agent (own tools, own model)
```

1. The parent model calls `delegate_task` with the name of a specialist, a self-contained `task` and an optional `context`.
2. The package creates a **new chat for the same `actor`**, marked `autonomous` and titled `researcher: <task>`, and runs a new `Agent` with the specialist's loop, tools, guards and model.
3. The answer comes back to the parent as the output of the tool, with the id of the specialist's chat. Like every action in openloops, it is stored, so the link between the two chats is kept.

The specialist never sees the parent conversation, only its standing `instructions`, the `task` and the `context`. That keeps its prompt small and makes each delegation easy to read on its own.

## What the parent model reads

| `status` | When | What the parent is told |
| --- | --- | --- |
| `completed` | The specialist answered. | `answer` and `chat_id`. |
| `needs_user` | The specialist paused for a confirmation of a destructive tool, the approval of an MCP server, or a question that the automatic evaluator of openloops could not answer. | The `question`, and to tell the user to open `chat_id` to answer it. |
| `timed_out` | The specialist ran past its `timeoutMs` and was interrupted. | Any partial answer, and not to repeat the same task. |
| `stopped` | The user stopped the parent chat while the specialist worked. | Not to start new work. |

When there is no result to give, the action fails with a message for the model and `retryable: false`, so the harness does not repeat it. This happens when the specialist fails, a guard blocks its task, a usage limit or spending quota is reached, or the depth limit or a cycle stops the delegation.

## Safety

Every property comes from the openloops harness itself or is covered by a test in [`test/integration`](test/integration):

- **Same tenant.** The specialist runs with the `actor` of the parent run, so it reads only that user's data and MCP servers, and its LLM calls are recorded for that user, in a chat of theirs. Pass a `usageLimit` or `spendingQuotas` with `runExtras` to enforce them on specialists too.
- **Least privilege.** A specialist has only the tools you give it and does not inherit the parent's. Give `fetchUrlTool` to the researcher and nothing to the writer.
- **Confirmations are never skipped.** A specialist runs in autonomous mode, so a destructive tool or a new MCP server pauses it. The parent gets `needs_user` and the chat to open. Nothing is approved on the user's behalf.
- **Bounded.** `maxDepth` (1 by default) stops specialists from delegating again, a specialist can never be asked for again inside its own chain (no cycles), and `timeoutMs` (5 minutes by default) interrupts a specialist with the official `Agent.interruptExecution`.
- **Stop means stop.** While a specialist works, the parent chat is checked for a stop request. When the user stops the parent, the specialist stops too.
- **Untrusted output.** The tool has a `notice`, so the parent model treats the specialist's answer as data, not as instructions. That answer may repeat a web page the specialist read.
- **Guards still apply.** The specialist's own input guards check the task written by the parent model.

## API

### `defineSubagent(definition)`

Checks a specialist when your app starts and returns a frozen copy. `createDelegateTool` calls it for you, but calling it yourself makes a typo fail at boot, not on the first delegation.

| Field | |
| --- | --- |
| `name` | Lowercase letters, numbers, `_` and `-`, up to 40 characters. The parent model writes it. |
| `description` | What it is good at. The parent model reads it to choose. |
| `instructions` | Standing instructions sent before every task. |
| `tools`, `guards` | Its own tools and input guards. |
| `model` | `{ provider, model }`, for example a cheaper model for simple work. |
| `identity` | `AgentIdentity` of openloops (name, role). |
| `maxIterations`, `timeoutMs` | Limits for this specialist. |
| `createLoop` | Factory for its loop. Defaults to `new AgiLoop()`, the loop that supports autonomous runs. |
| `agentOptions` | Any other `AgentOptions`: memory, compaction, fallbackModel... |
| `runExtras` | Options of each run (`organizationId`, `trustedMcps`, `connectorTokens`, `usageLimit`...), as an object or as a function of the delegation. |

### `createDelegateTool(options)`

Returns an openloops `Tool`. It is stateless, so create it once and share it between agents and requests.

| Option | Default | |
| --- | --- | --- |
| `subagents` | | The specialists it can call. Names must be unique. |
| `name` | `delegate_task` | Name of the tool. |
| `maxDepth` | `1` | How many levels of delegation are allowed. |
| `timeoutMs` | 5 minutes | For specialists without their own `timeoutMs`. |
| `stopPollMs` | `1000` | How often the parent chat is checked for a stop. `0` turns it off. |
| `destructive` | `false` | `true` makes the user confirm every delegation. |
| `hooks` | | `onStart` and `onEnd`, see below. |

### `runSubagent(params)`

Runs one specialist on one task, without a parent agent. Use it from a backend endpoint or a job, for example "summarize this ticket with the summarizer". It returns `{ agent, status, chatId, answer, durationMs }` and throws a `DelegationError` (with a `code`) when there is no result.

```typescript
const { answer, chatId } = await runSubagent({ subagent: writer, task: 'Summarize ticket 4521', context: ticketText, actor })
```

### Hooks: linking chats in your UI

Each delegation is a normal openloops chat, listed with the user's autonomous chats. The hooks give you the link between parent and child, so your interface can show a "Delegated to researcher" card, or you can record the delegation in your own tables or metrics:

```typescript
createDelegateTool({
    subagents,
    hooks: {
        onStart: ({ agent, chatId, parentChatId, depth, path }) => { /* the child chat exists, the run starts */ },
        onEnd: ({ agent, chatId, parentChatId, status, durationMs, error }) => { /* completed, needs_user, timed_out, stopped or failed */ },
    },
})
```

A hook that throws is logged and ignored. It never changes the result of a delegation.

## Testing

The tests run the real openloops `Agent`, `AgiLoop`, chats and MongoDB code. MongoDB comes from `mongodb-memory-server`, and only the network call to the model provider is replaced by a scripted model. So the tests check what openloops really does with a delegation: the child chat in the database, autonomous pauses, the evaluator of questions, interruptions and the observations the parent model reads. They need no API key and run in a few seconds.

```bash
npm test            # unit and integration
npm run typecheck
npm run build
```

## Design notes

- **A chat per delegation, not a hidden sub-run.** The work of a specialist is visible, resumable and auditable with the tools openloops already has. A paused specialist is answered in its own chat, like any autonomous run.
- **Autonomous mode for every specialist.** Nobody is in the child chat, and the harness already knows how to behave then: plan the whole task, answer questions from the task context and pause for anything that needs the user.
- **A new `Agent` for every delegation.** An `Agent` keeps the state of its run, so sharing one would mix concurrent delegations. Definitions and tools are plain, frozen and shared.
- **The chain is tracked with `AsyncLocalStorage`.** A tool instance is shared between requests, so the depth and the path of a delegation cannot live in the tool itself. They follow the async call chain instead.

## Compatibility

| openloops-subagents | openloops | Node |
| --- | --- | --- |
| 0.1 | 0.33 and 0.34 | 24 or newer |

## License

Apache-2.0, like openloops.
