import type { SubagentDefinition } from './types'

const NAME = /^[a-z][a-z0-9_-]{0,39}$/

/**
 * Checks a specialist once, when the application starts, instead of on the first delegation.
 * Returns the same definition, frozen, so it can be shared between agents and requests.
 */
export function defineSubagent (definition: SubagentDefinition): Readonly<SubagentDefinition> {
    if (!NAME.test(definition.name ?? '')) {
        throw new Error(`[openloops-subagents] Invalid name "${definition.name}": use lowercase letters, numbers, "_" and "-", up to 40 characters, starting with a letter`)
    }
    if (!definition.description?.trim()) {
        throw new Error(`[openloops-subagents] The specialist "${definition.name}" needs a description: the parent model reads it to decide when to delegate`)
    }
    if (definition.timeoutMs !== undefined && !(definition.timeoutMs > 0)) {
        throw new Error(`[openloops-subagents] timeoutMs of "${definition.name}" must be greater than zero`)
    }
    if (definition.maxIterations !== undefined && !(Number.isInteger(definition.maxIterations) && definition.maxIterations > 0)) {
        throw new Error(`[openloops-subagents] maxIterations of "${definition.name}" must be a positive integer`)
    }
    if (definition.model && !(definition.model.provider && definition.model.model)) {
        throw new Error(`[openloops-subagents] Set both model.provider and model.model of "${definition.name}"`)
    }

    return Object.freeze({ ...definition, tools: definition.tools ? [...definition.tools] : undefined })
}
