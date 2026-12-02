---
name: whittle-claude
description: Run a Whittle pipeline with Claude Code's own subagents on the user's Claude plan, with no API keys. Use when the user asks to run a Whittle pipeline "with Claude", "on my subscription", "without API keys" or "Claude mode". For normal runs with the user's API keys, use the whittle skill instead.
---

# Run a Whittle pipeline with Claude

In this mode you carry out the pipeline yourself. Whittle only supplies the recipe; every model step is a subagent you start with the Agent tool, using the Claude model the plan names. Nothing is billed to API keys, and `run_pipeline` is not used.

## Steps

1. **Get the plan.** Call `plan_pipeline { name }`. If the user did not name a pipeline, call `list_pipelines` and pick the one whose description fits, or ask.
2. **Tell the user before starting**: the steps in one line each, the `swaps` (models replaced by a Claude model) and anything in `unsupported`. Long pipelines use a good share of the user's plan limits; for more than about 10 model steps, ask before going ahead.
3. **Input.** Use the user's input, or `default_input` if they gave none.
4. **Walk the steps in order.** Keep each step's output by its `id`. A step's input is the outputs of its `inputs`, joined in order, each under a heading with that step's label (a single input is passed as is; `start` outputs the pipeline input).
   - **model / assembler**: start a subagent with the Agent tool, `model` set to the step's `claude_model`. Its prompt is the step's `instructions` (if any), then the input. Ask it to reply with the result only. Its reply is the step output.
   - **orchestrator**: as a model step, but ask it to write one subtask per worker in its `next.out`, as a numbered list matching those workers in order. Give each worker its own subtask.
   - **worker**: workers that share an orchestrator are independent: start them **in parallel** (several Agent calls in one message), each with its subtask plus the step's `instructions`.
   - **condition**: test the input yourself (`contains`, `not-contains` or `equals` against `details.value`, case-insensitive) and follow `next.pass` or `next.fail`. Skip steps only reachable from the branch not taken.
   - **check**: apply `details.test` to the input. On pass, follow `next.pass`. On fail, go back to the step in `next.fail` and run it again with a note on what failed, at most `details.retries` times, then stop and report the failure.
   - **variable**: store `details.value` (with `{{name}}` filled from earlier variables, or the input when empty) under `details.variable`. `store_in` on any step means: also save that step's output under those names. Fill `{{name}}` in later instructions from stored variables.
   - **custom**: `template` fills `{{value}}` with the input; `math` applies the operation to the number in the input; `model` is a model step with the block's prompt; `search` and `fetch` use your own web search and fetch tools; `http` and `cost`: follow the note in `unsupported`, and never call an HTTP block without the user's agreement.
   - **output**: its input is the final result.
5. **Report** the final result, then one short line: steps run, subagents started, and swaps.

## Rules

- Subagents get only what their step needs, never the whole conversation or other steps' outputs.
- Steps with `details.web` may use web search; steps with `details.files` may use file tools only inside the user's current project, and only if the user agreed.
- If a subagent fails or refuses, stop and tell the user which step failed; do not invent its output.
- To change a pipeline, use the `whittle` skill's editing route (`get_pipeline` / `save_pipeline`).
