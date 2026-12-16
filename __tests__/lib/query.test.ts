import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { ask, MAX_TURNS, resolvePrompt } from "@/lib/chat"
import { assertReadOnly, compileQuery, QueryRefused, validateQuery } from "@/lib/query"
import { loadModel } from "@/lib/semantic"

// Loaded in `beforeAll` rather than at module scope: this suite's tsconfig target has no
// top-level await, and the model has to come from the repository's own file.
let model: Awaited<ReturnType<typeof loadModel>>
const compile = (raw: unknown) => compileQuery(model, validateQuery(model, raw))

beforeAll(async () => {
    model = await loadModel()
})

describe("Validation closes over the model", () => {
    it("refuses a metric or dimension the model does not declare", () => {
        expect(() => validateQuery(model, { metrics: ["revenue"] })).toThrow(/not one of the metrics/)
        expect(() => validateQuery(model, { metrics: ["photos"], dimensions: ["country"] })).toThrow(/not one of the dimensions/)
    })

    it("requires at least one metric, and bounds the shape", () => {
        expect(() => validateQuery(model, { metrics: [] })).toThrow(/names no metric/)
        expect(() => validateQuery(model, { metrics: ["photos", "average_attendees", "total_attendees", "max_attendees", "average_percentage"] })).toThrow(/At most 4/)
        expect(() => validateQuery(model, { metrics: ["photos"], dimensions: ["city", "model", "provider"] })).toThrow(/At most 2 dimensions/)
    })

    it("buckets only a declared time dimension, and only with a known grain", () => {
        expect(validateQuery(model, { metrics: ["photos"], dimensions: ["captured_at"], bucket: "day", bucketOn: "captured_at" }).bucket).toBe("day")
        expect(() => validateQuery(model, { metrics: ["photos"], dimensions: ["city"], bucket: "day", bucketOn: "city" })).toThrow(/not a time dimension/)
        expect(validateQuery(model, { metrics: ["photos"], dimensions: ["city"], bucket: "hour", bucketOn: "city" }).bucket).toBeNull()
    })

    it("keeps a date window out of the filters and checks it is a date", () => {
        expect(validateQuery(model, { metrics: ["photos"], since: "2026-01-09", until: "2026-01-10" })).toMatchObject({ since: "2026-01-09", until: "2026-01-10" })
        expect(() => validateQuery(model, { metrics: ["photos"], since: "last tuesday" })).toThrow(/YYYY-MM-DD/)
        expect(() => validateQuery(model, { metrics: ["photos"], since: "2026-01-10", until: "2026-01-09" })).toThrow(/starts after it ends/)
    })

    it("refuses an operator, an oversized value and too many filters", () => {
        expect(() => validateQuery(model, { metrics: ["photos"], filters: [{ dimension: "city", op: "like", value: "x" }] })).toThrow(/not a comparison/)
        expect(() => validateQuery(model, { metrics: ["photos"], filters: [{ dimension: "city", op: "=", value: "x".repeat(121) }] })).toThrow(/1 to 120/)
        const many = Array.from({ length: 5 }, () => ({ dimension: "city", op: "=", value: "Paris" }))
        expect(() => validateQuery(model, { metrics: ["photos"], filters: many })).toThrow(/At most 4 filters/)
    })

    it("orders only by a metric in the answer, and always limits", () => {
        expect(() => validateQuery(model, { metrics: ["photos"], orderBy: { metric: "average_attendees", direction: "desc" } })).toThrow(/not in the answer/)
        expect(validateQuery(model, { metrics: ["photos"] }).limit).toBe(200)
        expect(validateQuery(model, { metrics: ["photos"], limit: 10_000 }).limit).toBe(200)
        expect(validateQuery(model, { metrics: ["photos"], limit: 5 }).limit).toBe(5)
    })
})

describe("Compiled SQL", () => {
    it("is built from names the model declares, and ends with a limit", () => {
        const { sql, columns } = compile({ metrics: ["photos", "average_attendees"], dimensions: ["city"], orderBy: { metric: "photos", direction: "desc" }, limit: 10 })
        expect(sql).toBe([
            "SELECT city, count(*) AS photos, round(avg(attendees), 2) AS average_attendees",
            "FROM crowd.analyses",
            "GROUP BY city",
            "ORDER BY photos DESC",
            "LIMIT 10",
        ].join("\n"))
        expect(columns).toEqual(["city", "photos", "average_attendees"])
    })

    it("rounds an average to two decimals and leaves counts and sums alone", () => {
        const averaged = compile({ metrics: ["average_attendees", "average_percentage"] })
        expect(averaged.sql).toContain("round(avg(attendees), 2)")
        expect(averaged.sql).toContain("round(avg(percentage), 2)")

        const whole = compile({ metrics: ["photos", "total_attendees", "max_attendees"] })
        expect(whole.sql).toContain("count(*) AS photos")
        expect(whole.sql).toContain("sum(attendees) AS total_attendees")
        expect(whole.sql).toContain("max(attendees) AS max_attendees")
        expect(whole.sql).not.toContain("round(")
    })

    it("buckets a wall clock with no zone conversion", () => {
        const day = compile({ metrics: ["photos"], dimensions: ["captured_at"], bucket: "day", bucketOn: "captured_at" })
        expect(day.sql).toContain("CAST(captured_at AS DATE) AS captured_at_day")
        expect(day.sql).toContain("GROUP BY CAST(captured_at AS DATE)")
        const month = compile({ metrics: ["photos"], dimensions: ["analyzed_at"], bucket: "month", bucketOn: "analyzed_at" })
        expect(month.sql).toContain("date_trunc('month', analyzed_at)")
    })

    it("puts a date window in WHERE, and quotes a filter value rather than pasting it", () => {
        const { sql } = compile({
            metrics: ["photos"],
            since: "2026-01-09",
            until: "2026-01-10",
            filters: [{ dimension: "city", op: "=", value: "O'Hare" }],
        })
        expect(sql).toContain("city = 'O''Hare'")
        expect(sql).toContain("captured_at >= '2026-01-09'")
        expect(sql).toContain("captured_at < date '2026-01-10' + INTERVAL 1 DAY")
    })

    it("re-checks the metric expression instead of trusting the file", () => {
        // A metric is text pasted into a statement, so a wrong one has to fail here.
        for (const expression of ["count(*); drop table x", "avg(attendees) from elsewhere", "unknown(attendees)", "count(2)"]) {
            const broken = { ...model, dataset: { ...model.dataset, metrics: [{ name: "m", description: "d", sql: expression, datatype: null }] } }
            expect(() => compileQuery(broken, validateQuery(broken, { metrics: ["m"] })), expression).toThrow(QueryRefused)
        }
    })

    it("passes its own read-only guard", () => {
        expect(() => assertReadOnly(compile({ metrics: ["photos"], dimensions: ["city"] }).sql)).not.toThrow()
    })
})

describe("Read-only guard", () => {
    it("refuses a write, a second statement, and a scan with no limit", () => {
        expect(() => assertReadOnly("DELETE FROM crowd.analyses LIMIT 1")).toThrow(/not a read|Only SELECT/)
        // Either check may catch the second statement; both refuse it.
        expect(() => assertReadOnly("SELECT 1; select 2 limit 1")).toThrow(/One statement/)
        expect(() => assertReadOnly("SELECT 1; DROP TABLE x")).toThrow(QueryRefused)
        expect(() => assertReadOnly("SELECT count(*) FROM crowd.analyses")).toThrow(/must end with a LIMIT/)
        expect(() => assertReadOnly("SELECT count(*) FROM crowd.analyses LIMIT 1")).not.toThrow()
    })

    it("does not trip over a column that merely contains a banned word", () => {
        // `updated_at` and `model` are fine; the guard matches whole words.
        expect(() => assertReadOnly("SELECT updated_at, model, attendees FROM crowd.analyses LIMIT 5")).not.toThrow()
    })
})

describe("The resolve loop", () => {
    const deps = (answers: unknown[]) => {
        const asked: string[] = []
        const ran: string[] = []
        let turn = 0
        return {
            asked,
            ran,
            deps: {
                askAgent: async (prompt: string) => {
                    asked.push(prompt)
                    const answer = answers[Math.min(turn, answers.length - 1)]
                    turn += 1
                    return answer as never
                },
                runQuery: async (sql: string) => {
                    ran.push(sql)
                    return { columns: ["city", "photos"], rows: [["Paris", 3], [null, 1]], truncated: false }
                },
                validate: validateQuery,
                compile: compileQuery,
                assertReadOnly,
            },
        }
    }

    it("answers with rows and the SQL that produced them", async () => {
        const harness = deps([{ query: { metrics: ["photos"], dimensions: ["city"] } }])
        const outcome = await ask("how many photos per city", model, harness.deps)
        expect(outcome).toMatchObject({ ok: true, columns: ["city", "photos"] })
        if (outcome.ok) {
            expect(outcome.sql).toContain("GROUP BY city")
            expect(outcome.rows).toEqual([["Paris", 3], [null, 1]])
        }
        expect(harness.asked).toHaveLength(1)
    })

    it("returns the model's own refusal instead of guessing", async () => {
        const harness = deps([{ refuse: "This data does not record revenue." }])
        expect(await ask("what revenue did we make", model, harness.deps)).toEqual({ ok: false, reason: "This data does not record revenue." })
        expect(harness.ran).toHaveLength(0)
    })

    it("gives a bad answer one more turn, with the validator's message", async () => {
        const harness = deps([
            { query: { metrics: ["revenue"] } },
            { query: { metrics: ["photos"], dimensions: ["city"] } },
        ])
        const outcome = await ask("how many photos per city", model, harness.deps)
        expect(outcome.ok).toBe(true)
        expect(harness.asked).toHaveLength(2)
        // The correction names the allowed values, which is what makes a retry useful.
        expect(harness.asked[1]).toContain("CORRECTION")
        expect(harness.asked[1]).toContain("average_attendees")
    })

    it("gives up after the allowed turns instead of looping", async () => {
        const harness = deps([{ query: { metrics: ["revenue"] } }])
        const outcome = await ask("revenue", model, harness.deps)
        expect(outcome.ok).toBe(false)
        expect(harness.asked).toHaveLength(MAX_TURNS)
        expect(harness.ran).toHaveLength(0)
    })

    it("reports an unreachable model rather than a query", async () => {
        const outcome = await ask("anything", model, {
            askAgent: async () => { throw new Error("The agent answered 502.") },
            runQuery: vi.fn(), validate: validateQuery, compile: compileQuery, assertReadOnly,
        })
        expect(outcome).toEqual({ ok: false, reason: "The agent answered 502." })
    })
})

describe("The prompt the model receives", () => {
    it("lists every name it may use and nothing else", () => {
        const prompt = resolvePrompt(model.dataset.metrics, model.dataset.fields)
        for (const metric of model.dataset.metrics) expect(prompt).toContain(`- ${metric.name}:`)
        for (const dimension of model.dataset.fields) expect(prompt).toContain(`- ${dimension.name}`)
        expect(prompt).toContain("You do not write SQL")
        expect(prompt).not.toContain("crowd.analyses")
    })

    it("says a bucketed time dimension also belongs in the dimension list", () => {
        // A local 7B model answered "average attendees per day of capture" with
        // dimensions [city, captured_at] and hit the two-dimension limit, so the rule has
        // to be stated rather than implied.
        const prompt = resolvePrompt(model.dataset.metrics, model.dataset.fields)
        expect(prompt).toContain("MUST also appear in \"dimensions\"")
        expect(prompt).toContain("Add a dimension ONLY when the question names a way to group")
    })

    it("carries a worked example that resolves the day-of-capture question", () => {
        const prompt = resolvePrompt(model.dataset.metrics, model.dataset.fields)
        expect(prompt).toContain('"bucketOn": "captured_at"')
        const example = prompt.slice(prompt.indexOf("Examples:"))
        expect(example).toContain("Average attendees per day of capture")
    })
})

beforeEach(() => {
    vi.restoreAllMocks()
})

afterEach(() => {
    vi.restoreAllMocks()
})
