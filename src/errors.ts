export type DelegationErrorCode =
    | 'UNKNOWN_SUBAGENT'
    | 'INVALID_TASK'
    | 'DEPTH_LIMIT'
    | 'CYCLE'
    | 'SUBAGENT_FAILED'
    | 'LIMIT_REACHED'

/**
 * A delegation that cannot give a result.
 * Inside the delegate tool it becomes a failed action that the parent model reads.
 * `retryable` is always `false`: repeating the same delegation would fail the same way,
 * and a specialist may already have changed something before it failed.
 */
export class DelegationError extends Error {
    readonly retryable = false

    constructor (readonly code: DelegationErrorCode, message: string, readonly chatId?: string) {
        super(message)
        this.name = 'DelegationError'
    }
}
