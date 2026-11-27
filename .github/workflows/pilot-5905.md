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
    - host.docker.internal
tools:
  bash: [":*"]
safe-outputs:
  upload-artifact:
    max-uploads: 1
    allowed-paths: ["pilot-output/**"]
checkout:
  - repository: decolua/9router
    path: upstream
    fetch-depth: 1
---
# Fix 9router issue 5905

Implement issue decolua/9router#5905 in the upstream checkout. The reporter describes Codex image generation problems: image arrays are silently dropped, usage is omitted from JSON, SSE and binary responses, quota reset metadata is missing, error codes are not machine-readable, requests lack a total deadline, unsupported models retry across accounts, and quota sharing needs documentation. Inspect the existing implementation and open PRs before choosing a coherent patch. Preserve upstream behavior and cover actual changes with focused regression tests. If a concern is already implemented or claimed by another PR, record that evidence and do not duplicate it. Inspect existing implementation and tests. Add focused regression tests and run them. Write a git diff patch and verification.txt into pilot-output/ and upload that directory using upload_artifact. Include focused tests. Do not create a pull request.

## Required skills and evidence

Before editing, read and apply the installed ultracave and ponytail skills in ultra mode.
Before submitting the patch, read and apply prove-it-works and test-behavior.
Run the relevant focused tests and exercise the changed behavior. Record exact commands,
results, and any unverified acceptance criteria in a verification.txt artifact alongside
the patch. Do not report success when a required check failed or could not run.
