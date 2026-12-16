import "server-only"
import { spawn } from "node:child_process"
import path from "node:path"
import { icebergConfig } from "./iceberg"

/**
 * Run the compiled statement, read-only, and return its rows.
 *
 * The query crosses a process boundary like the writer does: `scripts/iceberg/sql.py`
 * attaches the catalog and executes one statement. The app hands it a statement this
 * repo compiled, never one a model produced, and the script refuses anything that is not
 * a single `SELECT` as well. The rows come back as JSON on stdout, so a diagnostic on
 * stderr never becomes data.
 */

export type QueryResult = {
    columns: string[]
    rows: unknown[][]
    truncated: boolean
    query: string
    error?: string
}

export type RunOptions = {
    timeoutMs?: number
    limit?: number
}

const DEFAULT_TIMEOUT_MS = 120_000

export function sqlScript(): string {
    return path.join(process.cwd(), "scripts", "iceberg", "sql.py")
}

function interpreter(python: string | null, duckdbVersion: string): string[] {
    return python
        ? [python]
        : ["uv", "run", "--with", `duckdb==${duckdbVersion}`, "python"]
}

/**
 * Execute one read-only statement.
 *
 * A timeout kills the child rather than waiting: at this size a slow query means something
 * is wrong with the catalog, and a page load must not hang on it.
 */
export async function runQuery(sql: string, options: RunOptions = {}): Promise<QueryResult> {
    const config = icebergConfig()
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const command = [...interpreter(config.python, config.duckdbVersion), sqlScript()]
    const input = JSON.stringify({ sql, limit: Math.trunc(options.limit ?? 200) })

    const result = await new Promise<QueryResult>((resolve, reject) => {
        const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: process.env })
        const out: string[] = []
        const err: string[] = []
        const timer = setTimeout(() => {
            child.kill("SIGKILL")
            resolve({ columns: [], rows: [], truncated: false, query: sql, error: `The query did not finish in ${timeoutMs} ms.` })
        }, timeoutMs)
        timer.unref?.()
        const finish = (callback: () => void) => {
            clearTimeout(timer)
            callback()
        }
        child.stdout?.on("data", chunk => out.push(String(chunk)))
        child.stderr?.on("data", chunk => err.push(String(chunk)))
        child.on("error", error => finish(() => reject(error)))
        child.on("close", code => finish(() => {
            if (code !== 0) {
                resolve({ columns: [], rows: [], truncated: false, query: sql, error: lastLine(err.join("")) || `The query exited ${code}.` })
                return
            }
            try {
                const parsed = JSON.parse(out.join("")) as Partial<QueryResult>
                resolve({
                    columns: Array.isArray(parsed.columns) ? parsed.columns : [],
                    rows: Array.isArray(parsed.rows) ? parsed.rows : [],
                    truncated: Boolean(parsed.truncated),
                    query: sql,
                })
            } catch (_error) {
                resolve({ columns: [], rows: [], truncated: false, query: sql, error: "The query returned nothing readable." })
            }
        }))
        child.stdin?.on("error", () => undefined)
        child.stdin?.end(input)
    })
    return result
}

function lastLine(text: string): string {
    const lines = text.trim().split(/\r?\n/).filter(Boolean)
    return lines.length ? lines[lines.length - 1].slice(0, 400) : ""
}
