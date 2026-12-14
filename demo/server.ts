/**
 * A local demo to try openloops-subagents by hand: a support desk agent that delegates to
 * three specialists (researcher, writer, billing). Not part of the npm package.
 *
 *   1. Put ANTHROPIC_API_KEY=... in openloops-subagents/.env
 *   2. npm run demo
 *   3. Open http://localhost:3000
 *
 * MongoDB runs in memory unless OPENLOOPS_DB_URI is set, so everything is lost on restart.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { Actor, configure } from 'nanosaas/common'
import { Agent } from 'openloops/core'
import { AgiLoop } from 'openloops/loops'
import { fetchUrlTool, Tool } from 'openloops/tools'
import { getChatById } from 'openloops/chats'
import { createDelegateTool, defineSubagent } from '../src'
import type { DelegationEndEvent, DelegationStartEvent, SubagentDefinition } from '../src'

const ROOT = join(__dirname, '..')
const PORT = Number(process.env.PORT ?? 3000)

if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'))
if (!process.env.ANTHROPIC_API_KEY) {
    console.error('\n  ANTHROPIC_API_KEY is missing. Add it to openloops-subagents/.env (see .env.example).\n')
    process.exit(1)
}
process.env.JWT_SECRET ??= 'demo-only-secret'

// A fake shop database, so the billing specialist has something to refund.
const orders = new Map([
    ['A-1001', { id: 'A-1001', customer: 'Sara', item: 'Desk lamp', amount: 49, status: 'delivered' }],
    ['A-1002', { id: 'A-1002', customer: 'Karim', item: 'Office chair', amount: 120, status: 'delivered, reported damaged' }],
    ['A-1003', { id: 'A-1003', customer: 'Lina', item: 'Monitor arm', amount: 75, status: 'in transit' }],
])

const listOrdersTool = new Tool({
    name: 'list_orders',
    description: 'Lists the orders of the shop with their id, customer, item, amount in EUR and status.',
    parameters: { type: 'object', properties: {}, required: [] },
    handler: async () => ({ data: { orders: [...orders.values()] } }),
})

const refundOrderTool = new Tool({
    name: 'refund_order',
    description: 'Refunds an order in full. It moves money, so it cannot be undone.',
    destructive: true,
    parameters: {
        type: 'object',
        properties: {
            order_id: { type: 'string', description: 'Id of the order, such as A-1002' },
            reason: { type: 'string', description: 'Why it is refunded' },
        },
        required: ['order_id', 'reason'],
    },
    handler: async (params: { order_id: string; reason: string }) => {
        const order = orders.get(params.order_id)
        if (!order) throw new Error(`Order ${params.order_id} does not exist`)
        if (order.status.startsWith('refunded')) throw new Error(`Order ${params.order_id} is already refunded`)
        order.status = `refunded (${params.reason})`
        return { data: { refunded: order } }
    },
})

const specialists: SubagentDefinition[] = [
    defineSubagent({
        name: 'researcher',
        description: 'Reads public web pages and JSON APIs and returns facts with the URL of each source. Use it for anything that needs current information from the internet.',
        instructions: 'Prefer JSON APIs over web pages, for example https://registry.npmjs.org/<package> for npm packages. Cite the URL of every fact. Never invent a fact you did not read.',
        tools: [fetchUrlTool],
        timeoutMs: 3 * 60 * 1000,
    }),
    defineSubagent({
        name: 'writer',
        description: 'Turns notes into a short, friendly message for a customer. It has no tools and knows only what it is given.',
        instructions: 'Write at most 100 words, in the language of the task. Keep every number, date and link from the notes. Do not add facts.',
        model: { provider: 'anthropic', model: 'claude-haiku-5-5' },
    }),
    defineSubagent({
        name: 'billing',
        description: 'Looks up orders and refunds them. The only specialist that can move money.',
        instructions: 'Check the order with list_orders before refunding it.',
        tools: [listOrdersTool, refundOrderTool],
    }),
]

interface DelegationView {
    agent: string
    task: string
    chatId: string
    parentChatId?: string
    depth: number
    status: string
    answer?: string
    error?: string
    durationMs?: number
    startedAt: number
}

const delegations: DelegationView[] = []

const delegate = createDelegateTool({
    subagents: specialists,
    hooks: {
        onStart: (event: DelegationStartEvent) => {
            delegations.push({ agent: event.agent, task: event.task, chatId: event.chatId, parentChatId: event.parentChatId, depth: event.depth, status: 'running', startedAt: Date.now() })
        },
        onEnd: (event: DelegationEndEvent) => {
            const view = delegations.find(item => item.chatId === event.chatId)
            if (view) Object.assign(view, { status: event.status, answer: event.answer, error: event.error, durationMs: event.durationMs })
        },
    },
})

const newMainAgent = () => new Agent({
    loop: new AgiLoop(),
    tools: [delegate],
    productInfo: {
        name: 'ShopDesk',
        about: 'The support desk of a small online shop. You coordinate three specialists with delegate_task: researcher (internet), writer (customer messages) and billing (orders and refunds). Delegate instead of guessing. When a specialist returns needs_user, the app shows the user a card to answer that specialist directly: say what it is waiting for and stop. Never ask the user to confirm in this chat, and never delegate the same action again while it waits.',
    },
})

/** A specialist chat is answered by an agent with the same tools, for example to confirm a refund. */
const newSpecialistAgent = (name: string) => {
    const definition = specialists.find(item => item.name === name)
    if (!definition) throw new Error(`Unknown specialist ${name}`)
    return new Agent({ loop: new AgiLoop(), tools: [...(definition.tools ?? [])] })
}

const actor = Actor.fromClaims({ userId: '6b1e00000000000000000001' } as any).withProfile({ email: 'demo@example.com', firstName: 'Demo' })

async function readBody (req: IncomingMessage): Promise<any> {
    let raw = ''
    for await (const chunk of req) raw += chunk
    return raw ? JSON.parse(raw) : {}
}

function send (res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
}

function chatView (chat: any) {
    return {
        id: String(chat?._id ?? ''),
        title: chat?.title,
        status: chat?.state?.status,
        activity: chat?.state?.currentActivity,
        messages: (chat?.messages ?? []).map((message: any) => ({
            role: message.role,
            content: message.content,
            source: message.source,
            hidden: Boolean(message.excludeFromContext),
        })),
    }
}

async function route (req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)
    const parts = url.pathname.split('/').filter(Boolean)

    if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(readFileSync(join(__dirname, 'index.html')))
        return
    }

    if (req.method === 'POST' && url.pathname === '/api/chats') {
        const chat = await Agent.createChatSession(actor, new AgiLoop())
        return send(res, 200, { id: String(chat._id) })
    }

    if (parts[0] === 'api' && parts[1] === 'chats' && parts[2]) {
        const chatId = parts[2]

        if (req.method === 'GET' && !parts[3]) {
            const chat = await getChatById({ id: chatId, actor } as any)
            if (!chat) return send(res, 404, { error: 'Chat not found' })
            return send(res, 200, { chat: chatView(chat), delegations: delegations.filter(item => item.parentChatId === chatId) })
        }

        if (req.method === 'POST' && parts[3] === 'messages') {
            const { message, specialist } = await readBody(req)
            if (!message?.trim()) return send(res, 400, { error: 'Write a message' })

            const agent = specialist ? newSpecialistAgent(specialist) : newMainAgent()
            const result = await agent.run({ input: { message, chatId }, actor })

            if (specialist) {
                const view = delegations.find(item => item.chatId === chatId)
                const status = result.data?.state?.status
                if (view) Object.assign(view, { status: status === 'idle' ? 'completed' : status === 'failed' ? 'failed' : 'needs_user', answer: result.data?.lastAnswer })
            }
            return send(res, 200, { chat: chatView(result.data), error: result.error })
        }

        if (req.method === 'POST' && parts[3] === 'stop') {
            await Agent.interruptExecution(chatId, actor)
            return send(res, 200, { ok: true })
        }
    }

    if (req.method === 'GET' && url.pathname === '/api/orders') {
        return send(res, 200, { orders: [...orders.values()] })
    }

    send(res, 404, { error: 'Not found' })
}

async function main (): Promise<void> {
    const dbUri = process.env.OPENLOOPS_DB_URI || (await MongoMemoryServer.create()).getUri()
    configure({ appName: 'openloops', dbUri, dbName: process.env.OPENLOOPS_DB_NAME || 'openloops_subagents_demo' })

    createServer((req, res) => {
        route(req, res).catch(error => {
            console.error(error)
            send(res, 500, { error: error?.message ?? String(error) })
        })
    }).listen(PORT, () => {
        console.log(`\n  openloops-subagents demo: http://localhost:${PORT}\n`)
    })
}

main()
