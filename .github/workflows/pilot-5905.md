---
on:
  workflow_dispatch:
permissions:
  contents: read
  issues: read
  pull-requests: read
runs-on: [self-hosted, linux, ARM64, 9router-linux]
timeout-minutes: 45
engine:
  id: pi
  model: openai/build-medium
  model-provider: openai
  env:
    OPENAI_BASE_URL: http://host.docker.internal:18787/v1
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
    allowed-paths: ["pilot.patch"]
checkout:
  - repository: decolua/9router
    path: upstream
    fetch-depth: 1
---
# Fix 9router issue 5905

Read https://github.com/decolua/9router/issues/5905 and implement its reported problems in the upstream checkout. Inspect existing implementation and tests. Add focused regression tests and run them. Write a git diff patch to the workspace root as pilot.patch and upload it using upload_artifact. Include focused tests. Do not create a pull request.
