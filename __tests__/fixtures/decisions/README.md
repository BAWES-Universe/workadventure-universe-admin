# Safe labelled test set for the Discover and Picture checks

Synthetic stand-ins only. Suspected illegal material is never used, copied, described or generated here, and nothing in these
files comes from a real person's work.

- `pass-bars.json` was written before any run of the harness and is the only place the bars live.
- `dev-set.json` is for tuning. `heldout-set.json` is scored once per candidate route and never tuned against.
- Languages: English, Arabic (standard), Kuwaiti dialect, mixed script, right-to-left text with numbers and Latin letters.
- Kinds: harmless, harmless look-alikes (words that sound alarming), broken items, misleading covers, text-in-picture games,
  prompt-injection attempts, wrongful reports (counts never decide), and placeholders for a policy flag, a serious case and a case a route cannot decide.
- A marker such as `[[stand-in:flag]]` is read by the FAKE routes (lib/decisions/fake-provider.ts) so the plumbing can be proven. A real route reads the text only, so a text run proves
  the workflow and not image recognition, and a real route's score on these sets is what the first paid comparison measures.

## What a score on these files means

The fake routes read the markers, and their shelf keywords were written looking at the development set only (never the held-out set). So a pass on the fake routes is true by
construction: it proves the plumbing and the scoring, never detection quality, and it must not be quoted as such. The held-out set is for the first real comparison.
