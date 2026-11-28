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
post-steps:
  - name: Recover candidate patch
    if: always()
    shell: bash
    run: |
      set -euo pipefail
      mkdir -p pilot-recovery
      index_file=$(mktemp)
      trap 'rm -f "$index_file"' EXIT
      export GIT_INDEX_FILE="$index_file"
      git -C upstream read-tree HEAD
      git -C upstream add -u
      git -C upstream ls-files --others --exclude-standard -z -- open-sse src tests ':(exclude)**/node_modules' ':(exclude)**/node_modules/**' | xargs -0 -r git -C upstream add --
      git -C upstream diff --cached --binary 5ae63d22847e07042e235b40e1d926b65e509013 > pilot-recovery/candidate.patch
  - name: Upload candidate recovery
    if: always()
    uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
    with:
      name: candidate-recovery
      path: pilot-recovery/candidate.patch
      if-no-files-found: error
      retention-days: 3
---

# Repair image cancellation for issue 5905

Work in `upstream` on decolua/9router#5905 using the checked-out candidate. Preserve the complete candidate. Do not create a pull request. Read and apply `ultracave` and `ponytail` ultra, `principle-prove-it-works`, and `principle-test-behavior-not-implementation`.

Fix the remaining cancellation gap from AOCR finding 6: verify and propagate a caller abort through browser-backed image providers, including acquisition, navigation, readiness, retry delays, image polling and download where applicable. Test observable termination and resource cleanup, not merely a forwarded signal. Preserve existing regular-provider and security behavior. Focus on this finding and produce a tested increment; do not claim the other review findings or issue complete. Previous inspection identified potential gaps in ChatGPT Web pooled acquisition, Gemini setup, Muse navigation/input-image fetch, and UC/Veo retry waits. Trace actual callers before editing; avoid changing unrelated behavior.

Install root and tests dependencies at the start using npm with `--ignore-scripts --no-package-lock`, retaining sandbox proxy environment and TLS verification. Tests must use isolated DATA_DIR and local-only transports; no real provider calls or credentials. Run relevant behavior tests plus existing image transport suites. Write commands, results, unresolved cases and applied skills to `pilot-output/verification.txt`; export the full diff against base `5ae63d22847e07042e235b40e1d926b65e509013`, including new files, and upload `pilot-output/` with `upload_artifact`.

Upstream PR #5782 is open and changes quota reset to account locking; do not duplicate its work. Full issue acceptance and independent exact-head AOCR remain mandatory before an upstream draft.
