/**
 * Event stream logger extension.
 *
 * Logs pi lifecycle events to pi_event_stream.log in the current working directory,
 * one JSON Line per event.
 *
 * Commands:
 *   /event-log-on          – enable event logging
 *   /event-log-off         – disable event logging
 *   /event-log-toggle      – toggle event logging on/off
 *   /event-log-inhibit     – stop logging a specific event type (e.g. /event-log-inhibit message_update)
 *   /event-log-allow       – resume logging a specific event type (e.g. /event-log-allow message_update)
 *   /event-log-status      – show current logger state
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const LOG_FILE = "pi_event_stream.log";

type ExtensionStateChange = {
  source: "extension";
  state: string;
  value: unknown;
};

function logInternal(name: string, payload: unknown, ctx: ExtensionContext) {
  const entry = {
    timestamp: new Date().toISOString(),
    event: `[EXTENSION] ${name}`,
    payload,
  };
  const path = resolve(ctx.cwd, LOG_FILE);
  appendFileSync(path, JSON.stringify(entry) + "\n", { encoding: "utf-8" });
}

function logEvent(name: string, payload: unknown, ctx: ExtensionContext) {
  const entry = {
    timestamp: new Date().toISOString(),
    event: name,
    payload,
  };
  const path = resolve(ctx.cwd, LOG_FILE);
  appendFileSync(path, JSON.stringify(entry) + "\n", { encoding: "utf-8" });
}

export default function (pi: ExtensionAPI) {
  let enabled = true;
  const inhibitedEvents = new Set<string>();

  function shouldLog(eventName: string): boolean {
    return enabled && !inhibitedEvents.has(eventName);
  }

  function logStateChange(state: string, value: unknown, ctx: ExtensionContext) {
    logInternal("state_change", { source: "extension", state, value }, ctx);
  }

  // Ensure log file exists (truncate on new session)
  pi.on("session_start", async (event, ctx) => {
    const path = resolve(ctx.cwd, LOG_FILE);
    if (!existsSync(path)) {
      writeFileSync(path, "", { encoding: "utf-8" });
    }
    if (shouldLog("session_start")) {
      logEvent("session_start", event, ctx);
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (shouldLog("session_shutdown")) logEvent("session_shutdown", event, ctx);
  });

  pi.on("input", async (event, ctx) => {
    if (shouldLog("input")) logEvent("input", event, ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (shouldLog("before_agent_start")) logEvent("before_agent_start", { prompt: event.prompt, images: event.images }, ctx);
  });

  pi.on("agent_start", async (event, ctx) => {
    if (shouldLog("agent_start")) logEvent("agent_start", event, ctx);
  });

  pi.on("agent_end", async (event, ctx) => {
    if (shouldLog("agent_end")) logEvent("agent_end", event, ctx);
  });

  pi.on("turn_start", async (event, ctx) => {
    if (shouldLog("turn_start")) logEvent("turn_start", event, ctx);
  });

  pi.on("turn_end", async (event, ctx) => {
    if (shouldLog("turn_end")) logEvent("turn_end", event, ctx);
  });

  pi.on("message_start", async (event, ctx) => {
    if (shouldLog("message_start")) logEvent("message_start", { message: event.message }, ctx);
  });

  pi.on("message_update", async (event, ctx) => {
    if (shouldLog("message_update")) logEvent("message_update", { message: event.message }, ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    if (shouldLog("message_end")) logEvent("message_end", { message: event.message }, ctx);
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    if (shouldLog("tool_execution_start")) logEvent("tool_execution_start", event, ctx);
  });

  pi.on("tool_execution_update", async (event, ctx) => {
    if (shouldLog("tool_execution_update")) logEvent("tool_execution_update", event, ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (shouldLog("tool_execution_end")) logEvent("tool_execution_end", event, ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    if (shouldLog("tool_call")) logEvent("tool_call", { toolName: event.toolName, toolCallId: event.toolCallId, input: event.input }, ctx);
  });

  pi.on("tool_result", async (event, ctx) => {
    if (shouldLog("tool_result")) logEvent("tool_result", { toolName: event.toolName, toolCallId: event.toolCallId, isError: event.isError, content: event.content, details: event.details }, ctx);
  });

  pi.on("context", async (event, ctx) => {
    if (shouldLog("context")) logEvent("context", { messageCount: event.messages.length }, ctx);
  });

  pi.on("before_provider_request", async (event, ctx) => {
    if (shouldLog("before_provider_request")) logEvent("before_provider_request", { payload: event.payload }, ctx);
  });

  pi.on("after_provider_response", async (event, ctx) => {
    if (shouldLog("after_provider_response")) logEvent("after_provider_response", { status: event.status, headers: event.headers }, ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    if (shouldLog("model_select")) logEvent("model_select", event, ctx);
  });

  // Commands to control the logger at runtime
  pi.registerCommand("event-log-on", {
    description: "Enable event stream logging",
    handler: async (_args, ctx) => {
      enabled = true;
      logStateChange("enabled", true, ctx);
      ctx.ui.notify("Event stream logging enabled", "info");
    },
  });

  pi.registerCommand("event-log-off", {
    description: "Disable event stream logging",
    handler: async (_args, ctx) => {
      enabled = false;
      logStateChange("enabled", false, ctx);
      ctx.ui.notify("Event stream logging disabled", "info");
    },
  });

  pi.registerCommand("event-log-toggle", {
    description: "Toggle event stream logging on/off",
    handler: async (_args, ctx) => {
      enabled = !enabled;
      logStateChange("enabled", enabled, ctx);
      ctx.ui.notify(`Event stream logging ${enabled ? "enabled" : "disabled"}`, "info");
    },
  });

  pi.registerCommand("event-log-inhibit", {
    description: "Inhibit a specific event type from being logged",
    handler: async (args, ctx) => {
      const eventName = args.trim();
      if (!eventName) {
        ctx.ui.notify("Usage: /event-log-inhibit <event-name>", "warning");
        return;
      }
      inhibitedEvents.add(eventName);
      logStateChange("inhibited", Array.from(inhibitedEvents), ctx);
      ctx.ui.notify(`Inhibited event: ${eventName}`, "info");
    },
  });

  pi.registerCommand("event-log-allow", {
    description: "Resume logging a specific event type",
    handler: async (args, ctx) => {
      const eventName = args.trim();
      if (!eventName) {
        ctx.ui.notify("Usage: /event-log-allow <event-name>", "warning");
        return;
      }
      inhibitedEvents.delete(eventName);
      logStateChange("inhibited", Array.from(inhibitedEvents), ctx);
      ctx.ui.notify(`Allowed event: ${eventName}`, "info");
    },
  });

  pi.registerCommand("event-log-status", {
    description: "Show event stream logger status",
    handler: async (_args, ctx) => {
      const inhibited = Array.from(inhibitedEvents);
      const status = enabled ? "enabled" : "disabled";
      const inhibitedStr = inhibited.length > 0 ? inhibited.join(", ") : "none";
      ctx.ui.notify(`Logging: ${status} | Inhibited: ${inhibitedStr}`, "info");
    },
  });
}
