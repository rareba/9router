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
    ref: codex/5905-tested-candidate
    path: upstream
    fetch-depth: 0
---

# Repair AOCR findings for issue 5905

Work in `upstream` on the existing candidate for decolua/9router#5905. Preserve all existing changes and do not create a pull request. The issue and previous review remain incomplete.

Read and apply `ultracave` and `ponytail` in ultra mode, plus `principle-prove-it-works` and `principle-test-behavior-not-implementation`. Verify observable behavior with focused tests. If `rg` is absent, use `git grep` or `grep`.

# Remaining AOCR feedback for the next repair batch

These findings are unverified. Investigate each against the final candidate. Add observable behavior tests for valid defects. Preserve the remaining finding list and full issue scope. Do not open a PR.

5. `open-sse/utils/error.js` (medium): For a Codex quota error with a valid reset but no `error.message`, the executor uses the entire upstream body as `parsed.message`. This publishes top-level provider metadata that the previous path kept out of the response. Use the default 429 message when quota parsing falls back to the raw body; preserve reset fields.
7. `open-sse/handlers/imageGenerationCore.js` (medium): A Codex `usage_limit_reached` event inside HTTP 200 loses its reset and becomes a generic 502. Buffered requests take the wrong cooldown; live SSE does not record quota exhaustion at all. Share quota classification with the HTTP 429 path, preserving the reset and recording it even after SSE commits.
8. `open-sse/handlers/imageProviders/codex.js` (medium): A hosted Codex HTTP 400 with the known unsupported-host message and a generic code such as `invalid_request_error` no longer retries `gpt-5.6-terra`. The prior message match handled this; the current result can instead trigger a 30-minute model lock. Keep the message fallback for generic validation codes on HTTP 400, without overriding quota codes.
9. `open-sse/handlers/imageGenerationCore.js` (medium): If the fallback-host fetch fails at transport level, this returns the first host's unsupported-model error. The handler then skips account fallback, even when another account could generate the image. Return the transport failure as 502 instead.
13. `src/sse/handlers/imageGeneration.js` (medium): Deferred Codex combo SSE now sends request-scoped failures such as `invalid_request_error` / `invalid_value` through account handling as 502. One malformed image request can rotate and cool down every healthy account. Classify these as request errors before marking accounts unavailable; still let the combo try its next model.
14. `open-sse/handlers/imageGenerationCore.js` (medium): The unsupported-model bypass ignores HTTP status. A 429 with legacy unsupported-model wording but no structured code gets `model_not_supported` synthesized, then skips quota locking and account rotation. Restrict text inference to HTTP 400/model errors; add a 429 regression without a machine code.
21. `open-sse/utils/error.js` (medium): Codex accepts fractional seconds for quota resets, but a value such as `resets_in_seconds: 90.1234` produces fractional epoch milliseconds and gets discarded here. The account then uses generic backoff, potentially retrying after 2 seconds instead of 91. Round up to milliseconds before checking the safe-integer bound. Cover the fractional reset in the quota test.
22. `src/sse/services/auth.js` (medium): Use structured quota codes when choosing cooldowns. A Codex image 429 with `code: "rate_limit_exceeded"`, no reset timestamp, and the full unsupported-model message still hits the text rule first. That locks the account for 30 minutes instead of using 429 backoff. Classify recognized quota codes before text rules. Assert the persisted expiry; successful account rotation alone misses this.
23. `src/sse/handlers/imageGeneration.js` (medium): `model_not_found` can mean the selected account lacks access, not that the model is globally invalid. This exits before trying another account, regressing requests where the first Codex account rejects the model but a second supports it. Keep account fallback for entitlement failures without swapping an explicitly requested host.
24. `open-sse/handlers/imageGenerationCore.js` (medium): Host fallback only handles HTTP errors. A hosted request rejected as unsupported in `response.failed` over HTTP 200 skips the alternate host even in buffered JSON and combo SSE, where nothing has been committed. Apply the same bounded host retry to structured stream failures before committing.

Upstream PR #5782 already implements passing quota-reset times to account locking. Avoid duplicating its claimed work while preserving issue 5905 response metadata.


Investigate each item against the actual code. Fix valid findings and write behavior tests. Explain any dismissal with specific evidence. Keep all remaining findings in `.github/pilot-5905-findings.json` open until independently verified. Preserve the full issue scope. Do not weaken security or tests. The existing combo-request-scoped-fallback suite has a pre-existing failure; record whether your changes affect it.

Install dependencies if needed. Preserve the sandbox HTTP_PROXY, HTTPS_PROXY, and NO_PROXY environment variables; `env -i` without them breaks registry access. Keep TLS verification enabled. Run focused tests with an isolated DATA_DIR. Record actual commands, results, skill application, the findings addressed or dismissed with evidence, and unresolved findings in `pilot-output/verification.txt`. Produce the complete candidate patch against base `5ae63d22847e07042e235b40e1d926b65e509013`, including any new files, and upload `pilot-output/` through `upload_artifact`.
