# How pi Works: A Deep Dive into the pi Coding Agent

This document explains how the pi coding agent constructs LLM context, calls the LLM provider, handles the response, identifies tool call requests, invokes tools, and feeds results back to the LLM for subsequent turns.

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Context Construction](#context-construction)
3. [The Agent Loop](#the-agent-loop)
4. [Calling the LLM Provider](#calling-the-llm-provider)
5. [Identifying Tool Call Requests](#identifying-tool-call-requests)
6. [Executing Tools](#executing-tools)
7. [Sending Results Back to the LLM](#sending-results-back-to-the-llm)
8. [Event System & Streaming](#event-system--streaming)

---

## Architecture Overview

pi is built from three key npm packages layered on top of each other:

| Package | Role |
|---------|------|
| `@mariozechner/pi-ai` | LLM provider abstraction — handles streaming HTTP to Anthropic, OpenAI, etc. |
| `@mariozechner/pi-agent-core` | The **reactive agent loop** — state machine, message queues, tool dispatch |
| `@mariozechner/pi-coding-agent` | The **coding harness** — tools (`read`, `edit`, `bash`, `write`, `grep`, `find`, `ls`), session persistence, TUI, compaction |

```mermaid
flowchart TB
    subgraph "pi-coding-agent (Application Layer)"
        AS[AgentSession]
        TM[Tool Modules<br/>read/edit/bash/write/grep/find/ls]
        SM[SessionManager]
    end
    subgraph "pi-agent-core (Agent Loop)"
        A[Agent]
        AL[agent-loop.js]
    end
    subgraph "pi-ai (Provider Layer)"
        SS[streamSimple]
        PA[Anthropic Provider]
        PO[OpenAI Provider]
    end
    AS --> A
    A --> AL
    AL --> SS
    SS --> PA
    SS --> PO
    TM --> AS
    SM --> AS
```

---

## Context Construction

### 1. The System Prompt

The system prompt is constructed in `buildSystemPrompt()` (`core/system-prompt.js`). It includes:

- The agent identity: *"You are an expert coding assistant operating inside pi..."*
- **Available tools** with one-line descriptions
- **Guidelines** (e.g., "Be concise", "Show file paths clearly")
- pi documentation paths (for self-referential questions)
- **Project context files** (loaded from `.pi/agent-files/`)
- **Skills** (loaded from `.pi/skills/`)
- Current date and working directory

```typescript
// From core/system-prompt.js
export function buildSystemPrompt(options) {
    // ...
    let prompt = `You are an expert coding assistant operating inside pi...

Available tools:
${toolsList}

Guidelines:
${guidelines}

Pi documentation...
Current date: ${date}
Current working directory: ${promptCwd}`;
    return prompt;
}
```

### 2. The Message History

Messages are stored as an `AgentMessage[]` array in `Agent.state.messages`. This includes:

| Role | Description |
|------|-------------|
| `user` | User text input, possibly with image attachments |
| `assistant` | LLM responses (text, thinking, tool calls) |
| `toolResult` | Results from executed tools |
| `custom` | Extension-generated messages |
| `bashExecution` | Bash command results (converted to user text) |
| `compactionSummary` | Condensed history from context compaction |
| `branchSummary` | Summary of abandoned tree branches |

Before each LLM call, `convertToLlm()` in `core/messages.js` transforms these into provider-compatible `Message[]`:

```typescript
// From core/messages.js
export function convertToLlm(messages) {
    return messages.map((m) => {
        switch (m.role) {
            case "bashExecution":
                return { role: "user", content: [{ type: "text", text: bashExecutionToText(m) }] };
            case "custom":
                return { role: "user", content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content };
            case "compactionSummary":
                return { role: "user", content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX }] };
            // user, assistant, toolResult pass through unchanged
        }
    }).filter(Boolean);
}
```

### 3. The Tools List

Tools are defined with JSON Schema parameters using Typebox:

```typescript
// From core/tools/bash.js — parameter schema for the bash tool
const bashSchema = Type.Object({
    command: Type.String({ description: "Bash command to execute" }),
    timeout: Type.Optional(Type.Number({ description: "Timeout in seconds" })),
});
```

Each tool definition includes:
- `name`, `description`, `parameters` schema
- `promptSnippet`: one-line description for the system prompt
- `promptGuidelines`: usage rules injected into system prompt
- `execute()` function

Tool definitions are **wrapped** into `AgentTool` objects by `wrapToolDefinition()`:

```typescript
// From core/tools/tool-definition-wrapper.js
export function wrapToolDefinition(definition, ctxFactory) {
    return {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
        execute: (toolCallId, params, signal, onUpdate) =>
            definition.execute(toolCallId, params, signal, onUpdate, ctxFactory?.()),
    };
}
```

### 4. Session Persistence & Trees

The `SessionManager` persists the conversation as a **tree** (not a flat list) in JSONL format. Each entry has:

```typescript
{
    id: "<uuid>",
    parentId: "<parent-uuid>",  // null for root
    type: "message" | "compaction" | "model_change" | "thinking_level_change" | ...,
    // ... payload
}
```

This enables **forking** and **branching** — navigating to any historical node creates a new branch. The session context is rebuilt by walking from the current leaf back to the root.

### Sequence Diagram: Context Construction

```mermaid
sequenceDiagram
    actor User
    participant AG as AgentSession
    participant SM as SessionManager
    participant RL as ResourceLoader
    participant A as Agent (core)

    User->>AG: prompt("Create a file...")
    AG->>RL: getSystemPrompt()<br/>getSkills()<br/>getAgentsFiles()
    RL-->>AG: customPrompt, skills, contextFiles
    AG->>AG: buildSystemPrompt({skills, contextFiles, selectedTools, toolSnippets})
    AG->>SM: buildSessionContext()
    SM->>SM: Walk from leaf to root
    SM-->>AG: messages[], thinkingLevel, model
    AG->>A: state.systemPrompt = systemPrompt<br/>state.messages = messages
    AG->>A: agent.prompt(userMessages)
```

---

## The Agent Loop

The heart of the agent is in `pi-agent-core/dist/agent-loop.js`. It is an **outer/inner loop** structure:

### Outer Loop (restarts on follow-up messages)

```mermaid
flowchart TD
    A[Start outer loop] --> B{Has pending steering or tool results?}
    B -->|No| C{Any follow-up messages queued?}
    C -->|Yes| D[Drain follow-up queue → pending]
    D --> B
    C -->|No| E[Emit agent_end → STOP]
    B -->|Yes| F[Start inner loop turn]
```

### Inner Loop (processes one LLM turn)

```mermaid
flowchart TD
    A[Start turn] --> B[Inject pending steering messages if any]
    B --> C[Stream assistant response from LLM]
    C --> D{Stop reason?}
    D -->|error/aborted| E[Emit turn_end + agent_end → STOP]
    D -->|stop/length/toolUse| F{Contains tool calls?}
    F -->|No| G[Emit turn_end]
    G --> H{Queued steering messages?}
    H -->|Yes| A
    H -->|No| I[Check follow-up queue]
    F -->|Yes| J[Execute tool calls]
    J --> K[Create tool result messages]
    K --> L[Inject tool results into context]
    L --> G
```

### Core Loop Code

```typescript
// From agent-loop.js (simplified)
async function runLoop(currentContext, newMessages, config, signal, emit, streamFn) {
    let firstTurn = true;
    let pendingMessages = (await config.getSteeringMessages?.()) || [];

    // OUTER LOOP: continues while follow-up messages arrive
    while (true) {
        let hasMoreToolCalls = true;

        // INNER LOOP: process tool calls and steering messages
        while (hasMoreToolCalls || pendingMessages.length > 0) {
            if (!firstTurn) await emit({ type: "turn_start" });
            firstTurn = false;

            // 1. Inject pending messages
            if (pendingMessages.length > 0) {
                for (const message of pendingMessages) {
                    await emit({ type: "message_start", message });
                    await emit({ type: "message_end", message });
                    currentContext.messages.push(message);
                    newMessages.push(message);
                }
                pendingMessages = [];
            }

            // 2. Stream assistant response (calls LLM)
            const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFn);
            newMessages.push(message);

            if (message.stopReason === "error" || message.stopReason === "aborted") {
                await emit({ type: "turn_end", message, toolResults: [] });
                await emit({ type: "agent_end", messages: newMessages });
                return;
            }

            // 3. Check for tool calls
            const toolCalls = message.content.filter((c) => c.type === "toolCall");
            const toolResults = [];
            hasMoreToolCalls = false;

            if (toolCalls.length > 0) {
                const executedBatch = await executeToolCalls(currentContext, message, config, signal, emit);
                toolResults.push(...executedBatch.messages);
                hasMoreToolCalls = !executedBatch.terminate;
                for (const result of toolResults) {
                    currentContext.messages.push(result);
                    newMessages.push(result);
                }
            }

            await emit({ type: "turn_end", message, toolResults });
            pendingMessages = (await config.getSteeringMessages?.()) || [];
        }

        // 4. Check follow-up queue — if messages exist, loop again
        const followUpMessages = (await config.getFollowUpMessages?.()) || [];
        if (followUpMessages.length > 0) {
            pendingMessages = followUpMessages;
            continue;
        }
        break; // No more messages
    }

    await emit({ type: "agent_end", messages: newMessages });
}
```

---

## Calling the LLM Provider

### Streaming Architecture

The `streamAssistantResponse()` function in `agent-loop.js` calls the LLM through `pi-ai`'s `streamSimple()`:

```typescript
async function streamAssistantResponse(context, config, signal, emit, streamFn) {
    // 1. Apply optional context transform (e.g., extension filtering)
    let messages = context.messages;
    if (config.transformContext) {
        messages = await config.transformContext(messages, signal);
    }

    // 2. Convert to LLM-compatible messages
    const llmMessages = await config.convertToLlm(messages);

    // 3. Build LLM context
    const llmContext = {
        systemPrompt: context.systemPrompt,
        messages: llmMessages,
        tools: context.tools,
    };

    // 4. Call the streaming function
    const response = await streamFn(config.model, llmContext, {
        ...config,
        signal,
    });

    // 5. Process streaming events
    for await (const event of response) {
        switch (event.type) {
            case "start":
                partialMessage = event.partial;
                await emit({ type: "message_start", message: { ...partialMessage } });
                break;
            case "text_delta":
                partialMessage = event.partial;
                await emit({ type: "message_update", assistantMessageEvent: event, message: { ...partialMessage } });
                break;
            case "toolcall_delta":
                partialMessage = event.partial;
                await emit({ type: "message_update", assistantMessageEvent: event, message: { ...partialMessage } });
                break;
            case "done":
            case "error":
                const finalMessage = await response.result();
                await emit({ type: "message_end", message: finalMessage });
                return finalMessage;
        }
    }
}
```

### Provider Abstraction (`pi-ai`)

`pi-ai` abstracts over providers. The `AssistantMessageEventStream` is an async iterable of events:

| Event Type | Description |
|------------|-------------|
| `start` | Assistant message骨架 created |
| `text_start` / `text_delta` / `text_end` | Streaming text content |
| `thinking_start` / `thinking_delta` / `thinking_end` | Streaming reasoning/thinking |
| `toolcall_start` / `toolcall_delta` / `toolcall_end` | Streaming tool call JSON |
| `done` | Successful completion |
| `error` | Error or abort |

### Example: Anthropic Streaming

The Anthropic provider (`pi-ai/dist/providers/anthropic.js`) consumes Server-Sent Events (SSE):

```typescript
// From pi-ai/dist/providers/anthropic.js
for await (const event of iterateAnthropicEvents(response, signal)) {
    if (event.type === "content_block_start") {
        if (event.content_block.type === "tool_use") {
            const block = {
                type: "toolCall",
                id: event.content_block.id,
                name: event.content_block.name,
                arguments: event.content_block.input ?? {},
                partialJson: "",
            };
            output.content.push(block);
            stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
        }
    }
    else if (event.delta.type === "input_json_delta") {
        // Accumulate streaming JSON for tool arguments
        block.partialJson += event.delta.partial_json;
        block.arguments = parseStreamingJson(block.partialJson);
        stream.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta.partial_json, partial: output });
    }
    // ...
}
```

### Sequence Diagram: LLM Call

```mermaid
sequenceDiagram
    participant AL as Agent Loop
    participant A as Agent
    participant PI as pi-ai (streamSimple)
    participant Anth as Anthropic API
    participant UserTUI as TUI

    AL->>A: streamAssistantResponse()
    A->>A: convertToLlm(messages)
    A->>PI: streamSimple(model, llmContext, options)
    PI->>Anth: POST /v1/messages (streaming SSE)
    Anth-->>PI: <<event: message_start>>
    PI-->>AL: event: start
    AL-->>UserTUI: message_start event

    loop Streaming tokens
        Anth-->>PI: <<event: content_block_delta>>
        PI-->>AL: event: text_delta / toolcall_delta
        AL-->>UserTUI: message_update event
    end

    Anth-->>PI: <<event: message_stop>>
    PI-->>AL: event: done
    AL-->>UserTUI: message_end event
    PI-->>A: final AssistantMessage
```

---

## Identifying Tool Call Requests

Tool calls are detected **from the streamed assistant message content**. The `AssistantMessage.content` array contains typed blocks:

```typescript
// From pi-ai/dist/types.d.ts
interface AssistantMessage {
    role: "assistant";
    content: (TextContent | ThinkingContent | ToolCall)[];
    // ...
}

interface ToolCall {
    type: "toolCall";
    id: string;
    name: string;
    arguments: Record<string, any>;
}
```

### Detection Logic in the Loop

After streaming completes, the agent loop filters content blocks:

```typescript
// From agent-loop.js
const toolCalls = message.content.filter((c) => c.type === "toolCall");
```

If `toolCalls.length > 0`, the loop enters the tool execution phase. The `stopReason` from the LLM is typically `"toolUse"`, but this is checked defensively.

### Validation

Before execution, arguments are validated against the tool's JSON Schema:

```typescript
// From agent-loop.js (prepareToolCall)
function prepareToolCall(currentContext, assistantMessage, toolCall, config, signal) {
    const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
    if (!tool) {
        return {
            kind: "immediate",
            result: createErrorToolResult(`Tool ${toolCall.name} not found`),
            isError: true,
        };
    }

    const preparedToolCall = prepareToolCallArguments(tool, toolCall);
    const validatedArgs = validateToolArguments(tool, preparedToolCall); // JSON Schema validation
    // ...
}
```

---

## Executing Tools

### Execution Strategy

Tools can execute in **parallel** (default) or **sequential** mode:

```typescript
// From agent-loop.js
async function executeToolCalls(currentContext, assistantMessage, config, signal, emit) {
    const hasSequentialToolCall = toolCalls.some((tc) =>
        currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential"
    );

    if (config.toolExecution === "sequential" || hasSequentialToolCall) {
        return executeToolCallsSequential(...);
    }
    return executeToolCallsParallel(...);
}
```

### Parallel Execution

```mermaid
sequenceDiagram
    participant AL as Agent Loop
    participant TC1 as Tool Call 1: read
    participant TC2 as Tool Call 2: bash
    participant TC3 as Tool Call 3: edit

    AL->>TC1: emit tool_execution_start
    AL->>TC1: prepare + execute (async)
    AL->>TC2: emit tool_execution_start
    AL->>TC2: prepare + execute (async)
    AL->>TC3: emit tool_execution_start
    AL->>TC3: prepare + execute (async)

    TC1-->>AL: result (async)
    TC2-->>AL: result (async)
    TC3-->>AL: result (async)

    AL->>AL: Wait for all (Promise.all)
    AL->>AL: Create tool result messages
```

### Hook System (`beforeToolCall` / `afterToolCall`)

The agent supports interception hooks, used by pi-coding-agent's extension system:

```typescript
// From pi-coding-agent/dist/core/agent-session.js
_installAgentToolHooks() {
    this.agent.beforeToolCall = async ({ toolCall, args }) => {
        // Extension can block or modify
        const result = await runner.emitToolCall({ type: "tool_call", toolName: toolCall.name, input: args });
        return result; // { block: true, reason: "..." } or undefined
    };

    this.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
        // Extension can modify result
        const hookResult = await runner.emitToolResult({ type: "tool_result", ... });
        return hookResult ? { content: hookResult.content, isError: hookResult.isError } : undefined;
    };
}
```

### Tool Execution Lifecycle

```typescript
// From agent-loop.js (simplified parallel flow)
async function executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit) {
    const finalizedCalls = [];
    for (const toolCall of toolCalls) {
        // 1. Emit start event
        await emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });

        // 2. Prepare tool call (find tool, validate, beforeToolCall hook)
        const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);

        if (preparation.kind === "immediate") {
            // Hook blocked or error — immediate result
            finalizedCalls.push({ toolCall, result: preparation.result, isError: preparation.isError });
            continue;
        }

        // 3. Queue async execution
        finalizedCalls.push(async () => {
            const executed = await executePreparedToolCall(preparation, signal, emit);
            const finalized = await finalizeExecutedToolCall(currentContext, assistantMessage, preparation, executed, config, signal);
            await emitToolExecutionEnd(finalized, emit);
            return finalized;
        });
    }

    // 4. Execute all async calls
    const orderedFinalizedCalls = await Promise.all(
        finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry)))
    );

    // 5. Build and emit tool result messages
    const messages = [];
    for (const finalized of orderedFinalizedCalls) {
        const toolResultMessage = createToolResultMessage(finalized);
        await emitToolResultMessage(toolResultMessage, emit);
        messages.push(toolResultMessage);
    }

    return { messages, terminate: shouldTerminateToolBatch(orderedFinalizedCalls) };
}
```

### Tool Result Message Format

```typescript
function createToolResultMessage(finalized) {
    return {
        role: "toolResult",
        toolCallId: finalized.toolCall.id,
        toolName: finalized.toolCall.name,
        content: finalized.result.content,      // TextContent[] or ImageContent[]
        details: finalized.result.details,       // tool-specific metadata
        isError: finalized.isError,
        timestamp: Date.now(),
    };
}
```

### Example: The `read` Tool

```typescript
// From core/tools/read.js
export function createReadToolDefinition(cwd, options) {
    return {
        name: "read",
        description: "Read the contents of a file...",
        parameters: Type.Object({
            path: Type.String({ description: "Path to the file to read" }),
            offset: Type.Optional(Type.Number({ description: "Line number to start from" })),
            limit: Type.Optional(Type.Number({ description: "Maximum lines to read" })),
        }),
        async execute(_toolCallId, { path, offset, limit }, signal, _onUpdate, ctx) {
            const absolutePath = resolveReadPath(path, cwd);
            // Read file, apply offset/limit, truncate if too large
            // Return image data if image file
            // Return text content with continuation hints
            return { content: [{ type: "text", text: outputText }], details };
        },
    };
}
```

---

## Sending Results Back to the LLM

After tool execution, the loop appends `toolResult` messages to `currentContext.messages` and immediately loops again. The user does **not** need to type anything — the agent automatically calls the LLM with the tool results.

```mermaid
sequenceDiagram
    participant AL as Agent Loop
    participant LLM as LLM Provider
    participant T1 as Tool: read
    participant T2 as Tool: bash

    LLM-->>AL: AssistantMessage (containing toolCall blocks)
    AL->>AL: Extract toolCalls from content

    par Parallel execution
        AL->>T1: Execute read("package.json")
        T1-->>AL: {content: "{name: 'pi'}"}
    and
        AL->>T2: Execute bash("npm ls")
        T2-->>AL: {content: "pi@1.0.0", details: {exitCode: 0}}
    end

    AL->>AL: Create toolResult messages
    AL->>AL: Push toolResults to context.messages
    AL->>LLM: streamAssistantResponse(contextWithToolResults)
    Note over AL,LLM: The LLM now sees its own tool calls<br/>followed by the tool results
```

The LLM provider (e.g., Anthropic) requires a specific format where tool use blocks are followed by tool result blocks in alternating order.

---

## Event System & Streaming

### Event Types

The agent emits a rich event stream consumed by the TUI:

| Event | When |
|-------|------|
| `agent_start` | Before the first turn begins |
| `turn_start` | Before each LLM call |
| `message_start` | A message is being added to context |
| `message_update` | Streaming content arrived (text/tool delta) |
| `message_end` | Message is complete |
| `tool_execution_start` | A tool is about to run |
| `tool_execution_update` | Partial tool output (for streaming tools like bash) |
| `tool_execution_end` | Tool finished |
| `turn_end` | Turn completed (assistant + any tool results) |
| `agent_end` | No more turns (no tool calls, no queued messages) |

### Steering and Follow-Up Queues

Users can send messages while the LLM is streaming:

- **`steer()`** — queues a message injected **between turns**. Delivered after current tool execution completes but before next LLM call.
- **`followUp()`** — queues a message sent only when the agent would otherwise **stop** (no more tool calls).

```typescript
// From pi-agent-core/dist/agent.js
class PendingMessageQueue {
    mode; // "all" or "one-at-a-time"
    messages = [];

    enqueue(message) { this.messages.push(message); }
    drain() {
        if (this.mode === "all") {
            return this.messages.splice(0); // drain all
        }
        return this.messages.splice(0, 1); // drain one
    }
}
```

### Complete Sequence Diagram: Full Turn with Tool Calls

```mermaid
sequenceDiagram
    actor User
    participant TUI as Interactive TUI
    participant AS as AgentSession
    participant A as Agent (core)
    participant AL as Agent Loop
    participant PI as pi-ai Provider
    participant T1 as Tool: read

    User->>TUI: "Create a file called test.txt with hello world"
    TUI->>AS: prompt(text)
    AS->>AS: Expand skills/templates, validate model/auth
    AS->>A: agent.prompt(userMessage)
    A->>AL: runAgentLoop(messages, context, config)
    AL->>AL: emit agent_start
    AL->>AL: emit turn_start
    AL->>AL: emit message_start (user)
    AL->>AL: emit message_end (user)

    AL->>AL: streamAssistantResponse()
    AL->>A: convertToLlm(messages)
    A-->>AL: LLM-compatible messages
    AL->>PI: streamSimple(model, context)
    PI->>PI: HTTP POST to provider

    loop LLM streams response
        PI-->>AL: text_delta event
        AL-->>TUI: message_update event
        TUI->>TUI: Render streaming text
    end

    PI-->>AL: toolcall_start (read tool)
    AL-->>TUI: message_update event
    PI-->>AL: toolcall_delta (streaming JSON args)
    PI-->>AL: toolcall_end
    PI-->>AL: done event
    AL-->>AL: Finalize AssistantMessage
    AL->>AL: emit message_end

    AL->>AL: Extract toolCalls from content
    AL->>AL: executeToolCalls()

    AL->>TUI: tool_execution_start (read)
    AL->>T1: Execute read({path: "test.txt"})
    T1-->>AL: ToolResult {content: "[File not found]"}
    AL->>TUI: tool_execution_end
    AL->>AL: Create toolResult message
    AL->>AL: emit message_start (toolResult)
    AL->>AL: emit message_end (toolResult)
    AL->>AL: Push to context.messages

    AL->>AL: emit turn_end

    AL->>AL: Check steering queue (empty)
    AL->>AL: Check follow-up queue (empty)
    AL->>AL: emit agent_end
    A-->>AS: Run complete
    AS->>AS: Persist messages to SessionManager
    TUI-->>User: Display completed response
```

---

## Key Design Decisions

1. **AgentMessage vs. Message**: pi uses a richer `AgentMessage[]` internally with custom roles (`bashExecution`, `custom`, `compactionSummary`). It converts to provider-compatible `Message[]` only at the LLM boundary via `convertToLlm()`.

2. **Tree-Based Sessions**: Sessions are append-only trees. This enables non-destructive forking and branching without losing history. `buildSessionContext()` walks from leaf to root.

3. **Streaming-First**: Everything is built around async event streams. Tool calls are detected incrementally as the LLM streams them.

4. **Tool Hook Interception**: `beforeToolCall` and `afterToolCall` hooks allow extensions to block, modify, or observe tool execution without changing the core loop.

5. **Context Compaction**: When context windows fill up, pi summarizes old messages into a single `compactionSummary` message, allowing the conversation to continue.

6. **Provider Abstraction**: `pi-ai` provides a uniform `streamSimple()` interface across all LLM providers. Provider-specific SSE parsing and payload formatting is encapsulated.
