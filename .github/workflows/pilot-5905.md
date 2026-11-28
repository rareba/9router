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
# Fix 9router issue 5905

Repair the existing draft branch for issue decolua/9router#5905 in the upstream checkout. The reporter describes Codex image generation problems: image arrays are silently dropped, usage is omitted from JSON, SSE and binary responses, quota reset metadata is missing, error codes are not machine-readable, requests lack a total deadline, unsupported models retry across accounts, and quota sharing needs documentation. Inspect the existing implementation and open PRs before choosing a coherent patch. Preserve upstream behavior and cover actual changes with focused regression tests. If a concern is already implemented or claimed by another PR, record that evidence and do not duplicate it. Inspect existing implementation and tests. Add focused regression tests and run them. Write a git diff patch and verification.txt into pilot-output/ and upload that directory using upload_artifact. Include focused tests. Do not create a pull request.

## Required skills and evidence

Before editing, read and apply the installed ultracave and ponytail skills in ultra mode.
Before submitting the patch, read and apply principle-prove-it-works and
principle-test-behavior-not-implementation. These four skills are mandatory for every
run. In verification.txt, name each skill and give concrete evidence of how you applied
it. For verification, include the actual artifact and user-observable behavior checked,
the exact commands, their results, and any unverified acceptance criteria. Do not report
success when a required check failed or could not run. A skill self-report is not a
substitute for independent test results or AOCR review.

## Independent review feedback

AOCR gave a partial review. Investigate every finding against the code. Fix valid findings and add behavior tests. Explain any dismissed finding with evidence in verification.txt. Review the full diff against base 5ae63d22847e07042e235b40e1d926b65e509013. The existing upstream PR #5782 covers account quota reset handling. Avoid duplicating that work. Port the new .mjs tests into the standard Vitest suite. Produce the complete diff against that base, including all new files.

1. open-sse/handlers/imageProviders/codex.js (low): Use strict checks at this input boundary. Nullish defaults preserve the current behavior without `==` or `!=`.
2. open-sse/handlers/imageProviders/codex.js (low): Flatten the nested status ternary so cancellation, deadline, and upstream failure each have one explicit branch.
3. open-sse/services/tokenRefresh.js (low): The caller returns on abort, but a pending backoff timer keeps the retry task alive until the delay expires. Abort the sleep, not the active refresh: an in-flight rotation must still return its credentials for persistence.
4. tests/unit/codex-image-api.mjs (low): This aborts the request signal, not the downstream SSE body. Add a `response.body.cancel()` case without aborting the request; verify the upstream reader is cancelled, no usage or success is recorded before an image, and no retry starts.
5. open-sse/handlers/imageProviders/_base.js (low): `run()` executes before `Promise.race` attaches rejection handlers. If a synchronous callback aborts the signal and then throws, `aborted` is left rejected and unhandled. Invoke `run` in a promise so both outcomes are observed.
6. open-sse/handlers/imageProviders/codex.js (low): Only downstream body cancellation is checked before sending `done`. If the request deadline fires after the race settles but before this continuation runs, the stream still emits success. Check the combined signal inside the `try` before sending.
7. open-sse/handlers/imageGenerationCore.js (low): Every Codex 429 now uses the executor parser. For ordinary 429s without a quota reset, it falls through to the base parser, which returns raw JSON instead of `error.message`. Keep the normalized message unless the executor recognized a quota reset.
8. open-sse/utils/error.js (low): The last-wins spread also lets `details.message` replace the formatted error, although only machine fields should pass through. Whitelist `code`, `type`, `param`, and `resets_at` at this merge point.
9. open-sse/handlers/imageProviders/codex.js (medium): A complete image can still time out. After `response.completed`, the parser waits for transport EOF; if the upstream keeps the connection open, the deadline discards the image and sends `gateway_timeout`. Stop reading on the terminal event, cancel the remaining body, and test a completed frame without EOF.
10. open-sse/handlers/imageProviders/codex.js (medium): Array length cannot distinguish replayed images from distinct outputs. Two `output_item.done` frames for the same item followed by a completed snapshot containing that item return it twice. Track image items by `item.id` or `output_index`; reconcile the final snapshot by the same identity. Keep identical bytes from distinct items.
11. open-sse/handlers/imageProviders/codex.js (medium): The message heuristic overwrites explicit provider codes. If a quota or auth error includes the unsupported-model phrase, it becomes `model_not_supported` and skips Codex account fallback and cooldown. Use the phrase only when no structured code is available.
12. tests/unit/codex-image-api.mjs (medium): The standard Vitest run only discovers `**/*.test.js`. This `.mjs` suite is silently skipped; its manual command also needs experimental Node mocking APIs. Port it to `*.test.js` with existing Vitest mocks so the default test command runs it.
13. tests/unit/codex-image-api.mjs (medium): Binary coverage only uses inline bytes. The fetch fixture also throws on a URL download because GET has no `init.body`. Allow bodyless GETs, then test that the deadline reaches and cancels a stalled URL-backed image download.
14. tests/unit/codex-image-api.mjs (medium): The successful combo stream does not cover an SSE-only failure. A first member returning HTTP 200 with `response.failed` now commits the combo before the failure is seen; the second model is never tried. Add a regression case for a streamed model rejection before image output.
15. tests/unit/codex-image-api.mjs (medium): No case covers cancellation during reactive OAuth refresh. Hold a shared refresh after two 401s, abort one request, then release rotated credentials. Verify the cancelled request returns promptly without retrying, the other succeeds, and the rotated token is persisted.
16. open-sse/services/combo.js (medium): Bare model aliases can resolve to Codex in `generate`, but `parseModel` returns no provider for them here. Their cooldown ignores cancellation; a 5-second wait can outlive the deadline. Use the resolved provider or the member’s signal.
17. open-sse/services/combo.js (medium): Responses SSE returns HTTP 200 before an image exists. If the first member emits an `error` event before usable output, this commits the combo and never tries a healthy second member. Gate commitment on a usable image event; preserve the buffered frames on success.
18. open-sse/services/combo.js (medium): An exhausted combo returns whichever member ran first, even if that member advertises a longer `Retry-After` than another member. Select the retryable response with the earliest advertised retry time; test unequal cooldowns.
19. src/sse/handlers/imageGeneration.js (medium): The timer starts before routing, but the combo lookup and model-alias lookup are outside the abort race. If either lookup stalls, the handler can remain pending after the deadline. Bound routing waits too, or start the Codex deadline after routing if those waits are out of scope.
20. src/sse/handlers/imageGeneration.js (medium): A slow non-Codex member can consume the Codex budget before Codex starts. Conversely, a Codex timeout aborts the whole combo, skipping later non-Codex members. Start the shared timer at the first Codex attempt; distinguish Codex budget exhaustion from a client disconnect.
21. src/sse/handlers/imageGeneration.js (medium): This combines the last failed account’s `resets_at` with the pool’s earliest `Retry-After`. With 30s and 90s resets, clients see a 30s header and a 90s body reset. Later requests also lose the quota fields because `lastFailure` is request-local. Build both fields from the same persisted pool decision.
22. src/sse/handlers/imageGeneration.js (medium): `ERROR_TYPES` labels every 404 `model_not_found`. A generic 404 from one account now stops account failover without evidence of an unsupported model. Use the adapter’s upstream classification, not the public status default.

## Repair verification failure

The prior repair was interrupted after editing. Its current branch is the starting point.
The focused command `cd tests && ./node_modules/.bin/vitest run unit/codex-native-image-generation.test.js unit/codex-image-api.test.js` reported 54 passing tests and one failure. The failing test is `cancelled waiter does not retry or discard shared OAuth rotation` at tests/unit/codex-image-api.test.js:351. The survivor returned 502 instead of 200. Reproduce, diagnose the root cause, and fix either implementation or fixture based on evidence. Install required dependencies in the disposable checkout if absent. Review every AOCR finding listed above. Include the new tests and all changes in a complete patch against base 5ae63d22847e07042e235b40e1d926b65e509013, not just the changes made in this run.

## Latest verification result

The recovered patch was tested outside the sandbox with trusted dependency installations. The focused command `cd tests && ./node_modules/.bin/vitest run unit/codex-native-image-generation.test.js unit/codex-image-api.test.js unit/codex-image-usage-persistence.test.js unit/codex-reset-credits.test.js unit/combo-request-scoped-fallback.test.js unit/image-generation.test.js unit/codex-refresh-token.test.js` reported 94 passing and five failing. Four OAuth failures also reproduce on unchanged base. One new failure is in `image-generation.test.js`, the Cloudflare URL fetch expected one argument but received an extra undefined argument. Fix that regression while preserving cancellation behavior. Do not weaken assertions. Produce the complete patch against base 5ae63d22847e07042e235b40e1d926b65e509013 and verification evidence.


## New AOCR review feedback

These are provisional findings from a running independent review. Verify every finding against the code, repair valid defects, and add behavior-focused regression tests. Explain dismissed findings with evidence. Preserve the complete issue scope and do not create a PR. Review remains in progress and may provide additional findings later.

1. `open-sse/services/combo.js` (medium): A Codex deadline during cooldown is discarded if an earlier member already set `firstFailure`. An earlier `Retry-After` candidate can also hide it. Keep the 504 separately and return it ahead of retryable failures if no later member succeeds. Extend the cooldown test to cover an earlier failed member.
2. `open-sse/services/combo.js` (medium): An exhausted image combo now returns a retryable 429 over a request-scoped 400, regardless of member order. This breaks the existing mixed-failure contract: clients get retry instructions instead of the validation error. Check `requestScopedResult` first. Cover both orders.
3. `open-sse/utils/error.js` (low): Only the header is aged. The account-exhaustion body still says `reset after 1m 30s` when the slow-member test returns `Retry-After: 50`. For structured errors, omit the relative countdown from `error.message`; keep it in the header.
4. `open-sse/utils/error.js` (medium): For a Codex quota error with a valid reset but no `error.message`, the executor uses the entire upstream body as `parsed.message`. This publishes top-level provider metadata that the previous path kept out of the response. Use the default 429 message when quota parsing falls back to the raw body; preserve reset fields.
5. `src/sse/handlers/imageGeneration.js` (medium): Non-Codex disconnects stop the outer wait, not the generation. `signal` is undefined downstream, so requests can still POST, poll, rotate accounts, or write account state after the client leaves. Pass the client signal through both credential paths and adapter polling; test an in-flight non-Codex abort.
6. `open-sse/handlers/imageGenerationCore.js` (medium): A Codex `usage_limit_reached` event inside HTTP 200 loses its reset and becomes a generic 502. Buffered requests take the wrong cooldown; live SSE does not record quota exhaustion at all. Share quota classification with the HTTP 429 path, preserving the reset and recording it even after SSE commits.
7. `open-sse/handlers/imageProviders/codex.js` (medium): A hosted Codex HTTP 400 with the known unsupported-host message and a generic code such as `invalid_request_error` no longer retries `gpt-5.6-terra`. The prior message match handled this; the current result can instead trigger a 30-minute model lock. Keep the message fallback for generic validation codes on HTTP 400, without overriding quota codes.
8. `open-sse/handlers/imageGenerationCore.js` (medium): If the fallback-host fetch fails at transport level, this returns the first host's unsupported-model error. The handler then skips account fallback, even when another account could generate the image. Return the transport failure as 502 instead.
9. `open-sse/handlers/imageProviders/codex.js` (medium): Reconciliation updates images in place without reordering them. If index 1 finishes before index 0, JSON and SSE return reversed results, and binary serves index 1. Prefer terminal snapshot order; otherwise sort by known output index. Test reversed completion with distinct images.
10. `open-sse/handlers/imageProviders/codex.js` (medium): Deferred combo SSE retains every base64 preview, then `join` and `Response` allocate another full copy. A deadline limits time, not bytes; concurrent image requests can exhaust memory. Cap retained preview bytes and drop excess frames while still parsing the final result.
11. `src/sse/handlers/imageGeneration.js` (medium): Quota resets over 30 minutes are reported as 30 minutes on account exhaustion: `markAccountUnavailable` caps the lock, then stores that expiry as `resets_at`. Clients retry before the upstream reset and combos can rank the wrong quota failure. Keep the upstream reset separate from the local cooldown; test a reset beyond the cap.
12. `src/sse/handlers/imageGeneration.js` (medium): Deferred Codex combo SSE now sends request-scoped failures such as `invalid_request_error` / `invalid_value` through account handling as 502. One malformed image request can rotate and cool down every healthy account. Classify these as request errors before marking accounts unavailable; still let the combo try its next model.
13. `open-sse/handlers/imageGenerationCore.js` (medium): The unsupported-model bypass ignores HTTP status. A 429 with legacy unsupported-model wording but no structured code gets `model_not_supported` synthesized, then skips quota locking and account rotation. Restrict text inference to HTTP 400/model errors; add a 429 regression without a machine code.
14. `src/sse/services/auth.js` (medium): Select the lock that actually blocks the account. An expired model lock can hide an active account-wide lock during selection. If both are active, using the shorter model lock reports a retry before the account can serve requests. Use the later active expiry for both selection and retry metadata; test both overlaps.
15. `src/sse/services/auth.js` (medium): Retry reporting counts locked Codex Free accounts before the image handler can reject them. A Free account with an earlier cooldown can supply the retry time for a paid account that stays locked longer. Apply the adapter’s entitlement check to retry candidates. Keep accounts excluded after a failed attempt: they can serve the next request once their lock expires.
16. `src/sse/services/auth.js` (medium): Missing per-lock metadata falls back to another model’s error. An existing 429 lock with no saved details can return 401 after a different model fails auth on the same account. For image requests, return a generic retryable error when lock metadata is missing; don’t borrow the connection-wide message or status.
17. `src/sse/services/auth.js` (medium): The new per-lock record replays raw upstream text to later callers. Field allowlisting does not sanitize `message`, and truncation does not redact credentials or request data. Persist a router-owned message or redact upstream text before saving it in either error field.
18. `src/sse/services/auth.js` (medium): `resets_at` becomes the router’s capped cooldown, not the provider’s reset. For a Codex quota that resets in five hours, the response claims it resets in 30 minutes. Preserve the provider timestamp in `resets_at`, keep `Retry-After` tied to the local lock, and rank combo retries by the local expiry. Test a reset beyond the cap.
19. `open-sse/services/combo.js` (medium): An image combo with no credentials now returns the first member’s 400 instead of the existing retryable 503. The same 400 masks a later gateway failure. Exclude the local missing-credentials response from `firstFailure` so the combo keeps its existing 503 path when no member has credentials.
20. `open-sse/utils/error.js` (medium): Codex accepts fractional seconds for quota resets, but a value such as `resets_in_seconds: 90.1234` produces fractional epoch milliseconds and gets discarded here. The account then uses generic backoff, potentially retrying after 2 seconds instead of 91. Round up to milliseconds before checking the safe-integer bound. Cover the fractional reset in the quota test.

The existing `tests/unit/codex-refresh-token.test.js` has four baseline failures because an imported proxy module replaces the mocked `global.fetch`. Restoring the mocked fetch after imports made all eight tests pass on both the base and this candidate. Repair the fixture without weakening its assertions and run the full targeted suite.


## Final AOCR findings received after this repair started

AOCR reported incomplete coverage because one group reached its tool-round limit. Verify each finding, repair valid defects, and test observable behavior. The URL-download finding is a security concern and must be assessed before any upstream PR.

1. `src/sse/services/auth.js` (low): Per-lock records survive account activation. The DB reset clears `modelLock_*` but leaves `error_modelLock_*`. Later requests for other models skip these records because the lock value is already null. This leaves obsolete upstream error data in storage and provider connection responses. Clear both fields together on every lock reset, including activation.
2. `src/sse/services/auth.js` (medium): Use structured quota codes when choosing cooldowns. A Codex image 429 with `code: "rate_limit_exceeded"`, no reset timestamp, and the full unsupported-model message still hits the text rule first. That locks the account for 30 minutes instead of using 429 backoff. Classify recognized quota codes before text rules. Assert the persisted expiry; successful account rotation alone misses this.
3. `src/sse/handlers/imageGeneration.js` (medium): `model_not_found` can mean the selected account lacks access, not that the model is globally invalid. This exits before trying another account, regressing requests where the first Codex account rejects the model but a second supports it. Keep account fallback for entitlement failures without swapping an explicitly requested host.
4. `open-sse/handlers/imageGenerationCore.js` (medium): Host fallback only handles HTTP errors. A hosted request rejected as unsupported in `response.failed` over HTTP 200 skips the alternate host even in buffered JSON and combo SSE, where nothing has been committed. Apply the same bounded host retry to structured stream failures before committing.
5. `open-sse/handlers/imageProviders/codex.js` (medium): Mixed identifier coverage duplicates images: an item-done frame with only an ID cannot match its ID-less terminal snapshot by index, because the earlier record has no index and the positional fallback requires both identifiers to be absent. Prefer the terminal snapshot when it contains the full output. Test an ID-only item frame followed by an ID-less snapshot.
6. `open-sse/handlers/imageProviders/_base.js` (medium): URL-backed binary responses download provider-supplied URLs with redirects enabled and no byte limit. A deadline does not bound memory use or restrict destinations. Use a bounded image downloader that enforces public destinations and validates redirects on the actual transport.

Security review context: `open-sse/translator/concerns/image.js` has image byte limits and a pinned dispatcher, but `open-sse/utils/proxyFetch.js` replaces `options.dispatcher` in `fetchWithTlsFallback`. Do not assume DNS pinning survives the actual global fetch or proxy path. Verify the actual transport, redirects, private and reserved address rejection, and byte limits with behavior tests.
