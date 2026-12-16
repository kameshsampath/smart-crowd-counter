import "server-only"
import { spawn } from "node:child_process"
import path from "node:path"
import { normalizeAnalysis, percentageOf } from "./crowd"
import { parseEndpoint } from "./storage"

/**
 * The analysis history: one row per model run, appended to an Apache Iceberg table.
 *
 * The JSON cache stays the fast path and the source of truth for the dashboard. This
 * module writes alongside it, and is off by default: a clone with no table bucket
 * behaves exactly as it did before the table existed. It cannot fail a request either
 * — every error is logged and dropped, because losing history is cheaper than losing
 * an answer.
 *
 * DuckDB is the writer (see `scripts/iceberg/analyses.py`), spawned per batch. One
 * multi-row `INSERT` is one commit; a commit per photo would lose the catalog's
 * compare-and-swap race under load, which is why rows queue and flush together.
 */

export type AgentStamp = {
    provider: string | null
    model: string | null
    maxDimension: number | null
}

export type AnalysisRow = {
    run_id: string
    photo_path: string
    /** The camera's wall clock, "2026-01-09T09:00:00", or null when the file has no date. */
    captured_at: string | null
    /** Reverse-geocoded city, or null without GPS or a geocoder answer. Second key. */
    city: string | null
    /** When the model ran, which is a real instant and is stored as UTC. */
    analyzed_at: string
    provider: string | null
    model: string | null
    max_dimension: number | null
    prompt_version: string | null
    attendees: number | null
    hands: number | null
    percentage: number | null
    caption: string | null
    latency_ms: number | null
}

export type IcebergConfig = {
    enabled: boolean
    bucket: string
    catalogUri: string
    namespace: string
    batchSize: number
    writeTimeoutMs: number
    /** Set to skip `uv` and use an interpreter that already has duckdb installed. */
    python: string | null
    duckdbVersion: string
    script: string
}

function numberFrom(value: string | undefined, fallback: number): number {
    const parsed = Math.trunc(Number(value))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function icebergConfig(): IcebergConfig {
    const { endPoint, port, useSSL } = parseEndpoint()
    return {
        enabled: (process.env.ICEBERG_ENABLED ?? "false").trim().toLowerCase() === "true",
        bucket: process.env.S3_ICEBERG_BUCKET ?? "warehouse",
        // The client appends /v1 itself and reads the per-bucket prefix from the
        // catalog, so this is the bare path and not .../iceberg/v1/<bucket>.
        catalogUri: process.env.ICEBERG_CATALOG_URI ?? `${useSSL ? "https" : "http"}://${endPoint}:${port}/iceberg`,
        namespace: process.env.ICEBERG_NAMESPACE ?? "crowd",
        batchSize: numberFrom(process.env.ICEBERG_BATCH_SIZE, 12),
        writeTimeoutMs: numberFrom(process.env.ICEBERG_WRITE_TIMEOUT_MS, 120_000),
        python: process.env.ICEBERG_PYTHON?.trim() || null,
        duckdbVersion: process.env.DUCKDB_VERSION ?? "1.5.5",
        script: path.join(process.cwd(), "scripts", "iceberg", "analyses.py"),
    }
}

/** A timestamp column value: an instant, written as UTC with no zone suffix. */
export function stampOf(date: Date): string {
    return date.toISOString().slice(0, 19)
}

/**
 * One row, shaped from what the app actually knows.
 *
 * The counts come through the same normalisation the dashboard uses, so a row cannot
 * disagree with the card it sits behind. `captured_at` is passed through untouched:
 * the manifest holds the true date for a synthetic photo, and the column holds only
 * what the file could say, so the two are joined on `photo_path` rather than blended.
 */
export function analysisRow(input: {
    runId: string
    photoPath: string
    capturedAt: string | null
    city: string | null
    analyzedAt: Date
    promptVersion: string | null
    agent: AgentStamp
    latencyMs: number | null
    analysis: unknown
}): AnalysisRow {
    const { attendees, hands, caption } = normalizeAnalysis(input.analysis)
    return {
        run_id: input.runId,
        photo_path: input.photoPath,
        captured_at: input.capturedAt,
        city: input.city,
        analyzed_at: stampOf(input.analyzedAt),
        provider: input.agent.provider,
        model: input.agent.model,
        max_dimension: input.agent.maxDimension,
        prompt_version: input.promptVersion,
        attendees,
        hands,
        percentage: percentageOf(attendees, hands),
        caption,
        latency_ms: input.latencyMs,
    }
}

let queue: AnalysisRow[] = []
let chain: Promise<void> = Promise.resolve()

/** Rows waiting for their batch. Exposed for tests and for the route's own claim. */
export function queuedRows(): number {
    return queue.length
}

/**
 * Queue one row, and commit early once the batch is full.
 *
 * A full page of twelve analyses therefore lands as one commit, which is the point:
 * a commit is a compare-and-swap on the table, and one per photo would not survive
 * concurrent writers. The caller also schedules a flush after the response, so a
 * partly filled batch still lands.
 */
export function recordAnalysis(row: AnalysisRow): void {
    const config = icebergConfig()
    if (!config.enabled) return
    queue.push(row)
    if (queue.length >= config.batchSize) void flushIceberg()
}

/**
 * Commit whatever is queued, one statement for the whole batch.
 *
 * Flushes are chained so two batches cannot interleave: the catalog commits with
 * compare-and-swap, and a losing writer gets a retryable conflict.
 */
export function flushIceberg(): Promise<void> {
    const rows = queue.splice(0)
    if (!rows.length) return chain
    chain = chain.then(() => writeBatch(rows))
    return chain
}

async function writeBatch(rows: AnalysisRow[]): Promise<void> {
    try {
        await runWriter(rows)
    } catch (error) {
        console.error(`[iceberg] appending ${rows.length} row(s) failed; the JSON cache still answers`, error)
    }
}

function writerCommand(config: IcebergConfig): string[] {
    const tail = [config.script, "append"]
    return config.python
        ? [config.python, ...tail]
        : ["uv", "run", "--with", `duckdb==${config.duckdbVersion}`, "python", ...tail]
}

function runWriter(rows: AnalysisRow[]): Promise<void> {
    const config = icebergConfig()
    const [command, ...args] = writerCommand(config)
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env })
        const stderr: string[] = []
        const timer = setTimeout(() => {
            child.kill("SIGKILL")
            reject(new Error(`the writer did not finish in ${config.writeTimeoutMs}ms`))
        }, config.writeTimeoutMs)
        timer.unref?.()
        const finish = (callback: () => void) => {
            clearTimeout(timer)
            callback()
        }
        child.stdout?.on("data", () => { /* the summary is for humans, not the app */ })
        child.stderr?.on("data", chunk => stderr.push(String(chunk)))
        child.on("error", error => finish(() => reject(error)))
        child.on("close", code => finish(() => {
            if (code === 0) resolve()
            else reject(new Error(`writer exited ${code}: ${stderr.join("").slice(-2000)}`))
        }))
        // A writer that dies early (no duckdb, no uv) closes the pipe under us; the
        // exit code carries the reason, so the EPIPE is not worth reporting twice.
        child.stdin?.on("error", () => {})
        child.stdin?.end(JSON.stringify(rows))
    })
}
