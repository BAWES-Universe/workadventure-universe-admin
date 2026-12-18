# Voice check

## Routes for synthetic evaluation

These references document the implementation targets. They do not authorize a purchase, a third-party transfer, or a production route. Until Khalid approves the exact fields, commercial terms, data handling and any paid evaluation (O1), use the fake transport only. Leave Candidate and Live empty. Live also requires separate selection (O2).

| Route | Contract to review | Handling to verify before any use |
| --- | --- | --- |
| TypeSafe Jev 1.16 | [Version](https://docs.typesafe.ai/models), [wire format](https://docs.typesafe.ai/introduction/quickstart), [commercial agreement](https://typesafe.ai/legal/mca) | [Data handling](https://help.typesafe.ai/articles/5974925716-how-is-submitted-data-used-or-retained). Standard retention has no fixed published period. Verify zero retention and the processing region for the account. |
| Perplexity Decider v1.3 and Flash | [API](https://docs.perplexity.ai/docs/decisions/quickstart), [API terms](https://www.perplexity.ai/en-GB/hub/legal/perplexity-api-terms-of-service) | [DPA](https://www.perplexity.ai/en-GB/hub/legal/dpa). API terms §2.3.3 restrict model training. Verify scope and retention for Decisions specifically. |
| Celeris 1.1 Decision | [API](https://docs.celeris.ai/decisions), [terms](https://celeris.ai/terms) | [Security and handling](https://docs.celeris.ai/security). Prompt and response samples can be saved after detected personal information is removed. Require a verified organization opt-out and confirm retention and processing location. |
| DeepSeek Flash control | [Model](https://api-docs.deepseek.com/quick_start/pricing), [JSON mode](https://api-docs.deepseek.com/guides/json_mode/), [commercial terms](https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html) | [Privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html). Open Platform §3.3 requires an appropriate basis for end-user processing. Obtain service-specific retention and transfer assurances, and revalidate on changes to the Flash alias. |
| In-house Decider | [Published weights and Apache 2.0 license](https://huggingface.co/perplexity-ai/pplx-decider-v1.3) | Operate the Decisions-compatible service inside the private network, with no remote inference, external telemetry or body logging. Check its deployment and license obligations separately. |

The super-admin Decisions API uses the existing save, validate, promote and rollback actions at /api/admin/decisions/voice-check. Supply voiceCalibration with the saved setting and leave fallback empty. The super-admin screen shows the current revision numbers. The in-house route ID is in-house-decider-v1.3 and expects an independently operated HTTPS gateway at decider.internal serving the published model under its native name. This change does not deploy that service.

Each model uses a dedicated server-owned provider with an explicit endpoint matching the adapter. No redirects, personal keys, content logging, secondary route, cross-route retries or automatic Candidate traffic. A synthetic validation probes direct and overheard speech. These probes test the adapter and do not establish safety or set thresholds.

## Calibration and timing

The score is the route's estimate from zero to one of whether the speaker addressed the Brick. Native routes return the affirmative value. The JSON control estimates it directly. It is neither transcription confidence nor comparable across models. Each saved voice revision needs its own held-out report reference, clearAt and sendAt operating points and the deadlineMs measured by the voice timing study. At or below clearAt, clear the line. At or above sendAt, send it. The open interval and all failures require private review. No defaults are supplied.

The bots server sends only line, brickName, people, askedQuestion and secondsSinceReply to POST /api/voice/addressed with its existing service credential. It owns the outer transport cancellation. Orbit counts from request entry against the revision budget, pins the Live generation, and discards stale and late replies. The only voice decision record contains a row ID, revision, outcome, fixed reason, optional score and latency. No subject, job or transcript is created.

## Spending stop and the decision log

Every call to a voice-check provider is paid: a spoken line while a route is Live, and the two synthetic lines of a Validate. Each is counted and written to the books (a `model_call` on the route `voice-check`, paid by Universe, no price, no person, no Brick, no line) BEFORE it is sent, under one lock (`lib/voice-spend.ts`). Two settings, saved with the other Limits in the meter settings, hold the ceilings: `voiceCallsPerMinute` (a UTC clock minute) and `voiceCallsPerDay` (a UTC day). **No value is supplied.** Empty stops every call (so a route cannot be validated, and a Live route answers `unavailable` with the log reason `limit`), and 0 pauses it. A call that is counted and then not sent stays counted. A burst across a minute change can use two minutes' worth.

`voice_decision_logs` has a `created_at` and an index on it. `voiceLogKeepDays` (empty keeps every row) is how many days a row is kept; an hourly timer in Orbit takes the older ones (`lib/voice-sweep.ts`). **No window is supplied.** The rows hold no person or line.
