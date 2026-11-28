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
    ref: codex/5905-batch3-review
    path: upstream
    fetch-depth: 0
---

# Complete issue 5905 review findings

Work in `upstream` on decolua/9router#5905. Preserve its full scope and existing changes. Do not create a pull request. Read and apply `ultracave` and `ponytail` in ultra mode, plus `principle-prove-it-works` and `principle-test-behavior-not-implementation`.

The prior Pi run addressed multiple findings and repaired image-fetch fixtures. Independent testing passed all 132 tests in the five Codex image and transport suites. An independent comparison of the 12 token refresh, combo and SQLite test failures found the same 12 failures on the unchanged base. Some token refresh tests make real network calls because the mock does not intercept the transport: DO NOT run these tests without first blocking network or providing a verified local-only transport fixture. Do not weaken tests or security to hide failures.

Investigate findings 12, 15, 16, 17, 18, and 19 in `.github/pilot-5905-findings.json` against the current candidate, especially distinct provider reset versus capped local expiry, overlapping locks, eligibility, selection and cross-model error isolation. Fix each valid defect with behavior tests; explain any dismissals with precise code and test evidence. Verify cancellation through browser executors as well as regular providers (finding 6). Other previous dispositions, full scope and exact-head independent AOCR remain unverified. Do not claim completion or open a PR. Avoid duplicating upstream PR #5782's reset-to-lock work, while retaining the issue's required behavior.

Use isolated DATA_DIR and deterministic local-only tests; no real provider network calls or provider credentials. Keep TLS verification and proxy/network security. Record commands, results, skill usage, each finding disposition and unresolved work in `pilot-output/verification.txt`. Produce the full diff against base `5ae63d22847e07042e235b40e1d926b65e509013`, including new files, and upload `pilot-output/` using `upload_artifact`.
