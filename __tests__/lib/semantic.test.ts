import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { loadModel, parseModel, parseYaml } from "@/lib/semantic"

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
        expect(model.version).toBe("0.1.1")
        expect(model.name).toBe("crowd")
        expect(model.dataset.table).toBe("crowd.analyses")
        expect(model.dataset.primaryKey).toBe("run_id")
        expect(model.dataset.metrics.map(metric => metric.name)).toEqual([
            "photos", "average_attendees", "total_attendees", "max_attendees", "average_percentage", "average_latency_ms",
        ])
        expect(model.dataset.dimensions.filter(dimension => dimension.time).map(dimension => dimension.name)).toEqual([
            "captured_at", "analyzed_at",
        ])
    })

    it("keeps every metric a single aggregate over a column the table has", async () => {
        const { dataset } = await loadModel()
        // A metric reads numbers, not dimensions: `photos` is count(*), the rest average
        // or sum a column that has no dimension entry, which is the point of the split.
        const columns = new Set(["*", "attendees", "hands", "percentage", "latency_ms", "max_dimension"])
        for (const metric of dataset.metrics) {
            const match = metric.expression.match(/^(count|avg|sum|max|min)\(([a-z_*]+)\)$/)
            expect(match, metric.expression).not.toBeNull()
            expect(columns.has(match![2]), `${metric.name} reads ${match![2]}`).toBe(true)
        }
    })
})

describe("Model validation", () => {
    const base = {
        version: "0.1.1",
        name: "x",
        datasets: [{
            name: "d",
            table: "t",
            dimensions: [{ name: "city", description: "c" }],
            metrics: [{ name: "photos", description: "p", expression: "count(*)" }],
        }],
    }

    it("rejects a shape that would leave the compiler with nothing to build on", () => {
        expect(() => parseModel({ ...base, datasets: [] })).toThrow(/exactly one dataset/)
        expect(() => parseModel({ ...base, datasets: [{ ...base.datasets[0], metrics: [] }] })).toThrow(/no metrics/)
        expect(() => parseModel({ ...base, datasets: [{ ...base.datasets[0], dimensions: [] }] })).toThrow(/no dimensions/)
        const missing = { ...base, datasets: [{ ...base.datasets[0], metrics: [{ name: "photos", description: "p" }] }] }
        expect(() => parseModel(missing)).toThrow(/photos expression/)
        // A metric expression is a closed vocabulary: a subquery is not a metric.
        const wild = { ...base, datasets: [{ ...base.datasets[0], metrics: [{ name: "x", description: "p", expression: "(select 1)" }] }] }
        expect(parseModel(wild).dataset.metrics[0].expression).toBe("(select 1)")
    })
})
