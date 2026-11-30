# Contributing to Whittle

Thanks for your interest in improving Whittle. This guide covers local setup, the checks every change must pass, and what to expect from a pull request.

## Development setup

The app lives in [`web/`](./web) (Next.js, TypeScript). You need Node.js 20.9 or newer and npm.

```bash
cd web
npm ci
npm run dev        # http://localhost:3000/builder
```

Optional settings are documented in [`web/.env.example`](./web/.env.example). Copy it to `web/.env.local` if you need to change them; never commit `.env` files.

Read [`web/ARCHITECTURE.md`](./web/ARCHITECTURE.md) before a non-trivial change. It maps where things live and lists the invariants below in more detail.

## Checks

Run these from `web/` before opening a pull request:

```bash
npm run typecheck      # TypeScript, no emit
npm run lint           # ESLint
npm run pipeline:test  # domain self-tests (Node)
npm run build          # production build
npm run test:browser   # Playwright end-to-end flows (needed for UI changes)
```

`npm run test:browser` builds nothing itself: it starts the production server (`npm start` on port 3197), so run `npm run build` first. It needs a Chromium for Playwright, either installed with `npx playwright install chromium` or an existing binary set through the `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` environment variable:

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chromium npm run test:browser
```

CI runs typecheck, lint, the self-tests and the build on every push and pull request.

If `next build` or `next dev` changes `web/next-env.d.ts`, do not commit that change unless your pull request is about it.

## Invariants

- **No credentials in storage, exports, logs or fixtures.** API keys live in client state and are sent only in the request that needs them. Never add them to local storage, workspace or pipeline exports, log output, error messages, or test fixtures. Tests use obviously fake values.
- **Keep `web/lib/pipeline/index.ts` browser-safe.** Server-only code (networking, file system, child processes) is imported directly from its module (for example `lib/pipeline/provider.ts`) by server-side code, never re-exported through `index.ts`.
- **Keep the request boundary.** Pipeline and model requests go through the same-origin, bounded validation in `lib/pipeline/http.ts` and `lib/pipeline/validation.ts`. The browser does not call providers directly.
- **Chat runs saved pipelines only.** Do not silently run an unsaved editor graph.
- **Storage compatibility.** The workspace storage key and migrations in `components/pipeline/studio-state.ts` are compatibility-sensitive; existing workspaces must keep loading.

## Pull requests

- Keep each pull request focused on one change. Do not mix refactors with behaviour changes.
- Add or update self-tests (`web/scripts/*-selftest.ts`) for domain logic and a Playwright test (`web/tests/browser/`) for user-visible behaviour.
- Update the docs (`web/README.md`, `web/PIPELINE.md`, `web/ARCHITECTURE.md`) when behaviour, settings or file layout change.
- Describe what changed, why, and how you tested it. Include a screenshot for visible UI changes.
- All checks above must pass.

## Reporting security issues

Do not open a public issue for a vulnerability. Follow [`SECURITY.md`](./SECURITY.md).

## Licence

Whittle is licensed under the [Apache License 2.0](./LICENSE). By submitting a contribution you agree that it is licensed under the Apache License 2.0, as described in section 5 of the licence, and that you have the right to submit it.
