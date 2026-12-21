# Instructions for agents

These apply to everyone working in this repository, including cloud sessions. Read all of it before you start.

## Branches and PRs

- **`main` is the source of truth.** Create a new branch from an up-to-date `main` and open a PR against `main`. Do not
  push directly to `main`.
- One PR does one thing. Describe in the PR what changed, why, and how it was tested.
- CI must be green: `typecheck`, `test`, `build` and `image` (builds the Dockerfile). Run
  `npm run typecheck && npm test` before you push.
- The maintainer merges. Do not merge yourself.

## What happens after merge

- CI publishes the image to `ghcr.io/<owner>/<repo>` with the tags `main` and `sha-<short commit>`.
- Deployments are not updated automatically from this repository. They pin an image digest and are rolled out
  separately.
- Assume the server can be reachable from the internet (HTTP mode behind a tunnel). Write the code accordingly.

## Security

- **The network guard** (`src/kb/netGuard.ts`, `src/kb/fetchDocument.ts`) and **the HTTP layer** (`src/httpServer.ts`):
  changes here must be called out separately in the PR, and the tests (`test/netGuard.test.ts`, `test/httpServer.test.ts`)
  must cover them. The maintainer reads these files before every rollout. The network guard is the main protection
  against calls to local services. The Docker network is only an extra layer.
- **Dockerfile:** keep the hardening. The image must run as non-root and work with a read-only root filesystem. Only
  write to `KB_DATA_DIR` and `/tmp`. `HEALTHCHECK` targets `/healthz`. No secrets or data in the image.
- **Secrets:** new keys go in `FILE_SECRETS` in `src/config.ts`, so they can be read with `<NAME>_FILE`.
  Never log values, not even in error messages.
- **Sources:** legal sources only. Do not get around paywalls, logins, bot checks or DRM, and do not use shadow
  libraries.
- **Database schema:** migrations must run on their own at startup and be tested. Rolling back a schema means data
  written afterwards is lost. Say clearly in the PR when a change migrates the schema.

## Conventions

- English in code, comments, tool descriptions, error messages, documentation, commit messages and PRs. Norwegian is
  only kept where it is data or behaviour: Norwegian stop words in `src/kb/search.ts`, Norwegian watermark phrases in
  `src/parsers/epub.ts`, and synthetic Norwegian test content used to test multilingual search.
- Update the README when you add tools or environment variables, or change behaviour.
- Never commit `.env`, `data/`, imported documents or personal information (host names, IP addresses, email
  addresses, paths from a real machine). Use example values such as `myserver.example.ts.net` in tests and docs.
