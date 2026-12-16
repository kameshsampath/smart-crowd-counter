import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const spawn = vi.hoisted(() => vi.fn())

vi.mock("server-only", () => ({}))
vi.mock("node:child_process", () => ({ spawn }))

import { analysisRow, flushIceberg, icebergConfig, queuedRows, recordAnalysis } from "@/lib/iceberg"

type Handler = (argument?: unknown) => void

type FakeChild = {
    stdinPayload: string
    stdin: { on: (event: string, handler: Handler) => void; end: (chunk: string) => void }
    stdout: { on: (event: string, handler: Handler) => void }
    stderr: { on: (event: string, handler: Handler) => void }
    on: (event: string, handler: Handler) => void
    kill: ReturnType<typeof vi.fn>
    emit: (event: string, argument?: unknown) => void
}

/** A child that reports `code` once the parent closes its stdin, like the writer does. */
function fakeChild(code: number | null = 0, stderrText = ""): FakeChild {
    const handlers: Record<string, Handler[]> = {}
    const register = (event: string, handler: Handler) => { (handlers[event] ??= []).push(handler) }
    const emit = (event: string, argument?: unknown) => (handlers[event] ?? []).slice().forEach(handler => handler(argument))
    const child: FakeChild = {
        stdinPayload: "",
        stdin: {
            on: () => undefined,
            end(chunk: string) {
                child.stdinPayload = chunk
                queueMicrotask(() => {
                    if (stderrText) emit("stderr", stderrText)
                    emit("close", code)
                })
            },
        },
        stdout: { on: () => undefined },
        stderr: { on: register },
        on: register,
        kill: vi.fn(),
        emit,
    }
    return child
}

const row = (index = 0) => analysisRow({
    runId: `run-${index}`,
    photoPath: `photo-${index}.jpg`,
    capturedAt: "2026-01-09T09:00:00",
    city: "Bengaluru",
    analyzedAt: new Date("2026-12-16T10:00:00Z"),
    promptVersion: "90e862a9591b",
    agent: { provider: "lmstudio", model: "qwen/qwen2.5-vl-7b", maxDimension: 1280 },
    latencyMs: 4200,
    analysis: { total_attendees: 12, raised_hands: 3, caption: "Twelve people" },
})

beforeEach(() => {
    spawn.mockReset()
    spawn.mockImplementation(() => fakeChild())
    vi.stubEnv("ICEBERG_ENABLED", "true")
})

afterEach(async () => {
    // Drain whatever a test left queued so the next one starts from an empty queue.
    await flushIceberg()
    vi.unstubAllEnvs()
})

describe("Iceberg configuration", () => {
    it("is off unless asked for, and points at the stack's own catalog", () => {
        vi.stubEnv("ICEBERG_ENABLED", undefined as unknown as string)
        delete process.env.ICEBERG_ENABLED
        const config = icebergConfig()
        expect(config.enabled).toBe(false)
        expect(config.bucket).toBe("warehouse")
        expect(config.namespace).toBe("crowd")
        expect(config.catalogUri).toBe("http://localhost:9000/iceberg")
        expect(config.batchSize).toBe(12)
        expect(config.duckdbVersion).toBe("1.5.5")
    })

    it("takes the catalog URI, batch size and interpreter from the environment", () => {
        vi.stubEnv("ICEBERG_CATALOG_URI", "https://catalog.example.com/iceberg")
        vi.stubEnv("ICEBERG_BATCH_SIZE", "4")
        vi.stubEnv("ICEBERG_PYTHON", "/opt/venv/bin/python")
        const config = icebergConfig()
        expect(config.catalogUri).toBe("https://catalog.example.com/iceberg")
        expect(config.batchSize).toBe(4)
        expect(config.python).toBe("/opt/venv/bin/python")
    })

    it("falls back to a sane batch size when the value is junk", () => {
        for (const junk of ["nonsense", "0", "-3"]) {
            vi.stubEnv("ICEBERG_BATCH_SIZE", junk)
            expect(icebergConfig().batchSize, junk).toBe(12)
        }
    })

    it("uses the bare catalog path, not the per-bucket one", () => {
        // The client appends /v1 and reads the prefix from the catalog's own config, so
        // a URI ending in /v1/<bucket> would be one prefix too many.
        expect(icebergConfig().catalogUri).not.toContain("/v1")
    })
})

describe("Analysis rows", () => {
    it("carries the camera clock through unchanged, null included", () => {
        const undated = analysisRow({
            runId: "run-1",
            photoPath: "no-datetime.jpg",
            capturedAt: null,
            city: null,
            analyzedAt: new Date("2026-12-16T05:30:45.123Z"),
            promptVersion: null,
            agent: { provider: null, model: null, maxDimension: null },
            latencyMs: null,
            analysis: { total_attendees: 7 },
        })
        expect(undated.captured_at).toBeNull()
        expect(undated.city).toBeNull()
        // analyzed_at is a real instant, so it is stamped in UTC with no conversion.
        expect(undated.analyzed_at).toBe("2026-12-16T05:30:45")
        expect(undated).toMatchObject({
            run_id: "run-1", photo_path: "no-datetime.jpg",
            attendees: 7, hands: null, percentage: null, latency_ms: null,
        })
    })

    it("normalises counts the way the dashboard does", () => {
        const shaped = analysisRow({
            runId: "run-1",
            photoPath: "photo.jpg",
            capturedAt: "2026-01-09T09:00:00",
            city: "Bengaluru",
            analyzedAt: new Date("2026-12-16T10:00:00Z"),
            promptVersion: "90e862a9591b",
            agent: { provider: "lmstudio", model: "qwen/qwen2.5-vl-7b", maxDimension: 1280 },
            latencyMs: 4200,
            // More hands than people is a model error, not a fact: the count is dropped.
            analysis: { total_attendees: 10, raised_hands: 12, caption: "  A crowd  " },
        })
        expect(shaped).toMatchObject({ attendees: 10, hands: null, percentage: null, caption: "A crowd", latency_ms: 4200 })
    })

    it("computes the percentage from the counts it stored", () => {
        const shaped = analysisRow({
            runId: "run-1",
            photoPath: "photo.jpg",
            capturedAt: null,
            city: "Bengaluru",
            analyzedAt: new Date("2026-12-16T10:00:00Z"),
            promptVersion: "90e862a9591b",
            agent: { provider: "lmstudio", model: "qwen/qwen2.5-vl-7b", maxDimension: 1280 },
            latencyMs: 10,
            analysis: { total_attendees: 40, raised_hands: 10 },
        })
        expect(shaped.percentage).toBe(25)
    })
})

describe("Batched writing", () => {
    it("writes nothing while the table is switched off", async () => {
        vi.stubEnv("ICEBERG_ENABLED", "false")
        recordAnalysis(row(0))
        recordAnalysis(row(1))
        await flushIceberg()
        expect(queuedRows()).toBe(0)
        expect(spawn).not.toHaveBeenCalled()
    })

    it("commits a full batch as one statement, not one per row", async () => {
        vi.stubEnv("ICEBERG_BATCH_SIZE", "2")
        recordAnalysis(row(0))
        recordAnalysis(row(1))
        await flushIceberg()

        expect(spawn).toHaveBeenCalledTimes(1)
        const payload = JSON.parse((spawn.mock.results[0].value as FakeChild).stdinPayload)
        expect(payload).toHaveLength(2)
        expect(payload.map((entry: { run_id: string }) => entry.run_id)).toEqual(["run-0", "run-1"])
    })

    it("flushes a partial batch on demand, and the queue drains", async () => {
        recordAnalysis(row(0))
        expect(queuedRows()).toBe(1)
        expect(spawn).not.toHaveBeenCalled()

        await flushIceberg()
        expect(queuedRows()).toBe(0)
        expect(JSON.parse((spawn.mock.results[0].value as FakeChild).stdinPayload)).toHaveLength(1)
    })

    it("does not spawn for an empty queue", async () => {
        await flushIceberg()
        expect(spawn).not.toHaveBeenCalled()
    })

    it("runs the writer through uv with the pinned duckdb version", async () => {
        recordAnalysis(row(0))
        await flushIceberg()
        const [command, args] = spawn.mock.calls[0]
        expect(command).toBe("uv")
        expect(args.slice(0, 4)).toEqual(["run", "--with", "duckdb==1.5.5", "python"])
        expect(args[4]).toMatch(/scripts[\\/]iceberg[\\/]analyses\.py$/)
        expect(args[5]).toBe("append")
    })

    it("keeps the JSON cache answering when the writer fails", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
        spawn.mockImplementation(() => fakeChild(1, "duckdb: catalog unreachable"))

        recordAnalysis(row(0))
        // A failed append is logged and swallowed: history is lost, the page is not.
        await expect(flushIceberg()).resolves.toBeUndefined()
        expect(error).toHaveBeenCalled()
        expect(queuedRows()).toBe(0)
        error.mockRestore()
    })

    it("survives a missing interpreter", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
        const child = fakeChild()
        child.stdin.end = () => queueMicrotask(() => child.emit("error", new Error("spawn uv ENOENT")))
        spawn.mockImplementation(() => child)

        recordAnalysis(row(0))
        await expect(flushIceberg()).resolves.toBeUndefined()
        expect(error).toHaveBeenCalled()
        error.mockRestore()
    })
})
