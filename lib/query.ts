import "server-only"

import type { Dataset, Field, Metric, SemanticModel } from "./semantic"

/**
 * A question compiled into SQL over the semantic model, and the checks that let it run.
 *
 * The model never writes SQL. It fills in a small structure whose every field must be a
 * name the model file declares, and this module turns that structure into one statement
 * by pasting validated identifiers and nothing else. The statement is then checked again
 * against a read-only allowlist before anything executes it, so a mistake here is a
 * refused query rather than a query that writes.
 */

export type StructuredQuery = {
    metrics: string[]
    dimensions: string[]
    /** A time-bucket on a `time: true` dimension, when the question asks for one. */
    bucket: "day" | "week" | "month" | null
    bucketOn: string | null
    filters: { dimension: string; op: "=" | "!=" | "<" | "<=" | ">" | ">="; value: string }[]
    since: string | null
    until: string | null
    orderBy: { metric: string; direction: "asc" | "desc" } | null
    limit: number | null
}

/**
 * `datatypes` runs parallel to `columns`: the type each came from in the semantic model,
 * or null for a dimension, whose values are text or dates as stored. It travels with the
 * result so a renderer can format from the model rather than from a name.
 */
export type CompiledQuery = { sql: string; columns: string[]; datatypes: (string | null)[]; limit: number }

export const MAX_ROWS = 200
export const MAX_FILTERS = 4
export const MAX_DIMENSIONS = 2
export const MAX_METRICS = 4
/** Aggregates and columns a read-only statement may name. Nothing else is allowed. */
const AGGREGATES = new Set(["count", "avg", "sum", "max", "min"])

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const NUMBER = /^-?\d+(\.\d+)?$/

export class QueryRefused extends Error {}

function refuse(message: string): never {
    throw new QueryRefused(message)
}

function quote(value: string): string {
    // Only single-quoted strings are ever emitted for data, and the value is not
    // interpreted; doubling the quote is what SQL requires.
    return `'${value.replace(/'/g, "''")}'`
}

function metricNamed(dataset: Dataset, name: unknown): Metric {
    const metric = dataset.metrics.find(candidate => candidate.name === name)
    if (!metric) refuse(`"${String(name)}" is not one of the metrics this model offers: ${dataset.metrics.map(m => m.name).join(", ")}`)
    return metric
}

/**
 * The dimensions a question may group by: every declared field. Ossie keeps `dimension`
 * as an optional role object on a field rather than a separate list, but "the fields you
 * can group by" is what a question means, so the query side keeps that word.
 */
function dimensionsOf(dataset: Dataset): Field[] {
    return dataset.fields
}

function dimensionNamed(dataset: Dataset, name: unknown): Field {
    const dimension = dimensionsOf(dataset).find(candidate => candidate.name === name)
    if (!dimension) refuse(`"${String(name)}" is not one of the dimensions this model offers: ${dimensionsOf(dataset).map(d => d.name).join(", ")}`)
    return dimension
}

/**
 * Validate a structured query against the model, refusing anything it cannot express.
 *
 * Refusing is the job: a question the model cannot map onto a declared metric or
 * dimension is answered by saying so, not by inventing an expression. Nulls are named
 * too, because a null group in a result is a fact about the data (a photo with no city,
 * one with no date) and not an accident.
 */
export function validateQuery(model: SemanticModel, raw: unknown): StructuredQuery {
    const { dataset } = model
    if (!raw || typeof raw !== "object") refuse("The question did not resolve to a query.")
    const input = raw as Record<string, unknown>

    const metrics = (Array.isArray(input.metrics) ? input.metrics : []).map(name => metricNamed(dataset, name).name)
    if (!metrics.length) refuse("The question names no metric. Ask for a count, an average or a total.")
    if (metrics.length > MAX_METRICS) refuse(`At most ${MAX_METRICS} metrics per question.`)
    if (new Set(metrics).size !== metrics.length) refuse("The same metric is listed twice.")

    const dimensions = (Array.isArray(input.dimensions) ? input.dimensions : []).map(name => dimensionNamed(dataset, name).name)
    if (dimensions.length > MAX_DIMENSIONS) refuse(`At most ${MAX_DIMENSIONS} dimensions per question.`)

    const bucket = input.bucket === "day" || input.bucket === "week" || input.bucket === "month" ? input.bucket : null
    const bucketOn = bucket ? dimensionNamed(dataset, input.bucketOn).name : null
    if (bucket && !dimensionsOf(dataset).find(dimension => dimension.name === bucketOn)?.time) {
        refuse(`"${String(input.bucketOn)}" is not a time dimension, so it cannot be bucketed.`)
    }

    const filters = (Array.isArray(input.filters) ? input.filters : []).slice(0, MAX_FILTERS + 1).map(entry => {
        const filter = (entry ?? {}) as Record<string, unknown>
        const dimension = dimensionNamed(dataset, filter.dimension)
        const op = filter.op
        if (op !== "=" && op !== "!=" && op !== "<" && op !== "<=" && op !== ">" && op !== ">=") {
            refuse(`"${String(op)}" is not a comparison this model allows: =, !=, <, <=, >, >=`)
        }
        const value = String(filter.value ?? "").trim()
        if (!value || value.length > 120) refuse("A filter value must be 1 to 120 characters.")
        // A time dimension compares as a date; everything else as text, unless the value
        // is numeric, which is how prompt versions and run ids are filtered today.
        if (dimension.time && !DATE.test(value)) refuse(`"${value}" is not a date (YYYY-MM-DD) for ${dimension.name}.`)
        if (dimension.time && op !== "=" && op !== "!=" && op !== "<" && op !== "<=" && op !== ">" && op !== ">=") {
            refuse("A time filter takes a comparison.")
        }
        return { dimension: dimension.name, op, value } as StructuredQuery["filters"][number]
    })
    if (filters.length > MAX_FILTERS) refuse(`At most ${MAX_FILTERS} filters per question.`)

    const date = (value: unknown, what: string): string | null => {
        if (value === null || value === undefined || value === "") return null
        if (typeof value !== "string" || !DATE.test(value)) refuse(`${what} must be a date (YYYY-MM-DD).`)
        return value
    }
    const since = date(input.since, "since")
    const until = date(input.until, "until")
    if (since && until && since > until) refuse("The window starts after it ends.")

    const orderInput = input.orderBy as Record<string, unknown> | null | undefined
    const orderBy = orderInput
        ? {
            metric: metricNamed(dataset, orderInput.metric).name,
            direction: orderInput.direction === "asc" ? "asc" as const : "desc" as const,
        }
        : null
    if (orderBy && !metrics.includes(orderBy.metric)) refuse(`Cannot order by ${orderBy.metric}: it is not in the answer.`)

    const requestedLimit = Math.trunc(Number(input.limit))
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, MAX_ROWS) : MAX_ROWS

    return { metrics, dimensions, bucket, bucketOn, filters, since, until, orderBy, limit }
}

/**
 * Compile the validated structure into one statement.
 *
 * Every piece pasted here came out of the model file or was checked against it, so the
 * only untrusted text in the result is a filter value, and that goes into a quoted
 * literal. `LIMIT` is always present: a question with no limit is a catalog scan.
 */
export function compileQuery(model: SemanticModel, query: StructuredQuery): CompiledQuery {
    const { dataset } = model
    const select: string[] = []
    const columns: string[] = []
    const group: string[] = []

    const datatypes: (string | null)[] = []
    for (const name of query.dimensions) {
        if (query.bucket && query.bucketOn === name) {
            const dimension = dimensionNamed(dataset, name)
            const expression = bucketExpression(query.bucket, dimension.name)
            select.push(`${expression} AS ${dimension.name}_${query.bucket}`)
            columns.push(`${dimension.name}_${query.bucket}`)
            datatypes.push(dimension.datatype)
            group.push(expression)
            continue
        }
        const dimension = dimensionNamed(dataset, name)
        select.push(dimension.name)
        columns.push(dimension.name)
        datatypes.push(dimension.datatype)
        group.push(dimension.name)
    }

    for (const name of query.metrics) {
        const metric = metricNamed(dataset, name)
        const expression = checkedExpression(metric.sql)
        // An average is the only aggregate here that can land on a long tail of decimals,
        // and a row of 17.253333333 reads as false precision for an AI estimate. Two
        // decimals; counts and sums are integers and are left alone.
        select.push(`${expression.startsWith("avg(") ? `round(${expression}, 2)` : expression} AS ${metric.name}`)
        columns.push(metric.name)
        datatypes.push(metric.datatype)
    }

    const where: string[] = []
    for (const filter of query.filters) {
        const dimension = dimensionNamed(dataset, filter.dimension)
        where.push(`${dimension.name} ${filter.op} ${literalFor(dimension.time, filter.value)}`)
    }
    if (query.since) where.push(`${timeColumnForWindow(dataset, query)} >= ${quote(query.since)}`)
    if (query.until) where.push(`${timeColumnForWindow(dataset, query)} < date ${quote(query.until)} + INTERVAL 1 DAY`)
    if (query.bucketOn && !query.dimensions.includes(query.bucketOn)) {
        // A window on a time column the answer does not group by still narrows the scan.
        where.push(`${query.bucketOn} IS NOT NULL`)
    }

    // validateQuery always fills the limit, but the type says it may be absent, and a
    // statement without one is a catalog scan: default it here rather than assume.
    const limit = query.limit ?? MAX_ROWS
    let sql = `SELECT ${select.join(", ")}\nFROM ${dataset.source}`
    if (where.length) sql += `\nWHERE ${where.join("\n  AND ")}`
    if (group.length) sql += `\nGROUP BY ${group.join(", ")}`
    if (query.orderBy) sql += `\nORDER BY ${query.orderBy.metric} ${query.orderBy.direction.toUpperCase()}`
    sql += `\nLIMIT ${limit}`
    return { sql, columns, datatypes, limit }
}

function bucketExpression(bucket: "day" | "week" | "month", column: string): string {
    // A wall clock has no zone, so no conversion is involved: the truncation is the day
    // or week a person means, not an instant in some other hemisphere.
    if (bucket === "day") return `CAST(${column} AS DATE)`
    return `date_trunc(${quote(bucket)}, ${column})`
}

function timeColumnForWindow(dataset: Dataset, query: StructuredQuery): string {
    const column = query.bucketOn
        ?? dimensionsOf(dataset).find(dimension => dimension.time)?.name
        ?? refuse("A date window needs a time dimension in the model.")
    return dimensionNamed(dataset, column).name
}

function literalFor(time: boolean, value: string): string {
    if (time) return `date ${quote(value)}`
    if (NUMBER.test(value)) return value
    return quote(value)
}

/**
 * A metric expression, re-checked rather than trusted.
 *
 * The model file is reviewed, but a metric is still text pasted into a statement, so it
 * has to be one aggregate call over an identifier. Anything else is refused at compile
 * time, which is what makes "the model cannot write SQL" true even if the YAML is wrong.
 */
export function checkedExpression(expression: string): string {
    // Ossie writes a source column as `source.column`, so the prefix is accepted and then
    // dropped: the statement reads the dataset's own relation, where the column is bare.
    const match = expression.trim().match(/^(count|avg|sum|max|min)\(\s*((?:source\.)?\*|[a-z_][a-z0-9_]*|source\.[a-z_][a-z0-9_]*)\s*\)$/i)
    if (!match) throw new QueryRefused(`"${expression}" is not a single aggregate over one column.`)
    const aggregate = match[1].toLowerCase()
    const column = match[2].replace(/^source\./, "")
    if (!AGGREGATES.has(aggregate)) throw new QueryRefused(`"${aggregate}" is not an allowed aggregate.`)
    if (column !== "*" && !IDENTIFIER.test(column)) throw new QueryRefused(`"${column}" is not a column name.`)
    return `${aggregate}(${column})`
}

/**
 * The guard before execution: one statement, read-only, and only what the semantic
 * model can produce. It repeats the compiler's promises because that is what a second
 * line of defence is for.
 */
export function assertReadOnly(sql: string): void {
    const lowered = sql.toLowerCase()
    const banned = ["insert", "update", "delete", "merge", "drop", "create", "alter", "attach", "detach", "copy", "install", "load", "export", "import", "pragma", "call", "set ", "vacuum", "checkpoint", "truncate"]
    for (const word of banned) {
        if (new RegExp(`(^|[^a-z_])${word.trim()}([^a-z_]|$)`).test(lowered)) refuse(`The statement contains "${word.trim()}", which is not a read.`)
    }
    if (lowered.includes(";")) refuse("One statement at a time.")
    if (!lowered.trimStart().startsWith("select ")) refuse("Only SELECT statements are allowed.")
    if (!/\blimit \d+$/.test(lowered.trimEnd())) refuse("The statement must end with a LIMIT.")
}
