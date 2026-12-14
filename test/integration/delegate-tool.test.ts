import { describe, expect, it } from 'vitest'
import { Agent, AgentStatus } from 'openloops/core'
import { AgiLoop } from 'openloops/loops'
import { Tool } from 'openloops/tools'
import { Guard } from 'openloops/guardrails'
import { getChatById, listChatsByUser } from 'openloops/chats'
import { createDelegateTool, defineSubagent, runSubagent, DelegationError } from '../../src'
import type { DelegationEndEvent, DelegationStartEvent } from '../../src'
import { act, ask, reply, say, slow, useOpenloops } from '../support/harness'

const env = useOpenloops()

const researcher = defineSubagent({
    name: 'researcher',
    description: 'Finds facts and figures and cites where they come from.',
    instructions: 'Answer with facts only.',
})

const writer = defineSubagent({
    name: 'writer',
    description: 'Turns notes into a short, friendly paragraph.',
})

async function runParent (tools: Tool[], message = 'Write me a note about the price of the Pro plan') {
    const agent = new Agent({ loop: new AgiLoop(), tools })
    return agent.run({ input: { message }, actor: env.actor(), options: { executionMode: 'autonomous' } })
}

/** The observation of the delegate action, as the parent model read it on its next call. */
function delegationSeenByParent (index = 1): Record<string, any> {
    const call = env.model.callsOf('parent')[index]
    const observations: any[] = call?.lastMessage?.OBSERVATIONS ?? []
    const observation = observations.find(item => item.tool === 'delegate_task' || item.name === 'delegate_task') ?? observations[0]
    return observation ?? {}
}

describe('delegating a task', () => {
    it('runs the specialist in a chat of its own and gives its answer to the parent', async () => {
        env.model
            .script('parent', act('delegate_task', { agent: 'researcher', task: 'Find the price of the Pro plan', context: 'Plans page: example.com/pricing' }), say('The Pro plan costs 20 EUR.'))
            .script('researcher', say('The Pro plan costs 20 EUR per month (example.com/pricing).'))

        const { data, error } = await runParent([createDelegateTool({ subagents: [researcher, writer] })])

        expect(error).toBeUndefined()
        expect(data?.lastAnswer).toBe('The Pro plan costs 20 EUR.')

        const observation = delegationSeenByParent()
        expect(JSON.stringify(observation)).toContain('The Pro plan costs 20 EUR per month')
        expect(JSON.stringify(observation)).toContain('"status":"completed"')

        const childId = env.model.callsOf('researcher')[0]!.sessionId
        expect(childId).not.toBe(data?._id?.toString())
        expect(JSON.stringify(observation)).toContain(childId)

        const child: any = await getChatById({ id: childId, actor: env.actor() } as any)
        expect(child?.title).toBe('researcher: Find the price of the Pro plan')
        expect(child?.settings?.executionMode).toBe('autonomous')
        expect(child?.state?.status).toBe(AgentStatus.IDLE)

        const autonomous = await listChatsByUser({ actor: env.actor(), executionMode: 'autonomous' } as any)
        expect(autonomous.items.map(chat => String(chat._id))).toContain(childId)
    })

    it('sends the instructions, the task and the context, and nothing of the parent conversation', async () => {
        env.model
            .script('parent', act('delegate_task', { agent: 'researcher', task: 'Find the price', context: 'Plan: Pro' }), say('ok'))
            .script('researcher', say('20 EUR'))

        await runParent([createDelegateTool({ subagents: [researcher] })], 'secret parent message')

        const sent = JSON.stringify(env.model.callsOf('researcher')[0]!.lastMessage)
        expect(sent).toContain('Answer with facts only.')
        expect(sent).toContain('TASK:\\nFind the price')
        expect(sent).toContain('CONTEXT:\\nPlan: Pro')
        expect(sent).not.toContain('secret parent message')
    })

    it('gives the specialist only its own tools, and runs them as the same user', async () => {
        const seen: string[] = []
        const lookup = new Tool({
            name: 'lookup_price',
            description: 'Price of a plan',
            parameters: { type: 'object', properties: { plan: { type: 'string', description: 'Plan' } }, required: ['plan'] },
            handler: async (params: any) => {
                seen.push(params.actor.userId)
                return { data: { plan: params.plan, price: '20 EUR' } }
            },
        })
        const analyst = defineSubagent({ name: 'analyst', description: 'Reads prices', tools: [lookup] })

        env.model
            .script('parent', act('delegate_task', { agent: 'analyst', task: 'Price of Pro' }), say('done'))
            .script('analyst', act('lookup_price', { plan: 'Pro' }), say('Pro costs 20 EUR'))

        await runParent([createDelegateTool({ subagents: [analyst] })])

        expect(seen).toEqual([env.actor().userId])
        expect(JSON.stringify(delegationSeenByParent())).toContain('Pro costs 20 EUR')
    })

    it('uses the model chosen for the specialist', async () => {
        const cheap = defineSubagent({ name: 'cheap', description: 'Small tasks', model: { provider: 'openai', model: 'gpt-5-nano' } })
        env.model
            .script('parent', act('delegate_task', { agent: 'cheap', task: 'Say hi' }), say('done'))
            .script('cheap', say('hi'))

        await runParent([createDelegateTool({ subagents: [cheap] })])

        const call = env.model.callsOf('cheap')[0]!
        expect([call.provider, call.modelName]).toEqual(['openai', 'gpt-5-nano'])
    })
})

describe('when the specialist cannot finish', () => {
    it('reports needs_user with the chat to open when the specialist waits for a confirmation', async () => {
        const remove = new Tool({
            name: 'delete_plan',
            description: 'Deletes a plan',
            destructive: true,
            parameters: { type: 'object', properties: { plan: { type: 'string', description: 'Plan' } }, required: ['plan'] },
            handler: async () => ({ data: { deleted: true } }),
        })
        const admin = defineSubagent({ name: 'admin', description: 'Manages plans', tools: [remove] })

        env.model
            .script('parent', act('delegate_task', { agent: 'admin', task: 'Delete the plan Pro' }), say('waiting for you'))
            .script('admin', act('delete_plan', { plan: 'Pro' }), say('Do you confirm?'), say('Do you confirm?'))

        const { data } = await runParent([createDelegateTool({ subagents: [admin] })])

        const observation = JSON.stringify(delegationSeenByParent())
        const childId = env.model.callsOf('admin')[0]!.sessionId
        expect(observation).toContain('"status":"needs_user"')
        expect(observation).toContain(`open the chat ${childId}`)
        expect(data?.state?.status).toBe(AgentStatus.IDLE)

        const child: any = await getChatById({ id: childId, actor: env.actor() } as any)
        expect(child?.state?.status).toBe(AgentStatus.AWAITING_USER_CONFIRMATION)
    })

    it('turns a failure of the specialist into a failed action that the parent can read', async () => {
        env.model
            .script('parent', act('delegate_task', { agent: 'researcher', task: 'Find it' }), say('The researcher failed, sorry.'))
            .script('researcher')

        const { data } = await runParent([createDelegateTool({ subagents: [researcher] })])

        expect(data?.lastAnswer).toBe('The researcher failed, sorry.')
        expect(JSON.stringify(delegationSeenByParent())).toMatch(/The specialist \\"researcher\\" failed/)
    })

    it('interrupts a specialist that runs out of time', async () => {
        const hasty = defineSubagent({ name: 'hasty', description: 'Slow work', timeoutMs: 200 })
        env.model
            .script('parent', act('delegate_task', { agent: 'hasty', task: 'Think long' }), say('It took too long.'))
            .script('hasty', slow(act('think'), 600), say('never'))

        const { data } = await runParent([createDelegateTool({ subagents: [hasty] })])

        expect(JSON.stringify(delegationSeenByParent())).toContain('"status":"timed_out"')
        expect(data?.lastAnswer).toBe('It took too long.')

        const childId = env.model.callsOf('hasty')[0]!.sessionId
        const child: any = await getChatById({ id: childId, actor: env.actor() } as any)
        expect(child?.state?.status).not.toBe(AgentStatus.PROCESSING)
    })

    it('stops the specialist when the user stops the parent chat', async () => {
        const ends: DelegationEndEvent[] = []
        const tool = createDelegateTool({
            subagents: [defineSubagent({ name: 'worker', description: 'Long work' })],
            stopPollMs: 25,
            hooks: {
                onStart: async event => { await Agent.interruptExecution(event.parentChatId!, event.actor) },
                onEnd: event => { ends.push(event) },
            },
        })
        env.model
            .script('parent', act('delegate_task', { agent: 'worker', task: 'Work for a while' }))
            .script('worker', slow(act('think'), 400), say('never'))

        const { data } = await runParent([tool])

        expect(ends[0]?.status).toBe('stopped')
        expect(data?.state?.status).toBe(AgentStatus.IDLE)
        expect(env.model.callsOf('parent')).toHaveLength(1)
    })

    it('reports a task that a guard of the specialist blocks', async () => {
        const noUrls = new Guard({
            name: 'no_urls',
            type: 'input',
            reply: 'No links here.',
            handler: ({ message }) => (/https?:\/\//.test(message) ? { passed: false, reason: 'URL' } : { passed: true }),
        })
        const strict = defineSubagent({ name: 'strict', description: 'No links', guards: [noUrls] })

        await expect(runSubagent({ subagent: strict, task: 'Read https://example.com', actor: env.actor() }))
            .rejects.toThrow(/guard of the specialist "strict" blocked the task/)
    })
})

describe('limits of delegation', () => {
    const nested = (maxDepth: number) => {
        const inner = defineSubagent({ name: 'inner', description: 'Inner work' })
        const middle = defineSubagent({ name: 'middle', description: 'Delegates again', tools: [createDelegateTool({ subagents: [inner], maxDepth })] })
        return createDelegateTool({ subagents: [middle], maxDepth })
    }

    it('does not let a specialist delegate by default', async () => {
        env.model
            .script('parent', act('delegate_task', { agent: 'middle', task: 'Do it' }), say('done'))
            .script('middle', act('delegate_task', { agent: 'inner', task: 'Do the inner part' }), say('I did it myself'))

        await runParent([nested(1)])

        const seenByMiddle = JSON.stringify(env.model.callsOf('middle')[1]!.lastMessage)
        expect(seenByMiddle).toContain('Delegation is limited to 1 level')
        expect(env.model.callsOf('inner')).toHaveLength(0)
    })

    it('lets a specialist delegate when maxDepth allows it', async () => {
        env.model
            .script('parent', act('delegate_task', { agent: 'middle', task: 'Do it' }), say('done'))
            .script('middle', act('delegate_task', { agent: 'inner', task: 'Do the inner part' }), say('inner said ok'))
            .script('inner', say('ok'))

        const starts: DelegationStartEvent[] = []
        const inner = defineSubagent({ name: 'inner', description: 'Inner work' })
        const middle = defineSubagent({ name: 'middle', description: 'Delegates again', tools: [createDelegateTool({ subagents: [inner], maxDepth: 2, hooks: { onStart: e => { starts.push(e) } } })] })

        await runParent([createDelegateTool({ subagents: [middle], maxDepth: 2, hooks: { onStart: e => { starts.push(e) } } })])

        expect(starts.map(start => [start.agent, start.depth, start.path.join('>')])).toEqual([['middle', 1, 'middle'], ['inner', 2, 'middle>inner']])
        expect(starts[1]!.parentChatId).toBe(starts[0]!.chatId)
    })

    it('does not let a specialist hand a task back to itself', async () => {
        const again = createDelegateTool({ subagents: [{ name: 'loopy', description: 'Delegates to itself' }], maxDepth: 3 })
        const tool = createDelegateTool({ subagents: [{ name: 'loopy', description: 'Delegates to itself', tools: [again] }], maxDepth: 3 })

        env.model
            .script('parent', act('delegate_task', { agent: 'loopy', task: 'Go' }), say('done'))
            .script('loopy', act('delegate_task', { agent: 'loopy', task: 'Go again' }), say('stopped'))

        await runParent([tool])

        expect(JSON.stringify(env.model.callsOf('loopy')[1]!.lastMessage)).toContain('already working on this chain')
        expect(env.model.callsOf('loopy')).toHaveLength(2)
    })
})

describe('hooks and direct runs', () => {
    it('reports the start and the end of each delegation, and survives a hook that throws', async () => {
        const events: string[] = []
        const tool = createDelegateTool({
            subagents: [researcher],
            hooks: {
                onStart: event => { events.push(`start ${event.agent} ${event.depth}`); throw new Error('hook down') },
                onEnd: event => { events.push(`end ${event.agent} ${event.status} ${event.durationMs >= 0}`) },
            },
        })
        env.model
            .script('parent', act('delegate_task', { agent: 'researcher', task: 'Find it' }), say('done'))
            .script('researcher', say('found'))

        const { data } = await runParent([tool])

        expect(events).toEqual(['start researcher 1', 'end researcher completed true'])
        expect(data?.lastAnswer).toBe('done')
    })

    it('runs a specialist directly from a backend, without a parent agent', async () => {
        env.model.script('writer', say('A short, friendly paragraph.'))

        const result = await runSubagent({ subagent: writer, task: 'Write a paragraph about the Pro plan', actor: env.actor() })

        expect(result).toMatchObject({ agent: 'writer', status: 'completed', answer: 'A short, friendly paragraph.' })
        expect(result.chatId).toMatch(/^[a-f0-9]{24}$/)
    })

    it('lets openloops answer a question of the specialist when the task settles it', async () => {
        env.model.script('writer', ask('Which tone?'), reply({ decision: 'ANSWER', answer: 'Friendly, as the task says.' }), say('A friendly paragraph.'))

        const result = await runSubagent({ subagent: writer, task: 'Write in a friendly tone', actor: env.actor() })

        expect(result).toMatchObject({ status: 'completed', answer: 'A friendly paragraph.' })
    })

    it('reports needs_user when only the user can answer the question of the specialist', async () => {
        env.model.script('writer', ask('Which customer is this for?'), reply({ decision: 'CANNOT_DETERMINE', answer: '' }))

        const result = await runSubagent({ subagent: writer, task: 'Write a paragraph', actor: env.actor() })

        expect(result).toMatchObject({ status: 'needs_user', answer: 'Which customer is this for?' })
    })

    it('rejects an empty task before creating anything', async () => {
        await expect(runSubagent({ subagent: writer, task: '   ', actor: env.actor() })).rejects.toBeInstanceOf(DelegationError)
        expect(env.model.calls).toHaveLength(0)
    })
})
