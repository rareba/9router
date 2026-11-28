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
    ref: codex/5905-batch2-review
    path: upstream
    fetch-depth: 0
---

# Repair issue 5905 and verify image transport

Work in `upstream` on the existing decolua/9router#5905 candidate. Preserve its full scope and existing changes. Do not create a pull request.

Read and apply `ultracave` and `ponytail` in ultra mode, plus `principle-prove-it-works` and `principle-test-behavior-not-implementation`. Verify observable behavior. If `rg` is absent, use `git grep` or `grep`.

First investigate and resolve the image-fetch regression: on the prior candidate, an independent run of `unit/codex-image-fetch.test.js` produced three 5-second timeouts; the same four tests pass on base 5ae63d22847e07042e235b40e1d926b65e509013. Previous Pi notes say fixtures stub global fetch while the hardened transport uses native transport. Determine whether behavior or fixture seams are wrong. Preserve real DNS pinning, redirect validation, TLS identity, proxy safety, byte limits and intended failure handling. Use deterministic local fixtures, assert real behavior, and do not simply skip, delete or weaken tests. Run the whole image-fetch suite and the unfiltered image-fetch-hardening suite, alongside previously passing focused suites.

Then examine the remaining AOCR findings in `.github/pilot-5905-findings.json`: 1, 2, 4, 6, 10, 11, 12, 15, 16, 17, 18, 19, 20 and 25. Address valid findings with behavior tests; explain any dismissal with specific evidence. Findings 3, 5, 7, 8, 9, 13, 14, 21, 22, 23, 24 and 26 still require independent exact-head review. Do not claim full issue completion or AOCR clearance. Upstream PR #5782 covers quota reset to account locking; avoid duplicating that claimed work while preserving issue scope.

Install dependencies as needed. Preserve HTTP_PROXY, HTTPS_PROXY, and NO_PROXY for network use; keep TLS verification enabled. Use isolated DATA_DIR for tests. Record commands, results, applied skills, dispositions and unresolved findings in `pilot-output/verification.txt`. Produce the full candidate diff against base `5ae63d22847e07042e235b40e1d926b65e509013`, including new files, and upload `pilot-output/` using `upload_artifact`.
