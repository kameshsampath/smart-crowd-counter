import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { loadModel, OSSIE_VERSION, parseModel, parseYaml } from "@/lib/semantic"

describe("YAML subset", () => {
    it("reads nested maps, sequences and block scalars", () => {
        const document = parseYaml(`
# a comment
name: crowd            # trailing comment
version: "0.1.1"
flags:
  - a
  - b
item:
  - name: one
    description: >-
      folded
      text
  - name: two
    description: |
      literal
      lines
quoted: 'it # is not a comment'
`)
        expect(document).toEqual({
            name: "crowd",
            version: "0.1.1",
            flags: ["a", "b"],
            item: [
                { name: "one", description: "folded text" },
                { name: "two", description: "literal\nlines" },
            ],
            quoted: "it # is not a comment",
        })
    })

    it("refuses a line it cannot place rather than dropping it", () => {
        // A silently ignored key is a metric the chat would promise and never answer.
        expect(() => parseYaml("name: x\n  stray: y\n")).toThrow(/unexpected indentation/)
        expect(() => parseYaml("name: x\nnot a mapping\n")).toThrow(/cannot read/)
    })
})

describe("The repository's semantic model", () => {
    it("loads, and every name the app will offer comes from it", async () => {
        const model = await loadModel()
        expect(model.version).toBe(OSSIE_VERSION)
        expect(model.name).toBe("crowd")
        expect(model.dataset.source).toBe("crowd.analyses")
        expect(model.dataset.primaryKey).toEqual(["run_id"])
        expect(model.dataset.metrics.map(metric => metric.name)).toEqual([
            "photos", "average_attendees", "total_attendees", "max_attendees", "average_percentage", "average_latency_ms",
        ])
        expect(model.dataset.fields.filter(field => field.time).map(field => field.name)).toEqual([
            "captured_at", "analyzed_at",
        ])
    })

    it("keeps every metric a single aggregate over a column the table has", async () => {
        const { dataset } = await loadModel()
        // A metric reads numbers, not dimensions: `photos` is count(*), the rest average
        // or sum a column that has no dimension entry, which is the point of the split.
        // Ossie writes a source column as source.column, so the prefix is expected.
        const columns = new Set(["*", "attendees", "hands", "percentage", "latency_ms", "max_dimension"])
        for (const metric of dataset.metrics) {
            const match = metric.sql.match(/^(COUNT|AVG|SUM|MAX|MIN)\((source\.)?([a-z_*]+)\)$/i)
            expect(match, metric.sql).not.toBeNull()
            expect(columns.has(match![3]), `${metric.name} reads ${match![3]}`).toBe(true)
        }
    })
})

describe("Model validation", () => {
    const field = (name: string, extra: Record<string, unknown> = {}) => ({ name, expression: { sql: name }, description: name, ...extra })
    const metric = (name: string, sql: string) => ({ name, expression: { sql }, description: name })
    const base = {
        version: OSSIE_VERSION,
        name: "x",
        datasets: [{
            name: "d",
            source: "t",
            fields: [field("city")],
            metrics: [metric("photos", "COUNT(*)")],
        }],
    }

    it("rejects a shape that would leave the compiler with nothing to build on", () => {
        expect(() => parseModel({ ...base, datasets: [] })).toThrow(/exactly one dataset/)
        expect(() => parseModel({ ...base, datasets: [{ ...base.datasets[0], metrics: [] }] })).toThrow(/no metrics/)
        expect(() => parseModel({ ...base, datasets: [{ ...base.datasets[0], fields: [] }] })).toThrow(/no fields/)
        const missing = { ...base, datasets: [{ ...base.datasets[0], metrics: [{ name: "photos", description: "p" }] }] }
        expect(() => parseModel(missing)).toThrow(/photos expression/)
        // The loader carries the expression through; the compiler's whitelist is what
        // refuses a subquery, so that check is exercised in query.test.ts.
        const wild = { ...base, datasets: [{ ...base.datasets[0], metrics: [metric("x", "(select 1)")] }] }
        expect(parseModel(wild).dataset.metrics[0].sql).toBe("(select 1)")

        // A field and a metric share one namespace in the spec, so a collision is a model
        // the chat could not disambiguate.
        const clash = { ...base, datasets: [{ ...base.datasets[0], metrics: [metric("city", "COUNT(*)")] }] }
        expect(() => parseModel(clash)).toThrow(/both a field and a metric/)
    })
})
