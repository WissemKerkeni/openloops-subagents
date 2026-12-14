/**
 * A support agent that hands research and writing to two specialists.
 *
 * Needs MongoDB and a model key, as any openloops agent:
 *   docker run -d -p 27017:27017 mongo
 *   OPENLOOPS_DB_URI=mongodb://localhost:27017/ ANTHROPIC_API_KEY=... npx tsx examples/research-team.ts
 */
import { Actor, configure, Logger } from 'nanosaas/common'
import { ObjectId } from 'nanosaas/db'
import { Agent } from 'openloops/core'
import { AgiLoop } from 'openloops/loops'
import { fetchUrlTool } from 'openloops/tools'
import { createDelegateTool, defineSubagent } from '../src'

configure({ appName: 'openloops' })
const logger = new Logger()

const researcher = defineSubagent({
    name: 'researcher',
    description: 'Reads public web pages and APIs and returns facts with the URL of each source.',
    instructions: 'Use only what you read. Cite the URL of every fact. Say so when a page cannot be read.',
    tools: [fetchUrlTool],
    timeoutMs: 2 * 60 * 1000,
})

const writer = defineSubagent({
    name: 'writer',
    description: 'Turns notes into a short, friendly answer for a customer. It has no tools.',
    instructions: 'Write at most 120 words. Keep every number and link from the notes.',
    model: { provider: 'anthropic', model: 'claude-haiku-5-5' },
})

const delegate = createDelegateTool({
    subagents: [researcher, writer],
    hooks: {
        onEnd: event => logger.info({ agent: event.agent, status: event.status, chat: event.chatId, ms: event.durationMs }, '[Example] Delegation ended'),
    },
})

async function main (): Promise<void> {
    const actor = Actor.fromClaims({ userId: new ObjectId().toString() }).withProfile({ email: 'demo@example.com' })
    const agent = new Agent({ loop: new AgiLoop(), tools: [delegate] })

    const { data, error } = await agent.run({
        input: { message: 'What is the current version of the openloops package on npm? Reply as if I were a customer.' },
        actor,
    })

    if (error) throw new Error(error)
    logger.info(data?.lastAnswer, '[Example] Answer')
}

main().then(() => process.exit(0), error => { logger.error(error); process.exit(1) })
