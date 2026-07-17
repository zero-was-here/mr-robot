import { WORKSPACE_ROOT } from "./workspace.js";

const VALID_PLAN_STATUSES = new Set(["pending", "in_progress", "completed"]);

export function getTaskToolInfos() {
  return [
    {
      name: "update_plan",
      description:
        "Create or update the short execution plan for a non-trivial task. Keep at most one step in_progress and update it as work advances.",
      inputSchema: {
        type: "object",
        properties: {
          explanation: { type: "string" },
          plan: {
            type: "array",
            items: {
              type: "object",
              properties: {
                step: { type: "string" },
                status: { type: "string" }
              },
              required: ["step", "status"]
            }
          }
        },
        required: ["plan"]
      },
      handler: updatePlan
    },
    {
      name: "complete_task",
      description:
        "Mark an action task complete only after the requested work and practical verification are finished. Include concrete evidence and any honest remaining limitations.",
      inputSchema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          evidence: {
            type: "array",
            items: { type: "string" }
          },
          remaining: {
            type: "array",
            items: { type: "string" }
          }
        },
        required: ["summary", "evidence"]
      },
      handler: completeTask
    }
  ];
}

async function updatePlan(input = {}) {
  const sourcePlan = Array.isArray(input.plan)
    ? input.plan
    : Array.isArray(input.steps)
      ? input.steps
      : [];
  const plan = sourcePlan.length
    ? sourcePlan
        .map((item) => ({
          step: cleanStep(item),
          status: normalizePlanStatus(item?.status)
        }))
        .filter((item) => item.step)
    : [];

  if (!plan.length || plan.length > 12) {
    return failed("update_plan", "plan must contain between 1 and 12 steps");
  }

  if (plan.some((item) => !VALID_PLAN_STATUSES.has(item.status))) {
    return failed(
      "update_plan",
      "each plan status must be pending, in_progress, or completed"
    );
  }

  if (plan.filter((item) => item.status === "in_progress").length > 1) {
    return failed("update_plan", "only one plan step may be in_progress");
  }

  const explanation = typeof input.explanation === "string"
    ? input.explanation.trim()
    : "";

  return {
    ok: true,
    blocked: false,
    tool: "update_plan",
    cwd: WORKSPACE_ROOT,
    plan,
    output: [
      explanation ? `plan: ${explanation}` : "plan updated",
      ...plan.map((item, index) => `${index + 1}. [${item.status}] ${item.step}`)
    ].join("\n")
  };
}

function cleanStep(item) {
  for (const value of [item?.step, item?.task, item?.description, item?.title]) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return "";
}

function normalizePlanStatus(value) {
  const normalized = String(value || "pending")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const aliases = {
    active: "in_progress",
    current: "in_progress",
    doing: "in_progress",
    working: "in_progress",
    todo: "pending",
    queued: "pending",
    not_started: "pending",
    done: "completed",
    complete: "completed",
    finished: "completed",
    verified: "completed"
  };
  return aliases[normalized] || normalized;
}

async function completeTask(input = {}) {
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  const evidence = cleanStringArray(input.evidence, 16);
  const remaining = cleanStringArray(input.remaining, 10);

  if (!summary) {
    return failed("complete_task", "summary is required");
  }

  if (!evidence.length) {
    return failed(
      "complete_task",
      "at least one concrete result or verification item is required"
    );
  }

  return {
    ok: true,
    blocked: false,
    tool: "complete_task",
    cwd: WORKSPACE_ROOT,
    completion: {
      summary,
      evidence,
      remaining
    },
    output: "completion evidence accepted for supervisor review"
  };
}

function cleanStringArray(value, limit) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item) => typeof item === "string" && item.trim())
    .slice(0, limit)
    .map((item) => item.trim());
}

function failed(tool, output) {
  return {
    ok: false,
    blocked: false,
    tool,
    cwd: WORKSPACE_ROOT,
    output
  };
}
