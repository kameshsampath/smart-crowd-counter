import { beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { SUGGESTIONS } from "@/lib/suggestions"
import { MAX_DIMENSIONS, validateQuery } from "@/lib/query"
import { loadModel } from "@/lib/semantic"

/**
 * The panel offers starting questions, so each one has to be answerable by the semantic
 * model as it stands. The list is documentation as much as convenience: a suggestion the
 * validator refuses is a bug report about the model, and the user sees it as the app
 * failing rather than the question being out of scope.
 *
 * The resolution is what a model would return, not what the model does return: this
 * suite cannot call it. What it checks is that each suggestion maps onto names the model
 * declares and stays inside the limits, which is the half a test can own.
 */

const PLAN: { question: string; query: Record<string, unknown> }[] = [
    { question: "How many photos per city?", query: { metrics: ["photos"], dimensions: ["city"] } },
    { question: "Average attendees per day of capture", query: { metrics: ["average_attendees"], dimensions: ["captured_at"], bucket: "day", bucketOn: "captured_at" } },
    { question: "Which city had the busiest single photo?", query: { metrics: ["max_attendees"], dimensions: ["city"], orderBy: { metric: "max_attendees", direction: "desc" } } },
    { question: "Which prompt version has the worst hands-up rate?", query: { metrics: ["average_percentage"], dimensions: ["prompt_version"], orderBy: { metric: "average_percentage", direction: "asc" } } },
    { question: "Average latency by model", query: { metrics: ["average_latency_ms"], dimensions: ["model"] } },
    { question: "How many photos in total?", query: { metrics: ["photos"] } },
    { question: "Total attendees by city", query: { metrics: ["total_attendees"], dimensions: ["city"] } },
    { question: "Average attendees by prompt version", query: { metrics: ["average_attendees"], dimensions: ["prompt_version"] } },
]

let model: Awaited<ReturnType<typeof loadModel>>

beforeAll(async () => {
    model = await loadModel()
})

describe("the starting questions the panel offers", () => {
    it("has a resolution plan for every suggestion, so none is offered untested", () => {
        expect(PLAN.map(entry => entry.question).sort()).toEqual([...SUGGESTIONS].sort())
    })

    it("resolves every suggestion inside the model and its limits", () => {
        for (const { question, query } of PLAN) {
            const validated = validateQuery(model, query)
            expect(validated.metrics.length).toBeGreaterThan(0)
            expect(validated.dimensions.length).toBeLessThanOrEqual(MAX_DIMENSIONS)
            // A bucketed time dimension has to be grouped by, or the SQL has no day column.
            if (validated.bucketOn) expect(validated.dimensions).toContain(validated.bucketOn)
        }
    })
})
