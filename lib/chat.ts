import "server-only"

import { AGENT_TIMEOUT_MS, AGENT_URL } from "./analysis"

/**
 * Ask a question about the analysis history, and answer with rows plus the SQL used.
 *
 * The local model's only job is resolution: pick metric and dimension names out of the
 * semantic model and fill in a small JSON object. It never writes SQL, and it never sees
 * a table name. Everything it returns is validated against the model file, compiled by
 * hand, and checked again before it runs, so a bad answer is a refusal a person can read
 * rather than a statement nobody reviewed.
 */

export type AskOutcome =
    | { ok: true; sql: string; columns: string[]; datatypes: (string | null)[]; rows: unknown[][]; truncated: boolean; question: string }
    | { ok: false; reason: string; sql?: string }

/** How many turns a question gets before the clarification is returned to the person. */
export const MAX_TURNS = 2

export const RESOLVE_PROMPT = `You answer questions about crowd-estimate data. You do not write SQL and you never mention tables.

Return ONE JSON object, nothing else:
{"metrics": ["<metric name>"], "dimensions": ["<dimension name>"], "bucket": "day" | "week" | "month" | null, "bucketOn": "<time dimension name>" | null, "filters": [{"dimension": "<name>", "op": "=" | "!=" | "<" | "<=" | ">" | ">=", "value": "<text or YYYY-MM-DD>"}], "since": "YYYY-MM-DD" | null, "until": "YYYY-MM-DD" | null, "orderBy": {"metric": "<metric name>", "direction": "asc" | "desc"} | null}

Rules:
- Use only the names listed under METRICS and DIMENSIONS. Invent nothing.
- At least one metric, at most four. At most two dimensions, at most four filters.
- Add a dimension ONLY when the question names a way to group or split the answer. Never add one the question did not ask for, and never add a dimension to make a query look richer.
- A day, week or month grouping is "bucket" plus that time dimension in "bucketOn", and that time dimension MUST also appear in "dimensions". Do not put a time dimension in "dimensions" unless it is the bucketed one.
- Any date window goes in "since" and "until", not in "filters".
- If the question cannot be answered with the names listed, return {"refuse": "<one sentence saying what is missing>"}.
- Dates are the camera's own clock, with no time zone.

Examples:
- "Average attendees per day of capture" -> {"metrics": ["average_attendees"], "dimensions": ["captured_at"], "bucket": "day", "bucketOn": "captured_at"}
- "How many photos per city" -> {"metrics": ["photos"], "dimensions": ["city"]}
- "Which city had the busiest single photo" -> {"metrics": ["max_attendees"], "dimensions": ["city"], "orderBy": {"metric": "max_attendees", "direction": "desc"}}
- "How many photos in total" -> {"metrics": ["photos"], "dimensions": []}`

export function resolvePrompt(metrics: { name: string; description: string }[], dimensions: { name: string; description: string; time: boolean }[]): string {
    const metricLines = metrics.map(metric => `- ${metric.name}: ${metric.description}`).join("\n")
    const dimensionLines = dimensions
        .map(dimension => `- ${dimension.name}${dimension.time ? " (time)" : ""}: ${dimension.description}`)
        .join("\n")
    return `${RESOLVE_PROMPT}\n\nMETRICS:\n${metricLines}\n\nDIMENSIONS:\n${dimensionLines}`
}

export type AgentResolution = { query?: unknown; refuse?: string; message?: string }

/**
 * One round trip to the agent, which does the model call and reports what happened.
 *
 * A gauge, not a loop: the agent returns the model's raw JSON, and whether it is usable
 * is decided here, against the model file. Putting the retry in the app means a bad
 * resolution is a validation failure a person can read, not a prompt the agent edited.
 */
export async function askAgent(prompt: string, question: string): Promise<AgentResolution> {
    const response = await fetch(`${AGENT_URL}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, question }),
        signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
    })
    if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error((body as { error?: string } | null)?.error ?? `The agent answered ${response.status}.`)
    }
    return (await response.json()) as AgentResolution
}

/**
 * Resolve a question, compile it, check it, then run it: at most `MAX_TURNS` attempts.
 *
 * The second turn exists because a local model misreads a first time fairly often, and the
 * correction it gets is the validator's own message, which names the allowed values.
 * A refusal from the model is returned as-is: an honest "I cannot answer that" is better
 * than a query that guesses.
 */
export async function ask(
    question: string,
    model: import("./semantic").SemanticModel,
    deps: {
        askAgent: (prompt: string, question: string) => Promise<AgentResolution>
        runQuery: (sql: string, options: { limit: number }) => Promise<{ columns: string[]; rows: unknown[][]; truncated: boolean; error?: string }>
        validate: (model: import("./semantic").SemanticModel, raw: unknown) => import("./query").StructuredQuery
        compile: (model: import("./semantic").SemanticModel, query: import("./query").StructuredQuery) => import("./query").CompiledQuery
        assertReadOnly: (sql: string) => void
    },
): Promise<AskOutcome> {
    const { dataset } = model
    // Ossie declares fields, with `dimension.is_time` as a role flag; the prompt keeps
    // calling the groupable ones dimensions, which is the word a question uses.
    const prompt = resolvePrompt(dataset.metrics, dataset.fields)
    let feedback = ""
    let lastSql: string | undefined

    for (let turn = 1; turn <= MAX_TURNS; turn += 1) {
        let resolution: AgentResolution
        try {
            resolution = await deps.askAgent(feedback ? `${prompt}\n\nCORRECTION: ${feedback}` : prompt, question)
        } catch (error) {
            return { ok: false, reason: error instanceof Error ? error.message : "The model could not be reached." }
        }
        const refusal = typeof resolution.refuse === "string" ? resolution.refuse.trim() : ""
        if (refusal) return { ok: false, reason: refusal }
        try {
            const structured = deps.validate(model, resolution.query)
            const compiled = deps.compile(model, structured)
            deps.assertReadOnly(compiled.sql)
            lastSql = compiled.sql
            const result = await deps.runQuery(compiled.sql, { limit: compiled.limit })
            if (result.error) return { ok: false, reason: result.error, sql: compiled.sql }
            return { ok: true, sql: compiled.sql, columns: result.columns, datatypes: compiled.datatypes, rows: result.rows, truncated: result.truncated, question }
        } catch (error) {
            feedback = error instanceof Error ? error.message : String(error)
            if (turn === MAX_TURNS) {
                return { ok: false, reason: `I could not turn that into a query over this data. ${feedback}`, sql: lastSql }
            }
        }
    }
    return { ok: false, reason: "I could not turn that into a query over this data.", sql: lastSql }
}
