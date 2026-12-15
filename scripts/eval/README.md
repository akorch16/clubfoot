# Private golden-set eval for Scan & Assess

Measures how often Scan misses an urgent cast/brace problem, per model, on a
labeled photo set that **never enters this repo** (it's public, and these are
health photos of infants).

## 1. Make the set (outside the repo)

```
~/clubfoot-evals/golden-v1/      ← a private folder or a separate PRIVATE repo
  manifest.json
  g0001.jpg
  g0002.jpg
  ...
```

(`eval-data/` inside this repo also works — it's gitignored. The runner refuses
any folder inside the repo that git would commit.)

Copy `manifest.example.json` as a start. Every image needs:

| field | meaning |
|---|---|
| `id` | stable id, e.g. `g0042` — shows up in results so you can find the photo |
| `file` | file name inside the set folder (jpg/png/webp/gif, under ~3.75MB) |
| `label` | the TRUE condition — must be an id from `src/data/conditions.js` |
| `split` | `eval` (scored) or `fewshot` (reserved for prompt examples, never scored) |
| `source` | `own`, `parent_consented`, or `permission_granted` |
| `consent` | who agreed, when, under what form/permission |
| `labeler` | who decided the label — ideally `orthopedist` for anything urgent |

Urgency isn't labeled separately — it comes from the condition's `urgency` in
`conditions.js`, the same mapping the app uses.

### Shortcut: start from your /train labels

On the site, open `/#/train` (same browser you labeled in) → **Export**. Then:

```
npm run eval:import -- --from ~/Downloads/clubfoot-training-YYYY-MM-DD.json \
  --set ~/clubfoot-evals/golden-v1 --threshold 0.15 \
  --source own --consent "Our own child's photos" --labeler alex
```

It writes the photos + a valid manifest, skipping unlabeled, image-less and
duplicate records, and **always skipping Facebook-imported records** (other
families' photos). `--source`/`--consent` apply to every photo imported, so only
import an export they're true for. Delete the export JSON afterwards — it holds
the photos.

### Pre-register the threshold

`threshold.urgentFNRUpper95Max` and `threshold.decidedOn` are required. Set
them **before the first run** and don't move them after seeing results.

The check uses the **upper 95% bound** on the missed-urgent rate, so a small
set can't pass by luck:

| urgent photos, 0 missed | missed-urgent rate could still be up to |
|---|---|
| 10 | ~28% |
| 30 | ~11% |
| 60 | ~6% |

So aim for ≥30 `urgent`-condition photos, plus a similar number of `normal`
ones so false alarms (normal → urgent) are measurable too.

## 2. Run

```
export ANTHROPIC_API_KEY=...          # your own key; calls go direct, not via the site's Worker
npm run eval -- --set ~/clubfoot-evals/golden-v1 --dry-run          # validate only, free
npm run eval -- --set ~/clubfoot-evals/golden-v1 --models haiku,sonnet,opus
```

Options: `--models` (haiku, sonnet, opus = Claude 4.x; haiku5, sonnet5, opus5, fable = Claude 5; default sonnet), `--limit N`,
`--concurrency 2`, `--out <folder>` (default `<set>/results`).

It uses the exact prompt, payload and parser the live app uses
(`src/services/scanPrompt.js`), stamped with `PROMPT_VERSION`.

## 3. Read the results

Each run writes `eval-<timestamp>.md` (summary table) and `.json`
(per-image predictions, usage, cost — no image data) to the results folder.
The summary reports per model:

- **Missed urgent** — k/n, rate and 95% interval. The headline number.
- **False alarms** — truly normal photos called urgent.
- **Condition accuracy**, overall and per condition.
- **Urgent photos called NORMAL** — by id, so you can look at each one.

Exit code is 0 if every model passes the threshold, 1 if any fails — so a
private repo's CI can gate prompt/model changes on it.

## The output contract

`enforceContract()` in `src/services/scanPrompt.js` runs on every Scan result, in the app and in this runner. It only moves toward caution: it raises an urgent- or monitor-by-default condition that was rated below its default, and turns a "normal" on a photo the model called unusable into a retake. It never lowers an alarm, and it reports (without changing) unknown condition ids, an urgent result with no care-team message, and similar.

The runner's scores use the repaired output. Items that were changed keep the model's original answer in `predictedRaw` plus a `contractViolations` list, and the console and `.md` show counts per rule. A non-zero count means the model or prompt is breaking a rule the code is now covering for.

## Skin observations, per-photo urgency, and a holdout set

For brace-skin photos you can label more than a condition. These manifest fields are all optional:

| field | meaning |
|---|---|
| `urgency` | The correct urgency for this photo (`urgent`, `monitor`, `normal`, `meta`). Overrides the condition's default, because a flat mark and an open blister are both `brace_blister_or_redness` but are not the same urgency. |
| `observations` | `{ "findings": [{ "location", "signType" }], "infectionSigns" }`, with the values in `src/data/skinObservations.js` (the spec the orthotist reviews). `findings` can be empty. |
| `holdout` | `true` keeps the photo out of normal runs. |

**Holdout.** A default run (`--subset dev`) skips holdout photos, so you can't tune a prompt against them. When you're done tuning, look once:

```
npm run eval -- --set ~/clubfoot-evals/golden-v1 --models opus5 --subset holdout
```

Each holdout run is appended to `holdout-runs.log` in the set folder, so it's visible how many times you've looked. Don't change the prompt based on what you see.

**Observation scores** appear in the console and the `.md` when photos have labels and the model returns a `skin` object: how often the location set and sign-type set match, finding recall and precision, and **missed infection signs** with a 95% interval. A model that doesn't return `skin` yet (today's prompt) is counted as not returning it.

### Adding photos from a labeling sheet

Fill in the CSV (columns: `photo_file, location_1, signType_1, location_2, signType_2, infectionSigns, correct_condition, correct_urgency, holdout, consent, labeled_by, notes`) and run:

```
npm run eval:add -- --csv ~/labels.csv --photos ~/orthotist-photos --set ~/clubfoot-evals/golden-v1 \
  --append --source permission_granted --dry-run        # check first, writes nothing
```

Remove `--dry-run` to write. It copies and renames the photos (`g0008.jpg`, …), continues the id numbering, skips photos already in the set (by content), converts HEIC with macOS `sips`, validates the merged manifest before touching anything, and saves `manifest.backup-<time>.json` first. A new set needs `--threshold` and `--name` instead of `--append`. Label photos **before** the model sees them, and mark a few `holdout`.

## When to rerun

Any change to `src/services/scanPrompt.js` (prompt, condition list) or the
default model. `PROMPT_VERSION` changes automatically when the prompt does.
