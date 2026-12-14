import { AsyncLocalStorage } from 'node:async_hooks'

interface Chain {
    path: string[]
}

const storage = new AsyncLocalStorage<Chain>()

/**
 * The specialists that are running above the current code, from the top.
 * A specialist runs inside the handler of the delegate tool of its parent, in the same async
 * chain, so a delegation started by a specialist sees the whole path. A tool instance is shared
 * between requests, so the path cannot live in the tool itself.
 */
export function currentPath (): string[] {
    return storage.getStore()?.path ?? []
}

export function withinDelegation<T> (agent: string, fn: () => Promise<T>): Promise<T> {
    return storage.run({ path: [...currentPath(), agent] }, fn)
}
