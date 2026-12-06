# Whittle, explained

Whittle is a local, bring-your-own-keys pipeline studio for LLMs. This page is a short tour for people who have not used it: what it is for, how to build and run a small pipeline, how to leave one running overnight safely, how to share it, and how to call it from Claude Code.

## The problem

A single prompt to a single model is fine for quick questions. Real work usually has steps: look things up, write a draft, check it, tidy it. Doing that by hand means copying text between chat windows. Wiring it up in code means writing glue for every provider, plus retries, limits and logging.

Whittle sits in between:

- You draw the steps on a canvas, and each step can use a different model from a different provider.
- You run the pipeline from a normal chat box, so using it feels like talking to one assistant.
- Long runs happen on the server, under cost, call and time limits that the server enforces.
- The same pipeline can be shared as a file or a short code, and called by AI agents through MCP.

Everything runs on your machine (or your own mini PC). You add your own keys; there is no account, no middleman and no default provider.

## 1. Add a model

Start the app (`cd web && npm ci && npm run dev`, then open `http://localhost:3000/builder`) and open **Settings → + Add model**. Pick OpenRouter, OpenAI, DeepSeek, Anthropic, Google Gemini or any OpenAI-compatible endpoint, paste a key and choose a model from the provider's list. The key stays in your browser and is only sent with requests that need it.

Add two models if you like, for example a cheaper one for drafting and a stronger one for editing.

## 2. Build a pipeline: research, draft, check, polish

Open the **Pipelines** tab. A new pipeline starts as Start → Output. Add blocks from the library on the left and connect them by clicking an output port, then an input port.

![A Research brief pipeline: Start, Research, Draft, a Cites a source check, Polish and Output](./builder.png)

The example above has five steps:

1. **Research**: a Model block with the instruction "Search the web for recent, reliable sources on the topic. Return key facts with their URLs."
2. **Draft**: a Model block that writes a one-page brief from the research and cites every claim.
3. **Cites a source**: a Check block (a custom block, created once under **Custom blocks**) that tests whether the draft contains `http`. Its **pass** edge goes on; its **fail** edge loops back to Draft. Failed checks retry up to a limit (3 by default) and then stop the run with a clear error, so a loop cannot run forever.
4. **Polish**: a Model block on the second model that tightens the wording and adds a summary.
5. **Output**: the final result.

Select a block to edit it in the **Inspector**. Model blocks have a **Tools** section:

![The Research block selected, with Web research turned on in its Tools](./model-tools.png)

- **Web research** lets the model call `web_search` and `fetch_page` on its own. It works once a search service is set in Settings (a SearXNG address, or Brave Search with an API key).
- **Workspace files** lets it read and write files in one folder on the server.
- **Max model calls in block** caps the tool loop.

With no block selected, the Inspector shows **Pipeline details**: a one-line description and an example input. The description shows in the pipeline list, and agents use it to pick the right pipeline.

Pipelines autosave after a short pause. Only saved pipelines can run in chat.

## 3. Run it from chat

Open **Chat**, start a conversation and set **Run with** to your pipeline. Then type a topic, for example "Heat pumps for older homes: costs, savings and installation pitfalls".

![A chat conversation running through the Research brief pipeline](./chat.png)

The pipeline gets the recent conversation as input, and the reply appears like any other chat message. Under the reply, **Download as** turns it into PDF, DOCX, PPTX, XLSX, CSV, HTML, Markdown or a ZIP, generated in the browser. You can attach PDF, DOCX, TXT, Markdown and CSV files; their text is extracted locally before sending.

To talk to one model without a pipeline, choose **Direct model** instead.

## 4. Leave it running overnight, with limits

Pipeline chats run in the **background** by default: the server keeps going if you close the tab or reload, and the reply is waiting when you come back. Before you leave something running, set limits in **Settings → Background runs**:

![Run settings with a $2 cost limit, a 40 model-call limit and a 60-minute time limit](./settings-limits.png)

- **Run cost limit (USD)** stops the run once its cost reaches the amount. It needs provider-reported cost or per-token prices on each model; if a model reports neither, the run stops at its first call instead of spending blind.
- **Run model-call limit** stops the run before it makes more calls than this (up to 256).
- **Run time limit** stops it after this much wall-clock time.
- An optional **completion webhook** gets a short JSON summary when a run finishes (for example to a phone notification service), and a browser notification can fire too.

The server enforces these limits on every model call, including calls inside tool loops. A stopped run says which limit it reached.

The same page sets up **Web research**:

![Settings with the Web research section set to a SearXNG address](./settings-web-research.png)

Every run appears in the **Runs** tab with its status, duration, model calls, cost, error and output:

![The Runs tab with two completed runs and an empty Schedules section](./runs.png)

If the server restarts in the middle of a run, the run usually continues from its last completed block when the page reconnects, or when you click **Resume**. (A block that was mid-call runs again, so that one call may be billed twice.)

For work that should happen without you, the **Schedules** section runs a pipeline from the server's library daily, on weekdays or every few hours, with its own required limits. This is most useful on an always-on [mini PC](./mini-pc.md).

## 5. Share it

The pipeline list has several ways to share a pipeline. None of them include API keys.

Open the **⋯** menu on the open pipeline's row and choose **Share…**:

- **Download file** saves a `.whittle.json` file.
- **Copy as text** gives readable Markdown: the steps, instructions, wiring and models, plus a data block. Paste it into an email, a chat or a note.
- **Copy share code** gives a compact `WHITTLE1.…` code: the whole pipeline in one line. It is compressed, not encrypted, so anyone with it can read the prompts.

The recipient opens the **⋯** menu next to **+ New**, chooses **Import…**, and pastes the text or code (or chooses the file). The pipeline arrives as an unsaved draft, so they can see exactly what it does before saving it.

To move everything at once (pipelines, chats, models, custom blocks, settings), use **Settings → Workspace backup**.

## 6. Call it from Claude Code

Agents can find and run your pipelines through Whittle's MCP server. Install the Claude Code plugin:

```
/plugin marketplace add matthewzjm0/whittle
/plugin install whittle@whittle
```

Then make the pipeline visible to agents:

- **Local:** export it and save the `.whittle.json` file in `~/.whittle/pipelines` (or the folder in `WHITTLE_PIPELINES_DIR`).
- **On a mini PC:** choose **Publish to agents** from the pipeline's **⋯** menu, and connect Claude Code to `http://<mini-pc>:3000/mcp` with your access token, as described in the [mini PC guide](./mini-pc.md#5-connect-your-agent).

Start Claude Code from a shell that has your provider key (for example `OPENROUTER_API_KEY`) and ask in plain language:

> Write me a research brief on heat pumps for older homes.

Claude calls `list_pipelines`, reads the descriptions, picks **Research brief**, and starts it with `run_pipeline`. Unless you set lower limits, the run is capped at 50 model calls and 30 minutes. Claude then checks progress with `get_run` and returns the output. On a mini PC, the run also shows up in the web app's Runs tab. You can also hand Claude a shared pipeline text or share code; it saves the pipeline with `save_pipeline`, validates it and tells you what it does, without running it.

OpenCode works the same way through [`integrations/opencode`](../../integrations/opencode), and the headless `whittle run` command runs a pipeline from scripts. See [CLI and MCP server](./cli-and-mcp.md).

## Where to go next

- [User guide](../PIPELINE.md): every block, setting and limit
- [Run on a mini PC](./mini-pc.md)
- [CLI and MCP server](./cli-and-mcp.md)
- [Repository README](../../README.md)
