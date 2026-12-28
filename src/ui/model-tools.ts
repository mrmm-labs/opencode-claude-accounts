/** `quick_task` and `claude_child_model`: thin glue over models.ts and quick-task.ts. */
import { z } from "zod"

import { getConfig } from "../config.ts"
import {
  DEFAULT_QUICK_MODEL,
  isModel,
  isStepUp,
  MODELS,
  pinsFor,
  QUICK_KINDS,
  recordStep,
  STEP_UP_ACTION,
  type Step,
} from "../models.ts"
import {
  runQuickTask,
  type QuickContext,
  type QuickFetch,
} from "../quick-task.ts"

/** `askUser` is set only where the host is sure to prompt, whatever the rules allow. */
type StepContext = QuickContext & { askUser?: QuickContext["ask"] }

export async function modelTools(deps: {
  fetch: () => QuickFetch | undefined
  agents: () => Promise<string[]>
}) {
  const { tool } = await import("@opencode-ai/plugin")
  return {
    quick_task: tool({
      description:
        "Have a small model read one file or text and answer: summarise a log or web page, or write a commit message or PR description. The input does not enter your context, so use this instead of reading a large file just to summarise it.",
      args: {
        kind: z.enum(QUICK_KINDS),
        path: z.string().optional().describe("File to read. Or pass text."),
        text: z.string().optional().describe("Input text. Or pass path."),
        question: z.string().optional(),
        reason: z
          .string()
          .optional()
          .describe("Required for commit_message and pr_description: why."),
      },
      async execute(args, context) {
        const send = deps.fetch()
        if (!send) throw new Error("quick_task: no Claude account is loaded")
        return runQuickTask(
          send,
          args,
          context as unknown as QuickContext,
          getConfig().quickTaskModels[args.kind] ?? DEFAULT_QUICK_MODEL,
        )
      },
    }),
    claude_child_model: tool({
      description: `Set the model that subagents started by this session use, per agent. A cheaper model applies at once; a more expensive one asks the user, unless you name two failed checks. Models: ${MODELS.join(", ")}.`,
      args: {
        agent: z.string(),
        model: z.string(),
        reason: z.string(),
        failed_runs: z
          .array(z.string())
          .optional()
          .describe("Two references to runs whose checks failed."),
      },
      async execute(args, context) {
        const ctx = context as unknown as StepContext
        if (!isModel(args.model))
          throw new Error(`unknown model "${args.model}"; nothing changed`)
        if (!(await deps.agents()).includes(args.agent))
          throw new Error(`unknown agent "${args.agent}"; nothing changed`)
        const from = pinsFor(getConfig().agentModels, ctx.sessionID)[args.agent]
        const up = isStepUp(from, args.model)
        const runs = [
          ...new Set((args.failed_runs ?? []).map((r) => r.trim())),
        ].filter(Boolean)
        let how: Step["how"] = "alone"
        if (up && runs.length >= 2) how = "two failed checks"
        else if (up) {
          if (!ctx.askUser)
            throw new Error(
              "refused: this OpenCode version cannot be made to ask the user, so a more expensive model is not set here. The user can set it on the Models page.",
            )
          await ctx.askUser({
            // OpenCode 2 shows only the name of an action it does not know.
            permission: `${STEP_UP_ACTION}: ${args.agent} -> ${args.model}`,
            patterns: [`${args.agent} -> ${args.model}`],
            always: [],
            metadata: { from, to: args.model, reason: args.reason },
          })
          how = "user approved"
        }
        recordStep({
          at: new Date().toISOString(),
          session: ctx.sessionID,
          agent: args.agent,
          model: args.model,
          ...(from ? { from } : {}),
          up,
          how,
          reason: args.reason,
          ...(how === "two failed checks" ? { failedRuns: runs } : {}),
        })
        return `subagents of this session now run ${args.agent} on ${args.model} (${how})`
      },
    }),
  }
}
