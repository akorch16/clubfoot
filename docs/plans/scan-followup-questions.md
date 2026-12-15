# Scan & Assess: follow-up questions (PARKED)

**Status:** parked on 2026-12-15, not started. Pick up from "Resuming" at the bottom.

## Goal
Sometimes one photo isn't enough. Scan should be able to ask for context, for example:
- how long treatment has been going (casting or bracing, and for how many weeks)
- how the foot fits in the boot
- how long this skin issue has been there

This needs a new interaction and UX, and may build on the model.

## Principle
**The model sees; code asks and decides.** Questions come from an orthotist-approved list that code selects from. They are not free-form questions written by the model, because model-written medical questions are unreviewed clinical content (the same problem as the model-written moleskin advice).

Chip answers ("less than a day / 1–3 days / longer / not sure") are structured, so they feed the code policy and the evals directly. The model stays stateless: the app holds the answers and passes them along when needed.

## Options considered
| Option | Verdict |
|---|---|
| A. Intake questions before the scan | Adds friction before any value is shown |
| **B. Questions after the result** | **Recommended.** An urgent result shows immediately; questions only refine it |
| C. Open conversation with the model | Breaks the Worker (one message with an image), doubles cost and latency, drifts into the Q&A agent project |

## Plan
| Phase | What | Effort |
|---|---|---|
| 0. Decide with the orthotist | Which questions, what triggers each, whether any answer may lower urgency | 1 review |
| 1. Ask once, remember | Treatment phase and duration saved in the browser, added to the care-team message. **No change to urgency** | ~2 days |
| 2. Follow-ups per scan | Code picks 2–3 questions from the approved list based on what the photo showed. Answers go into the care-team message and may **raise** urgency | ~4 days |
| 3. Model-assisted (optional) | Pass answers via the existing 500-character symptoms note, or let the model choose from the approved list. Needs its own eval | ~1 week |
| 4. Measure value | Which questions ever change the outcome; how many people answer | ~2 days |

## UX rules
- Ask **after** the result. Never gate advice behind questions.
- Always skippable. At most 2–3 questions, as tap-to-answer chips.
- The care-team message refills live as answers come in, with a copy button.
- "How long have you been casting?" is asked once and remembered. "How long has this been going on?" is per scan. Boot fit is asked when the photo shows a heel or strap-related mark.

## Technical notes
- Phases 1–2 need no Worker or model change: the policy and templates run in the app.
- Phase 3 can reuse the symptoms note. The Worker accepts exactly one user message with an image, so true multi-turn chat would need Worker changes.
- Evals: each test case becomes photo + answers, with the orthotist labeling the expected urgency per combination.

## Risks
- **Answers that lower urgency.** In v1 answers only raise or keep it. Lowering needs a rule the orthotist approves.
- **Question fatigue.** Cut any question that never changes the outcome.
- **Drift into a chatbot.** That's the Q&A agent project; keep it separate.
- **Cost and time** if a second model call is added (roughly doubles ~4¢ and ~10s).
- **Privacy.** Answers stay in the browser: no accounts, no server storage.

## Open decisions
1. Which 3–5 questions does the orthotist want asked, and what triggers each?
2. Can any answer lower urgency?
3. Is storing the one-time context (phase, duration) locally acceptable?

## Dependencies and where things stand (2026-12-15)
- **Merged:** eval tooling for structured skin observations, per-photo urgency, holdout subset and CSV import (#103).
- **Drafted, not in the repo:** the skin-observations spec (location, sign type, infection signs) and the draft approved advice text for brace-skin photos. Both await orthotist review.
- **Waiting on you:** label the 15 orthotist photos (mark about 5 as holdout; the photo already scanned is not blind, so it is a dev photo).
- **This plan depends on** observations in shadow mode first, since follow-up triggers come from what the photo shows.

## Resuming
1. Get the orthotist's answers to the open decisions above.
2. Draft a question bank with example triggers for them to edit.
3. Start Phase 1 (one-time context), the safest piece because it never changes urgency.
