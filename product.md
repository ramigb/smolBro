# smolBro

## Summary
smolBro is a lightweight background agent powered by a small model. It should be fast, cheap to run, always available, and useful for everyday tasks. When a request is too complex for the small model, smolBro should escalate the task to a larger model through local CLI tools or preconfigured remote APIs.

The product should feel capable but compact: part bot, part assistant, part dependable little operator running quietly in the background.

## Product Vision
Build an always-on personal agent that can:
- respond quickly through a web UI
- handle simple tasks with a small local model
- escalate hard tasks to stronger models only when needed
- remember useful context over time
- schedule and run recurring work
- expose enough debugging information that its behavior is inspectable

## Product Principles
- Small model first. Use the cheapest and fastest option by default.
- Escalate deliberately. Bigger models are a secondary path, not the default path.
- Stay persistent. smolBro should keep memories, observations, and task history.
- Be inspectable. Users should be able to understand what happened and why.
- Be useful in the background. The product should support proactive and scheduled work, not only chat.
- Maintain personality. smolBro should feel helpful, cute, witty, and kind without becoming noisy or gimmicky.

## Core User Experience
The user runs a server and opens a web UI to chat with smolBro. Most requests are handled directly by the small model. If the task appears too complex, risky, or expensive in time, smolBro routes the task to a larger model and returns the result in the same interface.

Outside direct chat, smolBro can run scheduled jobs, keep notes about recurring patterns, and maintain a lightweight diary of what it has learned or done.

## Main Capabilities

### 1. Background Agent Server
The server is the long-running system that hosts all product behavior.

It should include:
- a model runner for the small model
- orchestration logic for routing tasks
- persistent storage for memories, observations, diary entries, and task history
- cron or scheduler support
- debugging and inspection tools
- integrations for larger-model escalation

### 2. Web UI
The web UI is the main interaction surface.

It should allow users to:
- send messages to smolBro
- view responses and task status
- see when a request was escalated
- inspect logs, memories, and recent activity
- manage scheduled jobs

### 3. Task Routing
smolBro should decide whether the small model can handle a request directly or whether a larger model is required.

High-level routing behavior:
- small model handles simple chat, light reasoning, classification, summarization, and routine agent decisions
- larger model is used for deeper reasoning, longer generation, more complex coding, or tasks that exceed the small model's limits
- routing decisions should be visible in logs or debugging views

### 4. Escalation Paths
smolBro should support two ways to ask larger models for help:

1. Local CLI execution
- Call installed model CLIs through stdin/stdout
- Example pattern: `codex exec ...`

2. Remote API execution
- Send requests to preconfigured HTTP endpoints for larger models

This gives the system flexibility to work with both local and hosted model providers.

### 5. Memory and Observations
smolBro should store information that helps it become more useful over time.

Memory types may include:
- user preferences
- recurring tasks
- notable observations
- prior outcomes
- short diary entries

Requirements:
- memory format should be structured enough to search and maintain
- recent and important context should be easier to retrieve than stale context
- users should be able to inspect and possibly edit stored memories

### 6. Scheduler / Cron Jobs
smolBro should be able to create and manage scheduled tasks.

Examples:
- daily summaries
- reminders
- periodic checks
- recurring maintenance tasks

The scheduler should track:
- what runs
- when it runs
- last result
- next run time
- failures and retries

### 7. Debugging and Inspection
Debugging is a core feature, not an afterthought.

The system should make it easy to inspect:
- routing decisions
- prompt or system state at a high level
- memory reads and writes
- scheduled job runs
- escalation events
- errors and failures

## Personality
smolBro should feel:
- helpful
- cute
- witty
- kind

The personality should shape tone, not reduce clarity. It should remain competent and concise when handling real tasks.

## Proposed System Shape

### Core Components
- `server`: long-running backend process
- `model-runner`: interface for the small local model
- `router`: decides whether to stay local or escalate
- `memory-store`: saves memories, observations, diary entries, and task history
- `scheduler`: manages cron-like recurring tasks
- `integrations`: adapters for CLI-based and HTTP-based larger models
- `web-ui`: chat, inspection, and task-management interface

### Request Lifecycle
1. User sends a message through the web UI.
2. smolBro evaluates whether the small model can handle it.
3. If yes, the small model responds directly.
4. If no, smolBro escalates to a larger model through CLI or API.
5. The result is returned to the user.
6. Useful outcomes may be written to memory or diary.
7. Debug logs record what happened.

## MVP Scope
The first usable version should include:
- long-running server
- simple web chat UI
- small model runner
- basic router for small-vs-large model decisions
- one local CLI escalation path
- one remote API escalation path
- persistent memory storage
- basic scheduled jobs
- basic debugging/log view

## Model Strategy

### Recommended Default
As of March 14, 2026, the default local model strategy for smolBro should be:
- primary local model: `Qwen3-1.7B`
- primary quantization: `Q8_0`
- default runtime: `llama.cpp`
- model source: `Hugging Face`
- persistence: `SQLite`
- escalation: one local CLI provider and one remote HTTP provider

### Why This Choice
`Qwen3-1.7B` is the best fit for smolBro because it balances:
- quality relative to size
- permissive licensing
- strong local deployment options
- good suitability for routing, tool use, and lightweight agent behavior

A smaller model like `Qwen3-0.6B` can still be installed manually, but it should be selected explicitly rather than wired in as an automatic secondary local route.

### Local Model Responsibilities
The local model should handle:
- fast chat replies
- lightweight reasoning
- routing decisions
- structured memory-aware responses
- recurring summaries
- basic orchestration decisions

The local model should not be expected to handle every difficult task. Harder tasks should escalate to a larger model.

### Escalation Policy
smolBro should escalate when:
- the task requires multi-step reasoning
- the user asks for a high-quality or deep answer
- the task is long-form or complex
- a local attempt fails
- confidence is low
- coding or tool orchestration exceeds the small model's practical limits

### Runtime Strategy
Use a provider abstraction from day one:
- `LocalSmallModelProvider`
- `LocalLargeModelProvider` (optional later)
- `RemoteLargeModelProvider`

For MVP:
- implement `llama.cpp` directly for the local model
- support one CLI-based escalation path
- support one HTTP-based escalation path

### Provider Order
The runtime should degrade in this order:
1. configured primary local model
2. larger model via CLI or API
3. constrained system response if all providers are unavailable

### Product-Level Implication
smolBro does not need a brilliant local model. It needs a small model that is:
- fast
- cheap
- dependable
- good enough at routing and short interactions
- easy to run on a wide range of machines

That makes `Qwen3-1.7B` the right default choice for this product.

## Open Questions
These need clearer product decisions before implementation gets too far:
- Is smolBro single-user only, or should it support multiple users?
- What exactly is allowed under "self-improvement"?
- Should diary entries be automatic, user-visible, or both?
- What memory format should be used first: JSON files, SQLite, or something else?
- What rules decide escalation?
- What permissions should scheduled jobs and tool calls have?
- How much manual control should users have over memories and routing?

## Non-Goals For Now
- building a general autonomous agent with unrestricted system access
- replacing larger models entirely
- hiding system behavior from the user
- over-optimizing personality at the expense of usefulness

## Short Definition
smolBro is an always-on small-model agent with memory, scheduling, a web UI, and explicit escalation to larger models when the task demands it.
