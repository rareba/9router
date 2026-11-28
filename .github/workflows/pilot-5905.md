---
on:
  workflow_dispatch:
permissions:
  contents: read
  issues: read
  pull-requests: read
runs-on: [self-hosted, linux, ARM64, 9router-linux]
timeout-minutes: 45
skills:
  - .github/skills/ultracave
  - .github/skills/ponytail
  - .github/skills/principle-prove-it-works
  - .github/skills/principle-test-behavior-not-implementation
engine:
  id: pi
  model: openai/build-hard
  model-provider: openai
  env:
    OPENAI_BASE_URL: http://host.docker.internal:18788/v1
    OPENAI_API_KEY: ${{ secrets.PILOT_9ROUTER_KEY }}
network:
  allowed:
    - defaults
    - node
    - host.docker.internal
tools:
  bash: [":*"]
safe-outputs:
  upload-artifact:
    max-uploads: 1
    allowed-paths: ["pilot-output/**"]
checkout:
  - repository: rareba/9router
    ref: codex/5905-aocr-repair-2
    path: upstream
    fetch-depth: 0
---

# Repair the 9router issue 5905 candidate

Work in the `upstream` checkout on the existing complete candidate for decolua/9router#5905. This is the first repair batch, not the whole task: preserve every existing issue behavior, and do not claim the issue complete. The full list of 26 AOCR findings is retained in `.github/pilot-5905-findings.json` in the workflow checkout; the other findings remain for later batches. Do not create a pull request.

Read and apply `ultracave` and `ponytail` in ultra mode. Read and apply `principle-prove-it-works` and `principle-test-behavior-not-implementation`. Add focused behavior tests for each accepted fix. In `verification.txt`, name each skill, explain its application, and record commands, results, and all unresolved findings. If `rg` is unavailable, use `git grep` or `grep`.

Investigate these AOCR findings against the actual source. Fix valid defects and explain any dismissal with evidence. The existing image downloader in `open-sse/translator/concerns/image.js` has byte and DNS checks, but `open-sse/utils/proxyFetch.js` replaces `options.dispatcher`; prove that the actual transport preserves address validation, including proxies and redirects. Do not relax TLS or disable security checks.

1. `open-sse/handlers/imageProviders/_base.js`: URL-backed binary responses download provider-supplied URLs with redirects enabled and no byte limit. A deadline does not bound memory use or restrict destinations. Use a bounded image downloader that enforces public destinations and validates redirects on the actual transport.
2. `src/sse/services/auth.js`: The new per-lock record replays raw upstream text to later callers. Field allowlisting does not sanitize `message`, and truncation does not redact credentials or request data. Persist a router-owned message or redact upstream text before saving it in either error field.
3. `src/sse/services/auth.js`: Select the lock that actually blocks the account. An expired model lock can hide an active account-wide lock during selection. If both are active, using the shorter model lock reports a retry before the account can serve requests. Use the later active expiry for both selection and retry metadata; test both overlaps.
4. `src/sse/services/auth.js`: Missing per-lock metadata falls back to another model’s error. An existing 429 lock with no saved details can return 401 after a different model fails auth on the same account. For image requests, return a generic retryable error when lock metadata is missing; don’t borrow the connection-wide message or status.
5. `src/sse/services/auth.js`: Retry reporting counts locked Codex Free accounts before the image handler can reject them. A Free account with an earlier cooldown can supply the retry time for a paid account that stays locked longer. Apply the adapter’s entitlement check to retry candidates. Keep accounts excluded after a failed attempt: they can serve the next request once their lock expires.
6. `src/sse/handlers/imageGeneration.js`: Quota resets over 30 minutes are reported as 30 minutes on account exhaustion: `markAccountUnavailable` caps the lock, then stores that expiry as `resets_at`. Clients retry before the upstream reset and combos can rank the wrong quota failure. Keep the upstream reset separate from the local cooldown; test a reset beyond the cap.

Produce the complete candidate patch against base `5ae63d22847e07042e235b40e1d926b65e509013`, including untracked tests, and a `verification.txt` under `pilot-output/`. Upload the directory with `upload_artifact`. Preserve all unrelated candidate changes.
