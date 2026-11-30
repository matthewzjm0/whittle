# Security policy

## Supported versions

Whittle is alpha software. Security fixes are made on the `main` branch and included in the next release. Only the latest release receives fixes; older releases, including the MIT-licensed v0.1.0 and v0.2.0, are not patched.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** (private vulnerability reporting / security advisories). Do not open a public issue, pull request or discussion for a security problem.

Include what you found, the affected version or commit, steps to reproduce, and the impact you expect. You should get an initial response within a few days. Once a fix is available, the advisory is published with credit to the reporter unless you prefer otherwise.

## Scope

Whittle is a **single-user local tool**, not a hosted multi-user service. Keep these design choices in mind when assessing an issue:

- **Credentials in browser storage.** Model API keys are saved unencrypted in the browser's local storage on the machine running the app. Anyone with access to that browser profile can read them. Leaking keys into exports, logs, URLs or requests to the wrong endpoint *is* in scope.
- **No authentication.** The server has no login or per-user isolation. Exposing it to an untrusted network is unsupported; issues that require doing so are out of scope unless they bypass a documented protection.
- **Loopback endpoints are opt-in.** `PIPELINE_ALLOW_LOOPBACK` is off by default. With it off, requests to loopback, private and otherwise unsafe addresses should be blocked; a bypass is in scope. With it on, the app is meant for a trusted machine only.
- **Agent `run_command` is opt-in and is not a sandbox.** With `PIPELINE_ALLOW_COMMANDS=true`, agent blocks can run shell commands with the server process's permissions. That a model can do anything the server process can do when this is enabled is expected behaviour. A way to run commands while it is disabled, or to escape the agent workspace folder with the file tools, is in scope.
- **Model output is untrusted.** Generated HTML is previewed in a sandboxed frame. Escaping that sandbox, or script injection through model output elsewhere in the UI, is in scope.
- **Third-party providers.** Vulnerabilities in model providers or upstream dependencies should be reported to those projects; tell us if Whittle needs to change because of one.
