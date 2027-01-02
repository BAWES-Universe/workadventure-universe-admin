# Voice check

## Routes for synthetic evaluation

These references document the implementation targets. They do not authorize a purchase, a third-party transfer, or a production route. Until Khalid approves the exact fields, commercial terms, data handling and any paid evaluation (O1), use the fake transport only. Leave Candidate and Live empty. Live also requires separate selection (O2).

| Route | Contract to review | Handling to verify before any use |
| --- | --- | --- |
| TypeSafe Jev 1.16 | [Version](https://docs.typesafe.ai/models), [wire format](https://docs.typesafe.ai/introduction/quickstart), [commercial agreement](https://typesafe.ai/legal/mca) | [Data handling](https://help.typesafe.ai/articles/5974925716-how-is-submitted-data-used-or-retained). Standard retention has no fixed published period. Verify zero retention and the processing region for the account. |
| Perplexity Decider v1.3 and Flash | [API](https://docs.perplexity.ai/docs/decisions/quickstart), [API terms](https://www.perplexity.ai/en-GB/hub/legal/perplexity-api-terms-of-service) | [DPA](https://www.perplexity.ai/en-GB/hub/legal/dpa). API terms §2.3.3 restrict model training. Verify scope and retention for Decisions specifically. |
| Celeris 1.1 Decision | [API](https://docs.celeris.ai/decisions), [terms](https://celeris.ai/terms) | [Security and handling](https://docs.celeris.ai/security). Prompt and response samples can be saved after detected personal information is removed. Require a verified organization opt-out and confirm retention and processing location. |
| DeepSeek Flash control | [Model](https://api-docs.deepseek.com/quick_start/pricing), [JSON mode](https://api-docs.deepseek.com/guides/json_mode/), [commercial terms](https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html) | [Privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html). Open Platform §3.3 requires an appropriate basis for end-user processing. Obtain service-specific retention and transfer assurances, and revalidate on changes to the Flash alias. |
| In-house Decider | [Published weights and Apache 2.0 license](https://huggingface.co/perplexity-ai/pplx-decider-v1.3) | Operate the Decisions-compatible service yourself, with no remote inference, external telemetry or body logging. Orbit reaches it only at a public https name (see below). Check its deployment and license obligations separately. |

A super admin adds the model on the **Automatic checks** page (see `README.md`), and tries it on made-up lines before "Use". No
live line is ever sent to a model being tried. Your own server takes the https address, key and price per million tokens typed there; this change
deploys no service. The address is held to the rules for any address a person typed (`lib/ai-key-fetch.ts`): a name that only gives public
addresses, the connection going to the address that was checked, never a private network or a company in the list. No redirects, personal keys,
content logging, second route or cross-route retries.

**Orbit's side only, so far.** No released game reads `sideTalkCheck` or calls `POST /api/voice/addressed`, so a model added here judges no live
speech yet. Leave Candidate and Live empty until a game release does, and before turning it on try an addressed line, talk to someone else
and an unavailable model end to end, counting the paid calls. The rest of this section says what a game that reads it does.

There is no per-Brick setting: while a model is in use, a line spoken to any Brick in a group is checked for being
meant for it. The bot server reads that as `sideTalkCheck` from `GET /api/bots/:id/voice/active` and only then calls `POST /api/voice/addressed`.
A lookup that fails reads true, so a line is asked about and never posted unchecked for that reason. Without a model it reads false and voice works as it did before. `GET /api/bots/:id/voice` names the company the words go to.

## Calibration and timing

The score is the route's estimate from zero to one of whether the speaker addressed the Brick. Native routes return the affirmative value. The JSON
control estimates it directly. It is neither transcription confidence nor comparable across models. The test on made-up lines sets `clearAt`,
`sendAt` and `deadlineMs` for the model (`lib/decisions/validation.ts`); how sure it must be can then be changed under More. At or below `clearAt`
the line is cleared. At or above `sendAt` it is sent. Between them, and on every failure, the speaker is asked. These values show the adapter works;
they are not an accuracy claim, which needs the labelled test set run on the real model.

The bots server sends only line, brickName, people, askedQuestion and secondsSinceReply to `POST /api/voice/addressed` with its service credential.
It owns the outer transport cancellation. Orbit counts from request entry against the revision's budget, pins the Live generation, and discards stale
and late replies. The only voice decision record contains a row ID, revision, outcome, fixed reason, optional score and latency. No subject, job or
transcript is created.

The log's reason is the answer's own (`addressed`, `not_addressed`, `uncertain`, `timeout`, `route_changed`, `uncalibrated`, `no_live_route`,
`invalid_result`, `unavailable`). Where the caller is only told `unavailable` or `invalid_result` and the cause is known, the log has the cause:
`key_refused`, `no_credit`, `provider_busy`, `provider_error`, `request_refused`, `no_answer`, `other_model`, `model_changed`, `model_stopped`,
`minute_limit`, `books_busy`. A new word is added to `VOICE_CAUSES` and to the database's check together.

## Spending stop and the decision log

Every call to a voice-check provider is paid. Before a spoken line is sent, under one lock (`lib/voice-spend.ts`), its most possible cost is
counted in the month's spend (see `README.md`), it is counted against the calls a minute, and it is written to the books (a `model_call`
on the route `voice-check`, paid by Universe, no person, no Brick, no line). The count is settled to the company's charge afterwards. A company that charges more than its own price allows is not asked again under that setting.

Calls a minute (`voiceCallsPerMinute`, a UTC clock minute) is 600 unless another number is saved: 10 requests a second, Perplexity's documented
limit for this endpoint (https://docs.perplexity.ai/docs/decisions/decisions). 0 stops every call. A burst across a minute change can use two
minutes' worth. It is a guard against a bug, not a budget: there is no daily or monthly ceiling.

`voice_decision_logs` has a `created_at` and an index on it. `voiceLogKeepDays` (empty keeps every row) is how many days a row is kept; an hourly timer in Orbit takes the older ones (`lib/voice-sweep.ts`). **No window is supplied.** The rows hold no person or line.
