# Changelog

## 0.1.0

First release.

- `createDelegateTool`: a tool that lets an openloops agent hand a task to a specialist and read its answer.
- `defineSubagent`: checks a specialist when the app starts (name, description, limits, model).
- `runSubagent`: runs a specialist on one task without a parent agent, from a backend endpoint or a job.
- Every delegation runs in a new autonomous chat of the same user, titled with the specialist and the task.
- Results: `completed`, `needs_user`, `timed_out` and `stopped`. Failures, guard blocks and usage limits fail the action with `retryable: false`.
- Limits: `maxDepth` (1 by default), no cycles in a chain, `timeoutMs` (5 minutes by default) and a stop of the parent chat that reaches the specialist.
- `onStart` and `onEnd` hooks with the parent chat, the child chat, the depth and the path of each delegation.
