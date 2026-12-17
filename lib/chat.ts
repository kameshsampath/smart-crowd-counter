import "server-only"

import { AGENT_TIMEOUT_MS, AGENT_URL } from "./analysis"

/**
 * Ask a question about the analysis history, and answer with rows plus the SQL used.
 *
 * The semantic layer is not in this app any more. `agent/` owns it: it loads
 * `semantic/crowd.yaml` with the vendored Apache Ossie SDK, lets the local model pick
 * names out of it, validates every name, compiles one statement by hand and proves it is
 * a single read with `assert_read_only`. What arrives here is therefore already a
 * statement this repo is willing to run, so this module does not compile or validate
 * anything: it posts the question, checks the shape of the answer, and hands the
 * statement to the runner.
 *
 * The SQL still travels back with the rows on purpose. An answer a person cannot audit
 * is a claim, and the panel shows the statement under every result.
 */

export type AskOutcome =
    | { ok: true; sql: string; columns: string[]; datatypes: (string | null)[]; rows: unknown[][]; truncated: boolean; question: string }
    | { ok: false; reason: string; sql?: string }

/** What the agent returns: a compiled statement, a refusal, or a transport error. */
type AgentAnswer = {
    question?: string
    sql?: string
    columns?: unknown
    datatypes?: unknown
    refuse?: string
    error?: string
}

/**
 * A guard on deserialisation, not a semantic check.
 *
 * The agent has already validated and compiled; re-checking the SQL here would be a
 * second compiler, which is exactly what moving the layer to `agent/` removed. This
 * only makes sure a 200 that is not a shape we understand becomes a readable failure
 * rather than a rendered `undefined`. A statement it does accept still crosses the
 * runner's own check, in the process that holds the connection.
 */
function shapeOf(answer: AgentAnswer): { sql: string; columns: string[]; datatypes: (string | null)[] } | null {
    if (typeof answer.sql !== "string" || !answer.sql.trim()) return null
    if (!Array.isArray(answer.columns)) return null
    const datatypes = Array.isArray(answer.datatypes) ? answer.datatypes : []
    return {
        sql: answer.sql,
        columns: answer.columns.map(String),
        datatypes: datatypes.length === answer.columns.length ? datatypes.map(value => (value === null ? null : String(value))) : answer.columns.map(() => null),
    }
}

export async function ask(
    question: string,
    deps: {
        askAgent: (question: string) => Promise<AgentAnswer>
        runQuery: (sql: string, options: { limit: number }) => Promise<{ columns: string[]; rows: unknown[][]; truncated: boolean; error?: string }>
    },
): Promise<AskOutcome> {
    let answer: AgentAnswer
    try {
        answer = await deps.askAgent(question)
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : "The model could not be reached." }
    }

    const refusal = typeof answer.refuse === "string" ? answer.refuse.trim() : ""
    if (refusal) return { ok: false, reason: refusal }

    const shaped = shapeOf(answer)
    if (!shaped) return { ok: false, reason: "The agent did not answer with a query." }

    let result: Awaited<ReturnType<typeof deps.runQuery>>
    try {
        result = await deps.runQuery(shaped.sql, { limit: 200 })
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : "The query could not run.", sql: shaped.sql }
    }
    if (result.error) return { ok: false, reason: result.error, sql: shaped.sql }

    return {
        ok: true,
        sql: shaped.sql,
        // The agent's columns are the compiled query's; the runner reports its own. They
        // agree, and the agent's are the ones the semantic model declared types for.
        columns: result.columns.length ? result.columns : shaped.columns,
        datatypes: shaped.datatypes,
        rows: result.rows,
        truncated: result.truncated,
        question,
    }
}

/** Post one question to the agent, which compiles it and returns the statement. */
export async function askAgent(question: string): Promise<AgentAnswer> {
    const response = await fetch(`${AGENT_URL}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
        signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
    })
    const body = (await response.json().catch(() => null)) as AgentAnswer | null
    if (!response.ok) throw new Error(body?.error ?? `The agent answered ${response.status}.`)
    if (!body) throw new Error("The agent returned nothing readable.")
    return body
}
