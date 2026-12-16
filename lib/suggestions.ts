/**
 * The starting questions the Ask panel offers.
 *
 * They live here rather than in the component so they can be validated against the
 * semantic model in a test: a suggestion the validator refuses shows up as the app
 * failing, when really the question is outside the model. Each one names a metric and
 * at most the dimensions it needs, so the list doubles as documentation of what
 * `semantic/crowd.yaml` can be asked.
 */
export const SUGGESTIONS = [
    "How many photos per city?",
    "Average attendees per day of capture",
    "Which city had the busiest single photo?",
    "Which prompt version has the worst hands-up rate?",
    "Average latency by model",
    "How many photos in total?",
    "Total attendees by city",
    "Average attendees by prompt version",
]
