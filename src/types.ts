import type { ActorLike } from 'nanosaas/common'
import type { AgentIdentity, AgentLoop, AgentOptions, McpRunOptions, UsageLimit } from 'openloops/core'
import type { Guard } from 'openloops/guardrails'
import type { Tool } from 'openloops/tools'

/** A model for one specialist, the same shape as `fallbackModel` of the `Agent`. */
export interface SubagentModel {
    provider: string
    model: string
}

/** Extra options of the run of a specialist, decided for each delegation. */
export interface SubagentRunExtras extends McpRunOptions {
    usageLimit?: UsageLimit
}

/**
 * A specialist agent that another agent can hand a task to.
 * It is a plain description: a new `Agent` is created for every delegation, because an
 * `Agent` keeps the state of the run it executes.
 */
export interface SubagentDefinition {
    /** Lowercase letters, numbers, `_` and `-`, up to 40 characters. The parent model writes it to choose the specialist. */
    name: string
    /** What the specialist is good at. Written for the parent model, which reads it to decide when to delegate. */
    description: string
    /** Standing instructions, sent before every task. The specialist never sees the conversation of the parent. */
    instructions?: string
    /** Tools of the specialist. Only these: it does not inherit the tools of the parent. */
    tools?: Tool[]
    /** Input guards of the specialist. They check the task written by the parent model. */
    guards?: Guard[]
    /** Model of the specialist. Without it, the default model of the user or of the deployment is used. */
    model?: SubagentModel
    /** Name and role the specialist presents itself with. */
    identity?: AgentIdentity
    /** Iterations of the loop before the specialist gives up. Defaults to the `Agent` default. */
    maxIterations?: number
    /** Milliseconds before the specialist is interrupted. Defaults to the option of the delegate tool. */
    timeoutMs?: number
    /** Loop of the specialist. Defaults to `new AgiLoop()`, the only loop that supports autonomous runs. */
    createLoop?: () => AgentLoop
    /** Any other option of the `Agent` (memory, compaction, fallbackModel...). */
    agentOptions?: Omit<AgentOptions, 'loop' | 'tools' | 'guards' | 'identity' | 'maxIterations'>
    /** Options of each run, for example `organizationId`, `trustedMcps` or a `usageLimit`. */
    runExtras?: SubagentRunExtras | ((context: DelegationContext) => SubagentRunExtras | Promise<SubagentRunExtras>)
}

/** Where a delegation comes from. */
export interface DelegationContext {
    actor: ActorLike
    /** Chat of the agent that delegates, when it runs inside a chat. */
    parentChatId?: string
    /** Answer of the parent chat that the delegation belongs to. */
    parentAnswerId?: string
    /** 1 for a task handed by the top agent, 2 for a task handed by a specialist, and so on. */
    depth: number
    /** Names of the specialists in the chain, from the top. */
    path: string[]
}

/**
 * How a delegation ended.
 * - `completed`: the specialist answered.
 * - `needs_user`: it paused for a confirmation, an approval or a question that only the user can answer.
 * - `timed_out`: it did not finish in time and was interrupted.
 * - `stopped`: the user stopped the parent chat, so the specialist was stopped too.
 */
export type DelegationStatus = 'completed' | 'needs_user' | 'timed_out' | 'stopped'

export interface DelegationResult {
    agent: string
    status: DelegationStatus
    /** Chat of the specialist. The user can open it to read the work or to answer a question. */
    chatId: string
    /** The final answer, or the question when the status is `needs_user`. */
    answer?: string
    durationMs: number
}

export interface DelegationStartEvent extends DelegationContext {
    agent: string
    task: string
    chatId: string
}

export interface DelegationEndEvent extends DelegationStartEvent {
    status: DelegationStatus | 'failed'
    answer?: string
    error?: string
    durationMs: number
}

export interface DelegationHooks {
    /** Called once the chat of the specialist exists, before it runs. */
    onStart?: (event: DelegationStartEvent) => void | Promise<void>
    /** Called when the delegation ends, also when it fails. Use it to link chats, notify or measure. */
    onEnd?: (event: DelegationEndEvent) => void | Promise<void>
}
