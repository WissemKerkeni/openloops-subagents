import { Logger } from 'nanosaas/common'
import type { ActorLike } from 'nanosaas/common'
import { Agent, AgentStatus, USAGE_LIMIT_REACHED, AGENT_ERROR_CODES } from 'openloops/core'
import type { AgentRunResult } from 'openloops/core'
import { AgiLoop } from 'openloops/loops'
import { Chat, createChat, getChatById } from 'openloops/chats'
import { currentPath, withinDelegation } from './delegation-chain'
import { DelegationError } from './errors'
import type {
    DelegationContext,
    DelegationEndEvent,
    DelegationHooks,
    DelegationResult,
    DelegationStatus,
    SubagentDefinition,
    SubagentRunExtras,
} from './types'

export interface RunSubagentParams {
    subagent: SubagentDefinition
    /** What the specialist has to do. It does not see any other conversation, so this must be self-contained. */
    task: string
    /** Facts, data or constraints the specialist needs, kept apart from the task. */
    context?: string
    actor: ActorLike
    /** Chat that delegates. When given, a stop requested in it also stops the specialist. */
    parentChatId?: string
    parentAnswerId?: string
    /** Used when the specialist has no `timeoutMs` of its own. No timeout when neither is set. */
    timeoutMs?: number
    /** How often the parent chat is checked for a stop, in milliseconds. `0` turns it off. Defaults to 1000. */
    stopPollMs?: number
    hooks?: DelegationHooks
}

const DEFAULT_STOP_POLL_MS = 1000
const TITLE_LENGTH = 80

/**
 * Runs one specialist on one task, in a chat of its own, and waits for its result.
 *
 * The specialist runs as the same user (`actor`), so it sees only that user's data and MCP
 * servers, and its LLM calls count for that user's usage and quotas. It runs in autonomous
 * mode: whatever needs the user pauses it, and the result says so with `needs_user`.
 *
 * It throws a `DelegationError` when there is no result to give: the specialist failed, a guard
 * blocked the task, or a usage limit or spending quota was reached.
 */
export async function runSubagent (params: RunSubagentParams): Promise<DelegationResult> {
    const { subagent, actor, hooks } = params
    const task = params.task?.trim()
    if (!task) throw new DelegationError('INVALID_TASK', `The task for "${subagent.name}" is empty. Describe what it has to do.`)

    const path = [...currentPath(), subagent.name]
    const context: DelegationContext = {
        actor,
        parentChatId: params.parentChatId || undefined,
        parentAnswerId: params.parentAnswerId || undefined,
        depth: path.length,
        path,
    }

    const extras: SubagentRunExtras = typeof subagent.runExtras === 'function'
        ? await subagent.runExtras(context)
        : subagent.runExtras ?? {}

    const loop = subagent.createLoop?.() ?? new AgiLoop()
    const chatId = await createSubagentChat({ subagent, task, actor, loopName: loop.name, organizationId: extras.organizationId })
    const startedAt = Date.now()
    const start = { ...context, agent: subagent.name, task, chatId }

    await safely(() => hooks?.onStart?.(start))

    const end = (event: Omit<DelegationEndEvent, keyof typeof start | 'durationMs'>) =>
        safely(() => hooks?.onEnd?.({ ...start, ...event, durationMs: Date.now() - startedAt }))

    const agent = new Agent({
        ...subagent.agentOptions,
        loop,
        tools: subagent.tools ? [...subagent.tools] : [],
        guards: subagent.guards ? [...subagent.guards] : [],
        ...(subagent.identity ? { identity: subagent.identity } : {}),
        ...(subagent.maxIterations ? { maxIterations: subagent.maxIterations } : {}),
    })

    const watch = new Watch({
        chatId,
        actor,
        agent,
        parentChatId: context.parentChatId,
        timeoutMs: subagent.timeoutMs ?? params.timeoutMs,
        stopPollMs: params.stopPollMs ?? DEFAULT_STOP_POLL_MS,
    })

    let result: AgentRunResult
    try {
        result = await withinDelegation(subagent.name, () => agent.run({
            input: { message: composeMessage(subagent, task, params.context), chatId },
            options: {
                executionMode: 'autonomous',
                ...(subagent.model ? { modelProvider: subagent.model.provider, modelName: subagent.model.model } : {}),
            },
            actor,
            ...extras,
        }))
    } catch (error: any) {
        await end({ status: 'failed', error: error?.message ?? String(error) })
        throw new DelegationError('SUBAGENT_FAILED', `The specialist "${subagent.name}" failed: ${error?.message ?? error}`, chatId)
    } finally {
        watch.dispose()
    }

    try {
        const outcome = interpret(subagent.name, chatId, result, watch.reason)
        await end({ status: outcome.status, answer: outcome.answer })
        return { ...outcome, durationMs: Date.now() - startedAt }
    } catch (error: any) {
        await end({ status: 'failed', error: error?.message ?? String(error) })
        throw error
    }
}

function interpret (agent: string, chatId: string, result: AgentRunResult, interruption?: 'timed_out' | 'stopped'): Omit<DelegationResult, 'durationMs'> {
    if (result.errorCode === USAGE_LIMIT_REACHED || result.errorCode === AGENT_ERROR_CODES.SPENDING_QUOTA_REACHED) {
        throw new DelegationError('LIMIT_REACHED', `The specialist "${agent}" could not run: ${result.error ?? 'a usage limit was reached'}. Do not delegate again in this turn.`, chatId)
    }

    const chat = result.data
    const status = chat?.state?.status
    const answer = chat?.lastAnswer

    if (interruption && status !== AgentStatus.FAILED) {
        return { agent, status: interruption, chatId, ...(answer ? { answer } : {}) }
    }

    if (!chat || status === AgentStatus.FAILED || (result.error && status !== AgentStatus.IDLE)) {
        const reason = chat?.state?.lastError?.message ?? result.error ?? 'unknown error'
        throw new DelegationError('SUBAGENT_FAILED', `The specialist "${agent}" failed: ${reason}`, chatId)
    }

    if (status === AgentStatus.AWAITING_USER_INPUT || status === AgentStatus.AWAITING_USER_CONFIRMATION) {
        return { agent, status: 'needs_user', chatId, ...(answer ? { answer } : {}) }
    }

    if (status === AgentStatus.IDLE && wasBlocked(chat)) {
        throw new DelegationError('SUBAGENT_FAILED', `A guard of the specialist "${agent}" blocked the task, so it did not run. Rewrite the task without the blocked content, or do it another way.`, chatId)
    }

    if (status !== AgentStatus.IDLE) {
        throw new DelegationError('SUBAGENT_FAILED', `The specialist "${agent}" ended in an unexpected state: ${status}`, chatId)
    }

    return { agent, status: 'completed', chatId, ...(answer ? { answer } : {}) }
}

/** A guard reply is the last message, written by the harness, right after a user message that is left out of the context. */
function wasBlocked (chat: Chat): boolean {
    const messages: any[] = (chat as any).messages ?? []
    const last = messages.at(-1)
    const before = messages.at(-2)
    return last?.role === 'assistant' && last?.source === 'harness' && before?.role === 'user' && before?.excludeFromContext === true
}

function composeMessage (subagent: SubagentDefinition, task: string, context?: string): string {
    const parts = [
        `You are "${subagent.name}", a specialist working for another agent on behalf of the same user. Your final answer is returned to that agent, so make it complete and self-contained.`,
        subagent.instructions?.trim(),
        `TASK:\n${task}`,
        context?.trim() ? `CONTEXT:\n${context.trim()}` : undefined,
    ]
    return parts.filter(Boolean).join('\n\n')
}

async function createSubagentChat (props: { subagent: SubagentDefinition; task: string; actor: ActorLike; loopName: string; organizationId?: string }): Promise<string> {
    const { subagent, task, actor, loopName, organizationId } = props
    const json = Chat.withDefaults(loopName, organizationId).toJSON() as Record<string, any>
    const title = `${subagent.name}: ${task.length > TITLE_LENGTH ? `${task.slice(0, TITLE_LENGTH - 1)}…` : task}`

    const created = await createChat({
        payload: {
            ...json,
            title,
            settings: {
                ...json.settings,
                executionMode: 'autonomous',
                ...(subagent.model ? { modelProvider: subagent.model.provider, modelName: subagent.model.model } : {}),
            },
        },
        ...(organizationId ? { organizationId } : {}),
        actor,
    } as any)

    const id = (created as any)?._id
    if (!id) throw new DelegationError('SUBAGENT_FAILED', `The chat of the specialist "${subagent.name}" could not be created`)
    return String(id)
}

/** Interrupts the specialist when its time is up or when the user stops the parent chat. */
class Watch {
    reason?: 'timed_out' | 'stopped'
    private timer?: NodeJS.Timeout
    private poller?: NodeJS.Timeout
    private polling = false

    constructor (private readonly props: { chatId: string; actor: ActorLike; agent: Agent; parentChatId?: string; timeoutMs?: number; stopPollMs: number }) {
        if (props.timeoutMs) {
            this.timer = setTimeout(() => void this.interrupt('timed_out'), props.timeoutMs)
            this.timer.unref?.()
        }
        if (props.parentChatId && props.stopPollMs > 0) {
            this.poller = setInterval(() => void this.checkParent(), props.stopPollMs)
            this.poller.unref?.()
        }
    }

    private async checkParent (): Promise<void> {
        if (this.polling || this.reason) return
        this.polling = true
        try {
            const parent = await getChatById({ id: this.props.parentChatId!, select: { state: 1 }, actor: this.props.actor } as any)
            if ((parent as any)?.state?.stopRequested) await this.interrupt('stopped')
        } catch {
            // A failed check is tried again on the next tick: it must never break the run.
        } finally {
            this.polling = false
        }
    }

    private async interrupt (reason: 'timed_out' | 'stopped'): Promise<void> {
        if (this.reason) return
        this.reason = reason
        this.dispose()
        // The flag in the database is what the loop checks between iterations, and it leaves the chat idle.
        // stopAgent() also ends the loop in this process, in case the flag is written over by a save of the run.
        await safely(() => Agent.interruptExecution(this.props.chatId, this.props.actor), 'Interrupting the specialist')
        this.props.agent.stopAgent()
    }

    dispose (): void {
        if (this.timer) clearTimeout(this.timer)
        if (this.poller) clearInterval(this.poller)
        this.timer = undefined
        this.poller = undefined
    }
}

const logger = new Logger()

/** Hooks and interruptions are best effort: their failure is logged and never changes the result of the delegation. */
async function safely (fn: () => unknown, what = 'A delegation hook'): Promise<void> {
    try {
        await fn()
    } catch (error: any) {
        logger.warn({ error: error?.message ?? String(error) }, `[openloops-subagents] ${what} failed`)
    }
}

export type { DelegationStatus }
