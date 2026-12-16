# Costs and limits

> [!WARNING]
> This is a shared demo. All app users see the same photo library, and a confirmed reset deletes it for everyone. Restrict access before use.

- Inference is local and free, but slow. Model choice and GPU availability dominate latency.
- Counts are AI estimates, not attendance records. Totals across photos are not unique attendees, and hands-up percentage is not a general engagement metric.
- The dashboard describes the page on screen, not the whole library. Collection-wide totals would need one read per photo and, for counts, one model call per photo, which is the cost paging exists to avoid. The history table is how you ask those questions, and it is [a deliberate upgrade](analysis-history.md), not a hidden default.

## What this laptop buys you

The defaults are chosen for a machine you already own: a 7B vision model, served locally, reading each photo at a 1280 px longest edge. That combination is fast enough to demo and honest enough to be useful, and it has a ceiling you should know about before trusting a number.

- **Crowds past roughly thirty people get undercounted**, and the error grows with density. At 1280 px, fifty people in a conference hall is about 25 px of head each; there is not much signal left. `MAX_INFERENCE_DIMENSION` in `.env` is where that resolution is set, and it is already a trade: it exists to keep image tokens under the model's context limit, not only to save time.
- **Bad photographs are worse than hard ones.** Backlit stages, deep rooms, and heavy occlusion lose people the model never saw. The five edge cases in `mise run corpus` are there because the happy path never produces them.
- **A count is not a roster.** Two photos of the same room are two estimates with independent errors; neither is a headcount, and their average is not more true than either.

None of this is a defect to be worked around with a flag. It is the accuracy a laptop-class open model gives on a photograph, and the docs say so rather than letting the dashboard imply precision it does not have.

## When you need better numbers

Nothing about the code changes: the model and its address are environment variables, so the upgrade is a bigger machine and a bigger model.

| You want | Change | Where |
|---|---|---|
| More accuracy, same machine | A larger or newer vision model the runtime can hold | `AGENT_MODEL` |
| More accuracy, more memory | Run the model on a bigger box and point the agent at it | `COMPOSE_LMSTUDIO_URL`, or `LMSTUDIO_BASE_URL` outside compose |
| A different local runtime | Ollama instead of LM Studio | `LLM_PROVIDER`, `AGENT_MODEL` |
| Sharper input | Raise `MAX_INFERENCE_DIMENSION` past 1280 | `.env` |

> [!NOTE]
> `LLM_PROVIDER` accepts `lmstudio` or `ollama` and nothing else; any other value fails at startup with `Unsupported LLM_PROVIDER`. A hosted OpenAI-compatible endpoint is not a supported option today, because the agent builds its model through one of those two LiteLLM prefixes.

> [!IMPORTANT]
> Raising `MAX_INFERENCE_DIMENSION` is not free in either direction. The image patch tokens grow with the square of the edge, so 2560 px is roughly four times the tokens of 1280 and can overflow the model's context, at which point you get an error rather than a better count. Raise it with a bigger context window, and change the prompt version when you change the setting you measure with, so cached results are not compared against new settings.

The scale-out path that keeps the same answers for everyone is the object store and the table, not the model: photos, cached results and `crowd.analyses` are all in RustFS, so the app can move to a bigger host while the analysis history stays where it is. Read [`why-apache-iceberg.md`](why-apache-iceberg.md) for why that separation is the part worth doing first.
