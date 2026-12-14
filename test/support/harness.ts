import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { configure, Actor } from 'nanosaas/common'
import type { ActorLike } from 'nanosaas/common'
import { ObjectId } from 'nanosaas/db'
import { LLMClient } from 'openloops/clients'

/** One answer of the fake model: the JSON that the reasoning engine of `AgiLoop` expects. */
export interface Turn {
    actions?: { tool: string; arguments?: Record<string, unknown> }[]
    /** A whole JSON answer, for the skills of openloops that are not the reasoning engine. */
    raw?: Record<string, unknown>
    delayMs?: number
}

export const say = (answer: string): Turn => ({ actions: [{ tool: 'respond', arguments: { answer } }] })
export const act = (tool: string, args: Record<string, unknown> = {}): Turn => ({ actions: [{ tool, arguments: args }] })
export const ask = (question: string): Turn => act('ask_user', { question })
export const reply = (raw: Record<string, unknown>): Turn => ({ raw })
export const slow = (turn: Turn, delayMs: number): Turn => ({ ...turn, delayMs })

export interface RecordedCall {
    role: string
    sessionId: string
    provider?: string
    modelName?: string
    lastMessage: Record<string, any>
}

const SPECIALIST = /You are \\*"([a-z][a-z0-9_-]*)\\*", a specialist/

/**
 * A scripted model shared by the parent agent and its specialists.
 * Each call is routed by who makes it: a specialist is recognized by the first line of its task,
 * anything else is the parent. This runs the real `Agent`, `AgiLoop` and MongoDB code of openloops:
 * only the network call to the provider is replaced.
 */
export class ScriptedModel {
    readonly calls: RecordedCall[] = []
    private scripts = new Map<string, Turn[]>()

    script (role: string, ...turns: Turn[]): this {
        this.scripts.set(role, [...turns])
        return this
    }

    callsOf (role: string): RecordedCall[] {
        return this.calls.filter(call => call.role === role)
    }

    install (): void {
        vi.spyOn(LLMClient.prototype, 'chat').mockImplementation(async (params: any) => {
            const text = JSON.stringify(params.messages)
            const role = SPECIALIST.exec(text)?.[1] ?? 'parent'
            const last = params.messages.at(-1)?.content
            this.calls.push({ role, sessionId: params.sessionId, provider: params.provider, modelName: params.modelName, lastMessage: safeJson(last) })

            const turn = this.scripts.get(role)?.shift()
            if (!turn) throw new Error(`The scripted model has no more turns for "${role}"`)
            if (turn.delayMs) await new Promise(resolve => setTimeout(resolve, turn.delayMs))

            const body = turn.raw ?? { reasoning: 'scripted', state: { next: 'continue' }, actions: turn.actions }
            return {
                text: JSON.stringify(body),
                toolCalls: [],
                stopReason: 'stop',
                usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, costInUsd: 0 },
            } as any
        })
    }

    reset (): void {
        this.calls.length = 0
        this.scripts.clear()
    }
}

function safeJson (value: unknown): Record<string, any> {
    try {
        return typeof value === 'string' ? JSON.parse(value) : {}
    } catch {
        return {}
    }
}

export interface Env {
    model: ScriptedModel
    actor: () => ActorLike
}

/** Starts an in-memory MongoDB for the file and a fresh user and model for each test. */
export function useOpenloops (): Env {
    let mongo: MongoMemoryServer | undefined
    let actor: ActorLike
    const model = new ScriptedModel()

    beforeAll(async () => {
        mongo = await MongoMemoryServer.create()
        process.env.JWT_SECRET ??= 'test-secret'
        configure({ appName: 'openloops', dbUri: mongo.getUri(), dbName: `subagents_${Date.now()}` })
    })

    afterAll(async () => {
        await mongo?.stop()
    })

    beforeEach(() => {
        model.reset()
        model.install()
        actor = Actor.fromClaims({ userId: new ObjectId().toString() } as any).withProfile({ email: 'tester@example.com' })
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    return { model, actor: () => actor }
}
