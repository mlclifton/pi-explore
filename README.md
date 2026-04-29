> **Note:** This extension was written while exploring how the [Pi](https://github.com/badlogic/pi-mono) coding agent works. The code was written entirely by Pi and Kimi-K2.6. It comes with no warranties and is not reliably maintained — use it at your own risk.

# pi-event-stream-logger

A Pi coding-agent extension that logs every lifecycle event to a JSON Lines file with the ability to control logging at runtime.

## What it does

The extension subscribes to all Pi lifecycle events (session start/shutdown, agent turns, tool calls, provider requests, etc.) and writes each one as a single JSON line to `pi_event_stream.log`. This creates a complete, timestamped audit trail of everything that happens inside a Pi session, making it easy to replay, debug, or inspect sessions after the fact.

## How it works

- Each event is appended as one JSON Line to `pi_event_stream.log` in the current working directory.
- Every line contains a timestamp, the event name, and the event payload.
- Internal extension state changes ([EXTENSION]) use a prefixed event name so they are easy to distinguish from agent events.
- The extension is completely passive unless you issue one of the control commands.

## Installation

Drop `event-stream-logger.ts` into your Pi project-local extensions folder:

```bash
mkdir -p .pi/extensions
cp event-stream-logger.ts .pi/extensions/
```

Or install it globally:
```bash
mkdir -p ~/.pi/agent/extensions
cp event-stream-logger.ts ~/.pi/agent/extensions/
```

## Commands

| Command | Description |
|---------|-------------|
| `/event-log-on` | Enable event logging (default) |
| `/event-log-off` | Disable all event logging |
| `/event-log-toggle` | Flip logging on or off |
| `/event-log-inhibit <event>` | Stop logging a specific event type (e.g. `message_update`) |
| `/event-log-allow <event>` | Resume logging a specific event type |
| `/event-log-status` | Show whether logging is enabled and which events are inhibited |

## Log file format

Lines are plain JSON objects:

```json
{"timestamp":"2026-04-29T12:34:56.789Z","event":"agent_start","payload":{}}
{"timestamp":"2026-04-29T12:34:57.001Z","event":"[EXTENSION] state_change","payload":{"source":"extension","state":"enabled","value":false}}
```

- Regular events use plain event names.
- Extension state changes use `[EXTENSION] state_change` so they stand out from agent activity.

## License

MIT

## Session logs

The `pi-ssn-log_*.html` files are saved Pi session replays captured while building this extension. They are complete, scrollable logs of every turn (including tool calls and responses) and can be opened in any browser:

- `pi-ssn-log_document_pi_events.html` — Initial exploration session whose goal was simply to document how Pi works. This produced [`how_pi_works.md`](how_pi_works.md) and surfaced the basic lifecycle events that later became the basis for the extension.
- `pi-ssn-log_eventext_initial.html` — First session dedicated to building the extension (`event-stream-logger.ts`). Pi scaffolded the extension, subscribed to agent events, and wrote the initial logger implementation.
- `pi-ssn-log_add_commands.html` — Follow-up session to make the extension runtime-configurable. Added `/event-log-on`, `/event-log-off`, `/event-log-toggle`, `/event-log-inhibit`, `/event-log-allow`, and `/event-log-status` commands so users can control which events are captured without restarting the agent.
