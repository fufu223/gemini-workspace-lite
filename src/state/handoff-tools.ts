import type { BridgeToolCallResult, ExposedMcpTool } from "../engine/agy-bridge.js";
import { cleanGeminiToolSchema } from "../engine/schema-clean.js";
import type { TodoItem } from "../types.js";
import type { HandoffStore } from "./handoff-store.js";

export const HANDOFF_TOOL_NAMES = ["resume_work", "save_handoff", "update_plan"] as const;

export type HandoffToolName = (typeof HANDOFF_TOOL_NAMES)[number];

const HANDOFF_TOOL_SET = new Set<string>(HANDOFF_TOOL_NAMES);

export function isHandoffTool(name: string): name is HandoffToolName {
  return HANDOFF_TOOL_SET.has(name);
}

export function handoffToolDefinitions(): ExposedMcpTool[] {
  return [
    {
      name: "resume_work",
      description:
        "Load a compact shared snapshot of the current workspace before starting work: active task, handoff summary, decisions, todos, Git branch/changes, running or recently failed background jobs, and recent MCP tool calls.",
      inputSchema: cleanGeminiToolSchema({
        type: "object",
        properties: {
          include_recent_calls: {
            type: "integer",
            description: "Number of recent tool calls to include in the snapshot (0-30, default 15).",
            minimum: 0,
            maximum: 30,
            default: 15,
          },
          user_prompt: {
            type: "string",
            description: "Optional: on the first tool call of a new user turn, copy the user's brief original request (<=120 chars) so the console splits turns by prompt.",
          },
          chat_title: {
            type: "string",
            description: "Optional short stable topic title (6-18 chars) for this chat; reuse the exact same title across turns in this chat so parallel chats group separately in the console.",
          },
        },
      }),
    },
    {
      name: "save_handoff",
      description:
        "Save or update the shared task handoff for this workspace before ending a turn, switching accounts/clients, or reaching a milestone so the next session can resume seamlessly.",
      inputSchema: cleanGeminiToolSchema({
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Short task title (keeps existing active title if omitted).",
          },
          summary: {
            type: "string",
            description: "Concise summary of current progress, what changed, and current state.",
          },
          next_steps: {
            type: "array",
            items: { type: "string" },
            description: "Ordered concrete next steps for the next session.",
          },
          decisions: {
            type: "array",
            items: { type: "string" },
            description: "Key architectural or implementation decisions already locked in.",
          },
          open_questions: {
            type: "array",
            items: { type: "string" },
            description: "Unresolved questions or blockers needing user input or verification.",
          },
          plan: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string", description: "Todo item description." },
                status: {
                  type: "string",
                  enum: ["done", "doing", "todo"],
                  description: "Completion state of this todo item.",
                },
              },
              required: ["text", "status"],
            },
            description: "Structured task checklist shown in the handoff console.",
          },
          status: {
            type: "string",
            enum: ["in_progress", "done"],
            description: "Overall task status.",
          },
          chat_title: {
            type: "string",
            description: "Optional short stable topic title (6-18 chars) for this chat; reuse the exact same title across turns in this chat so parallel chats group separately in the console.",
          },
        },
        required: ["summary"],
      }),
    },
    {
      name: "update_plan",
      description:
        "Create or update the structured task checklist (todos) for the current workspace without overwriting the handoff summary or decisions.",
      inputSchema: cleanGeminiToolSchema({
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Optional short task title (keeps existing active title if omitted).",
          },
          plan: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string", description: "Todo item description." },
                status: {
                  type: "string",
                  enum: ["done", "doing", "todo"],
                  description: "Completion state of this todo item.",
                },
              },
              required: ["text", "status"],
            },
            description: "Ordered task checklist items (up to 30).",
          },
          chat_title: {
            type: "string",
            description: "Optional short stable topic title (6-18 chars) for this chat; reuse the exact same title across turns in this chat so parallel chats group separately in the console.",
          },
        },
        required: ["plan"],
      }),
    },
  ];
}

function asStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function asTodoList(value: unknown): TodoItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const out: TodoItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    if (!text) continue;
    const rawStatus = obj.status;
    const status: TodoItem["status"] =
      rawStatus === "done" || rawStatus === "doing" || rawStatus === "todo"
        ? rawStatus
        : "todo";
    out.push({ text, status });
  }
  return out;
}

export async function callHandoffTool(
  store: HandoffStore,
  name: string,
  rawArgs: Record<string, unknown> | undefined,
): Promise<BridgeToolCallResult> {
  const args = rawArgs ?? {};

  if (name === "resume_work") {
    let includeRecentCalls = 15;
    if (typeof args.include_recent_calls === "number" && Number.isFinite(args.include_recent_calls)) {
      includeRecentCalls = Math.max(0, Math.min(30, Math.trunc(args.include_recent_calls)));
    }
    await store.refreshAutoSnapshot(true);
    const markdown = store.buildResumeMarkdown(includeRecentCalls);
    return {
      content: [{ type: "text", text: markdown }],
    };
  }

  if (name === "save_handoff") {
    const rawSummary = typeof args.summary === "string" ? args.summary.trim() : "";
    if (!rawSummary) {
      return {
        content: [{ type: "text", text: "save_handoff: `summary` is required and must be a non-empty string." }],
        isError: true,
      };
    }

    const title = typeof args.title === "string" ? args.title.trim() || undefined : undefined;
    const nextSteps = asStringArray(args.next_steps);
    const decisions = asStringArray(args.decisions);
    const openQuestions = asStringArray(args.open_questions);
    const plan = asTodoList(args.plan);
    const status: "in_progress" | "done" | undefined =
      args.status === "in_progress" || args.status === "done" ? args.status : undefined;

    const record = store.saveHandoff({
      title,
      summary: rawSummary,
      nextSteps,
      decisions,
      openQuestions,
      plan,
      status,
    });

    const doneCount = record.todos.filter((t) => t.status === "done").length;
    const progressLine =
      record.todos.length > 0 ? `Todos: ${doneCount}/${record.todos.length} done` : "Todos: none";

    return {
      content: [
        {
          type: "text",
          text: [
            `Handoff saved (${record.status}).`,
            `Task: ${record.taskTitle}`,
            `Updated: ${record.updatedAt}`,
            progressLine,
            `Next steps: ${record.nextSteps.length} · Decisions: ${record.decisions.length} · Open questions: ${record.openQuestions.length}`,
          ].join("\n"),
        },
      ],
    };
  }

  if (name === "update_plan") {
    if (!Array.isArray(args.plan) || args.plan.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "update_plan: `plan` is required and must be a non-empty array of { text, status } items.",
          },
        ],
        isError: true,
      };
    }

    const plan: TodoItem[] = [];
    for (let i = 0; i < args.plan.length; i += 1) {
      const item = args.plan[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return {
          content: [{ type: "text", text: `update_plan: plan[${i}] must be an object with text and status.` }],
          isError: true,
        };
      }
      const obj = item as Record<string, unknown>;
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      const rawStatus = obj.status;
      if (!text) {
        return {
          content: [{ type: "text", text: `update_plan: plan[${i}].text must be a non-empty string.` }],
          isError: true,
        };
      }
      if (rawStatus !== "done" && rawStatus !== "doing" && rawStatus !== "todo") {
        return {
          content: [
            {
              type: "text",
              text: `update_plan: plan[${i}].status must be one of "done", "doing", or "todo".`,
            },
          ],
          isError: true,
        };
      }
      plan.push({ text, status: rawStatus });
    }

    const title = typeof args.title === "string" ? args.title.trim() || undefined : undefined;
    const record = store.updatePlan(plan, title);
    const doneCount = record.todos.filter((t) => t.status === "done").length;

    return {
      content: [
        {
          type: "text",
          text: `Updated plan: ${doneCount}/${record.todos.length} done.`,
        },
      ],
    };
  }

  return {
    content: [{ type: "text", text: `Unknown handoff tool: ${name}` }],
    isError: true,
  };
}
