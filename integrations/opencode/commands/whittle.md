---
description: Find the right Whittle pipeline for a task and run it with safe limits
---
Use the whittle MCP tools for this request: $ARGUMENTS

1. Call `list_pipelines` and pick the pipeline whose description (or, without one, name and blocks) best fits the request; shape the input like its `example_input`. If none fits, say so and stop.
2. Call `validate_pipeline` on it. If a key is missing, tell me which environment variable to set and stop.
3. Run it with `run_pipeline`, using my request (or the relevant part of it) as the input, `max_model_calls` 20 (and `max_cost_usd` 1 only if the validation says `cost_limit_supported: true`) unless I asked for other limits, and `wait: true`.
4. If it is still running, check it with `get_run` until it finishes.
5. Give me the output, then one line with the pipeline used, cost and model calls. If it stopped on a limit, say which one and ask before re-running.
