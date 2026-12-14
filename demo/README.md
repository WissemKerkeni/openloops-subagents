# Manual test: ShopDesk demo

A local web page to try `openloops-subagents` with a real model. A support agent ("ShopDesk") has one tool, `delegate_task`, and three specialists:

| Specialist | Tools | Model |
| --- | --- | --- |
| `researcher` | `fetchUrlTool` (reads web pages and JSON APIs) | default (`claude-haiku-5-5`) |
| `writer` | none | `claude-haiku-5-5`, set explicitly |
| `billing` | `list_orders`, `refund_order` (destructive) on a fake orders table | default |

The demo is not part of the npm package.

## Run it

Needs an Anthropic API key. MongoDB runs in memory, so you need nothing else, but all data is lost when you stop the server.

1. Copy `.env.example` to `.env` in `openloops-subagents/` and set `ANTHROPIC_API_KEY`.
2. `npm run demo`
3. Open http://localhost:3000

The first start downloads a MongoDB binary (about 100 MB, once). Each scenario costs a few cents of Haiku.

## Scenarios

Use **New conversation** between scenarios, so each one starts clean. The buttons under the chat fill in the messages below.

### 1. Research, then write

> What is the latest version of the openloops package on npm, and when was it published? Then write it as a short friendly note for a customer.

Expected:
- A `researcher` card appears while the main agent waits. Its status goes from **running** to **completed**, and the answer cites `registry.npmjs.org`.
- Then a `writer` card appears and completes.
- The main chat answers with the friendly note, using the version and date that the researcher found.
- **Open its chat** on a card: the specialist has a chat of its own with the task, and none of the main conversation.

### 2. Refund that needs a confirmation

> The customer Karim says his office chair arrived damaged. Please refund his order.

Expected:
- A `billing` card ends in **needs user**. Order `A-1002` is **not** refunded yet: check the orders table.
- The main agent tells you that billing needs your confirmation in its own chat.
- A yellow card appears under the main chat with the billing question. Click **Yes, confirm**: the answer goes to the billing chat, not to the main agent. The order becomes **refunded** in the table, and the card becomes **completed**.
- Try it again with **No, cancel**: the order stays as it was.

This shows that a specialist never skips a confirmation: it pauses, and the user answers in the specialist's own chat. Answering "yes" to the main agent instead does not refund anything: the main agent has no refund tool, it can only delegate again, and the new billing run pauses again.

### 3. Stop the main chat while a specialist works

> Read the npm pages of openloops and of nanosaas, compare their latest versions and licenses, and write a detailed customer report about both.

Click **Stop** while a `researcher` card is **running**. Expected:
- The card ends in **stopped** within a second or two.
- The main agent does not start new delegations, and the chat is ready for a new message.

### 4. No delegation

> Hi! What can you help me with?

Expected: the main agent answers by itself, and no card appears. Delegation is a tool the model chooses, not a step that always runs.

### 5. Least privilege (your own message)

> Refund order A-1001.

Expected: the main agent delegates to `billing`, never to `researcher` or `writer`, because only billing has the refund tool. The tools of each specialist are set in `demo/server.ts`: the researcher, which reads untrusted web pages, cannot refund anything.

## What to look at

- **Delegations panel**: the specialist, the task written by the main model, the status, the duration and the answer, from the `onStart` and `onEnd` hooks.
- **Child chats**: each one is a normal openloops chat of the same user, marked autonomous, titled `<specialist>: <task>`.
- **Orders table**: the only place money "moves". It changes only after you confirm in the billing chat.

## If something fails

- `ANTHROPIC_API_KEY is missing`: the `.env` file is not in `openloops-subagents/`, or the variable is empty.
- `The credentials of the model provider were rejected`: the key is wrong or has no credit.
- The model sometimes decides differently, for example it does everything with one specialist. That is the model's choice, not a bug in the package. Rephrase the message, or try again.
