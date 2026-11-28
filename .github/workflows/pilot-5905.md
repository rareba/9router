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
    ref: codex/5905-recovered-security
    path: upstream
    fetch-depth: 0
---

# Repair the issue 5905 candidate

Work in `upstream` on the existing candidate for decolua/9router#5905. This run repairs the observed failures, not the entire issue. Preserve all existing changes and do not create a pull request.

Read and apply `ultracave` and `ponytail` in ultra mode, plus `principle-prove-it-works` and `principle-test-behavior-not-implementation`. Use behavior-focused tests. The sandbox can access npm. If `rg` is absent, use `git grep` or `grep`.

The previous in-progress snapshot had 102 passing and four failing tests across seven focused suites. Re-run against the final recovered patch using a fresh isolated DATA_DIR; do not weaken observable behavior.

- `codex-image-api.test.js`: the bare alias cooldown test expected the shared Codex deadline to return 504 but observed 503.
- `image-fetch-hardening.test.js`: both proxy redirect cases observed the pinned numeric IP as the origin request host where the tests expect the original hostname. Keep the numeric CONNECT destination while preserving the origin Host and TLS identity; verify the real transport.
- `image-generation.test.js`: the Cloudflare URL input case returned failure. Determine whether the hardened transport requires updated test seams or whether application behavior regressed; preserve URL input support and transport security.

The remaining AOCR findings are in `.github/pilot-5905-findings.json` in the workflow checkout. The prior security batch did not resolve the entire review. All findings, full issue scope, tests, and independent exact-head AOCR remain required before any upstream PR.

Install dependencies if needed. Preserve the sandbox HTTP_PROXY, HTTPS_PROXY, and NO_PROXY environment variables; `env -i` without them breaks registry access. Keep TLS verification enabled. Run focused tests with an isolated DATA_DIR. Record actual commands, results, skill application and unresolved findings in `pilot-output/verification.txt`. Produce the complete candidate patch against base `5ae63d22847e07042e235b40e1d926b65e509013`, including any new files, and upload `pilot-output/` through `upload_artifact`.
