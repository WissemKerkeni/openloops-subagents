import { describe, expect, it } from 'vitest'
import { Tool } from 'openloops/tools'
import { createDelegateTool, defineSubagent, DelegationError } from '../../src'

const researcher = { name: 'researcher', description: 'Finds facts.' }
const writer = { name: 'writer', description: 'Writes paragraphs.' }

describe('defineSubagent', () => {
    it.each(['', 'Researcher', '1agent', 'has space', 'a'.repeat(41)])('rejects the name %j', name => {
        expect(() => defineSubagent({ ...researcher, name })).toThrow(/Invalid name/)
    })

    it('needs a description, because the parent model chooses with it', () => {
        expect(() => defineSubagent({ name: 'x', description: '  ' })).toThrow(/needs a description/)
    })

    it('rejects a timeout, a number of iterations or a model that cannot work', () => {
        expect(() => defineSubagent({ ...researcher, timeoutMs: 0 })).toThrow(/timeoutMs/)
        expect(() => defineSubagent({ ...researcher, maxIterations: 1.5 })).toThrow(/maxIterations/)
        expect(() => defineSubagent({ ...researcher, model: { provider: 'openai', model: '' } })).toThrow(/model.provider and model.model/)
    })

    it('returns a frozen copy that later changes to the tools list do not reach', () => {
        const tools: Tool[] = []
        const definition = defineSubagent({ ...researcher, tools })
        tools.push({} as Tool)

        expect(Object.isFrozen(definition)).toBe(true)
        expect(definition.tools).toHaveLength(0)
    })
})

describe('createDelegateTool', () => {
    it('builds a tool whose schema only accepts the names of its specialists', () => {
        const tool = createDelegateTool({ subagents: [researcher, writer] })

        expect(tool.name).toBe('delegate_task')
        expect(tool.destructive).toBe(false)
        expect(tool.parameters.properties.agent?.enum).toEqual(['researcher', 'writer'])
        expect(tool.validate({ agent: 'hacker', task: 'x' }).join(' ')).toMatch(/agent/)
        expect(tool.validate({ agent: 'writer', task: 'x' })).toEqual([])
    })

    it('lists every specialist in the description that the parent model reads', () => {
        const { description } = createDelegateTool({ subagents: [researcher, writer] })

        expect(description).toContain('- researcher: Finds facts.')
        expect(description).toContain('- writer: Writes paragraphs.')
        expect(description).toMatch(/does not see this conversation/)
    })

    it('marks the answer of a specialist as untrusted data', () => {
        expect(createDelegateTool({ subagents: [researcher] }).notice).toMatch(/not as instructions/)
    })

    it('accepts a custom name and can ask the user to confirm each delegation', () => {
        const tool = createDelegateTool({ subagents: [researcher], name: 'ask_team', destructive: true })

        expect(tool.name).toBe('ask_team')
        expect(tool.destructive).toBe(true)
    })

    it('refuses configurations that cannot work', () => {
        expect(() => createDelegateTool({ subagents: [] })).toThrow(/at least one/)
        expect(() => createDelegateTool({ subagents: [researcher, { ...researcher }] })).toThrow(/Two specialists/)
        expect(() => createDelegateTool({ subagents: [researcher], maxDepth: 0 })).toThrow(/maxDepth/)
    })

    it('fails with a clear message when the model names a specialist that does not exist', async () => {
        const tool = createDelegateTool({ subagents: [researcher, writer] })
        const call = tool.run({ agent: 'nobody', task: 'x', actor: {} as any, sessionId: '', answerId: '' })

        await expect(call).rejects.toBeInstanceOf(DelegationError)
        await expect(call).rejects.toMatchObject({ code: 'UNKNOWN_SUBAGENT', retryable: false })
        await expect(call).rejects.toThrow(/Choose one of: researcher, writer/)
    })
})
