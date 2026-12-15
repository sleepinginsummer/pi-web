import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import {
  describeBackgroundCommand,
  getBackgroundCommand,
  listBackgroundCommands,
  MAX_CHECK_IN_SECONDS,
  MIN_CHECK_IN_SECONDS,
  readBackgroundCommandOutput,
  startBackgroundCommand,
  stopBackgroundCommand,
  containsSecretRefs,
  type BackgroundSecretRuntime,
} from "./background-commands";
import type { ProjectShellSettings } from "./project-command-env";

export const HOST_BACKGROUND_COMMAND_EXTENSION_NAME = "pi-web-background-commands";
export const BACKGROUND_COMMAND_TOOL_NAMES = ["bash_background", "bash_background_output", "bash_background_stop"] as const;

/**
 * Per-session pi.events protocol shared with pi-secret-vault's consumer module.
 * The capability query carries only a session id and a synchronous accept
 * callback (no vault data); the runtime request carries the command template
 * (refs intact) and receives non-serializable closures from the vault.
 */
export const BACKGROUND_SECRET_CAPABILITY_EVENT = "pi-secret:background-capability-v1";
export const BACKGROUND_SECRET_RUNTIME_EVENT = "pi-secret:background-runtime-v1";
const SECRET_PROTOCOL_VERSION = 1;

interface EventBusLike {
  emit?: (channel: string, data: unknown) => void;
  on?: (channel: string, handler: (data: unknown) => void) => unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function eventBusOf(pi: unknown): EventBusLike | undefined {
  const candidate = (pi as { events?: unknown } | undefined)?.events;
  return candidate && typeof candidate === "object" ? candidate as EventBusLike : undefined;
}

function isSecretRuntime(value: unknown): value is BackgroundSecretRuntime {
  return isRecord(value) && typeof value.expand === "function" && typeof value.scrub === "function";
}

function requestSecretRuntime(
  events: EventBusLike | undefined,
  sessionId: string,
  command: string,
): BackgroundSecretRuntime | undefined {
  if (!events || typeof events.emit !== "function" || !sessionId) return undefined;
  let runtime: BackgroundSecretRuntime | undefined;
  let accepted = false;
  try {
    events.emit(BACKGROUND_SECRET_RUNTIME_EVENT, {
      sessionId,
      command,
      accept(candidate: unknown): void {
        if (accepted || !isSecretRuntime(candidate)) return;
        accepted = true;
        runtime = candidate;
      },
    });
  } catch {
    return undefined;
  }
  return runtime;
}

/** Running a command is a shell capability: it follows the session's bash tool, like server_start. */
const SHELL_TOOL_NAMES = ["bash", "powershell"];

function text(content: string, isError = false) {
  return {
    content: [{ type: "text" as const, text: content }],
    details: undefined,
    ...(isError ? { isError: true } : {}),
  };
}

export function createBackgroundCommandExtension(options: {
  cwd: string;
  isEnabled: () => boolean;
  shell?: ProjectShellSettings;
}): InlineExtension {
  return {
    name: HOST_BACKGROUND_COMMAND_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      // Off in Settings › General: no tools and no prompt text. A reload applies a change.
      if (!options.isEnabled()) return;
      const events = eventBusOf(pi);
      let knownSessionId: string | undefined;
      if (typeof pi.on === "function") {
        pi.on("session_start", (_event, ctx) => {
          try {
            const id = ctx?.sessionManager?.getSessionId?.();
            if (typeof id === "string" && id.length > 0) knownSessionId = id;
          } catch {
            // A host without a readable session id can still answer capability queries
            // on its per-session event bus.
          }
        });
      }
      if (events && typeof events.on === "function") {
        try {
          events.on(BACKGROUND_SECRET_CAPABILITY_EVENT, (data: unknown) => {
            try {
              if (!isRecord(data)) return;
              if (typeof data.sessionId !== "string" || typeof data.accept !== "function") return;
              if (knownSessionId !== undefined && data.sessionId !== knownSessionId) return;
              data.accept({ version: SECRET_PROTOCOL_VERSION });
            } catch {
              // Malformed queries are ignored; the vault sees no response and fails closed.
            }
          });
        } catch {
          // No event bus support: refs in background commands are rejected at execute.
        }
      }
      const shellActive = () => pi.getActiveTools().some((name) => SHELL_TOOL_NAMES.includes(name));
      const unavailable = () => !options.isEnabled()
        ? text("Background commands are turned off in pi-web Settings › General.", true)
        : !shellActive()
          ? text("Background commands need the bash tool, which is not active in this session.", true)
          : undefined;
      const own = (id: string, sessionId: string) => {
        const command = getBackgroundCommand(id);
        return command?.sessionId === sessionId ? command : undefined;
      };

      pi.registerTool(defineTool({
        name: "bash_background",
        label: "Run in background",
        description: `Run a shell command in the background and get woken when it finishes. The tool returns at once with an id; pi-web owns the process, so your turn can end (or you can keep working) and the page can close. When the command exits, this session receives its exit code and last lines of output as a new message. Use it for slow, finite work whose result you need: test suites, builds, installs, migrations, long scripts. For servers that keep running, use server_start instead.

Optional check_in_seconds (at least ${MIN_CHECK_IN_SECONDS}, at most ${MAX_CHECK_IN_SECONDS}) also wakes you at that interval while the command is still running, with its latest output, so a hung command does not go unnoticed.

delivery decides how the result reaches you if you are busy at that moment: "auto" (default) interrupts after your current tool calls when the command failed and waits until you finish your current work when it succeeded; "steer" always interrupts; "followUp" always waits. An idle session starts a new turn either way.

pi-web keeps only the latest 256 KB of output in memory, and loses it when pi-web restarts. To keep the full output, write it to a file in the command and keep the real exit code:
  set -o pipefail; npm test 2>&1 | tee /tmp/unit-tests.log
To be woken when a line appears instead of when a process exits, run a second command that exits on the first match; the first one keeps running:
  tail -n +1 -F /tmp/server.log | grep -m1 -E 'ready|listening|error'`,
        promptSnippet: "Run a slow shell command in the background and get woken when it exits",
        promptGuidelines: [
          "For commands that take more than a minute or two (full test suites, builds, installs), use bash_background instead of bash, then end your turn or continue with independent work; you will be woken with the result.",
          "Do not poll bash_background_output in a loop or sleep while waiting; the exit message arrives on its own.",
          "Set check_in_seconds for commands that might hang.",
          "When the full output or a specific line matters, write the output to a file with tee (after set -o pipefail), or wait for the line with a second bash_background running tail -F | grep -m1.",
        ],
        parameters: Type.Object({
          command: Type.String({ description: "The shell command, run like the bash tool in the project directory." }),
          label: Type.Optional(Type.String({ description: "Short name shown in pi-web's list, e.g. \"unit tests\"." })),
          check_in_seconds: Type.Optional(Type.Number({ description: `Also wake this session at this interval while the command runs (at least ${MIN_CHECK_IN_SECONDS}, at most ${MAX_CHECK_IN_SECONDS}).` })),
          delivery: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("followUp"), Type.Literal("steer")], {
            description: '"auto" (default): steer on failure, followUp on success.',
          })),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const blocked = unavailable();
          if (blocked) return blocked;
          try {
            let secretRuntime: BackgroundSecretRuntime | undefined;
            if (containsSecretRefs(params.command)) {
              const sessionId = ctx.sessionManager.getSessionId();
              if (typeof sessionId === "string" && sessionId.length > 0) knownSessionId = sessionId;
              secretRuntime = requestSecretRuntime(events, sessionId, params.command);
              if (!secretRuntime) {
                return text(
                  "pi-secret: this command contains {{sec:…}} references, but this session's pi-secret extension did not provide background expansion (it may be disabled, old, or not loaded). Refusing to run the literal template; run the command with the bash tool instead.",
                  true,
                );
              }
            }
            const command = startBackgroundCommand({
              sessionId: ctx.sessionManager.getSessionId(),
              cwd: options.cwd,
              command: params.command,
              label: params.label,
              checkInSeconds: params.check_in_seconds,
              delivery: params.delivery,
              shell: options.shell,
              ...(secretRuntime ? { secretRuntime } : {}),
            });
            return text(`Started in the background: [${command.id}]${command.label ? ` "${command.label}"` : ""}. You will be woken when it exits${command.checkInSeconds ? ` and every ${command.checkInSeconds}s while it runs` : ""}. Do not wait or poll for it.`);
          } catch (error) {
            return text(error instanceof Error ? error.message : String(error), true);
          }
        },
      }));

      pi.registerTool(defineTool({
        name: "bash_background_output",
        label: "Background output",
        description: "Read a background command's status and recent output. Without an id, list this session's background commands.",
        promptSnippet: "Read a background command's output, or list them",
        parameters: Type.Object({
          id: Type.Optional(Type.String({ description: "Command id from bash_background." })),
          lines: Type.Optional(Type.Number({ description: "How many of the latest lines to return (default 100, max 2000)." })),
          search: Type.Optional(Type.String({ description: "Only lines containing this text (case-insensitive)." })),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const sessionId = ctx.sessionManager.getSessionId();
          if (!params.id) {
            const commands = listBackgroundCommands({ sessionId });
            return text(commands.length ? commands.map((command) => describeBackgroundCommand(command)).join("\n\n") : "This session has no background commands.");
          }
          const command = own(params.id, sessionId);
          if (!command) return text(`No background command ${params.id} in this session.`, true);
          const output = readBackgroundCommandOutput(command.id, { lines: params.lines, search: params.search }) ?? [];
          return text(`${describeBackgroundCommand(command)}\n\n${output.length ? output.join("\n") : "(no matching output)"}`);
        },
      }));

      pi.registerTool(defineTool({
        name: "bash_background_stop",
        label: "Stop background command",
        description: "Stop a background command and its child processes. You are not woken for a command you stop yourself.",
        promptSnippet: "Stop a background command",
        parameters: Type.Object({
          id: Type.String({ description: "Command id from bash_background." }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          if (!own(params.id, ctx.sessionManager.getSessionId())) return text(`No background command ${params.id} in this session.`, true);
          const command = stopBackgroundCommand(params.id, "agent");
          return text(command ? `Stopping [${command.id}].` : `No background command ${params.id}.`);
        },
      }));
    },
  };
}
