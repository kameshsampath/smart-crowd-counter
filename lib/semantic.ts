import "server-only"
import { readFile } from "node:fs/promises"
import path from "node:path"

/**
 * The semantic model the chat may query, and the only names it may use.
 *
 * The file conforms to the Apache Ossie core specification (0.3.0.dev0): `fields` with an
 * `expression: {sql}` object, an optional `dimension: {is_time}` role flag, and
 * dataset-scoped `metrics`. It is still read here by a small parser rather than Ossie
 * tooling, which keeps the artifact reviewable as a diff, but the shape is no longer
 * ours to invent: `mise run check-ossie` validates this file against the published
 * schema, so a key this parser tolerates but the spec does not fails the build.
 *
 * The parser below handles the subset such a file uses: block maps, block sequences,
 * plain and quoted scalars, and `>` / `|` folded and literal blocks. It is deliberately
 * strict: an indented block that makes no sense is an error, not a silently empty
 * metric, because an unrecognised key here means the chat promises something the SQL
 * compiler cannot deliver.
 */

/** A field: an Ossie `datasets[].fields` entry, with the groupable ones usable as dimensions. */
export type Field = {
    name: string
    description: string
    /** The portable expression, which for a field is a column reference. */
    sql: string
    /** Ossie's `dimension.is_time` role flag: a field that may be bucketed by time. */
    time: boolean
    datatype: string | null
}

/** A dataset-scoped metric: one aggregate over fields or source columns. */
export type Metric = {
    name: string
    description: string
    sql: string
    datatype: string | null
}

export type Dataset = {
    name: string
    description: string
    source: string
    primaryKey: string[]
    fields: Field[]
    metrics: Metric[]
}

export type SemanticModel = { version: string; name: string; description: string; dataset: Dataset }

/** The spec version this loader and the validator are written against. */
export const OSSIE_VERSION = "0.3.0.dev0"

/** Where the model lives: the repo copy, or SEMANTIC_MODEL for an experiment. */
export function modelPath(): string {
    return process.env.SEMANTIC_MODEL?.trim() || path.join(process.cwd(), "semantic", "crowd.yaml")
}

let cached: { source: string; model: SemanticModel } | null = null

/**
 * Read and parse the model, cached by the file's own text.
 *
 * Cached on content rather than time: a chat turn is a query, and re-reading a small file
 * per turn would be fine for speed but would also hide a broken edit until the next one.
 * Keyed by the source, an edit is picked up immediately and a broken edit fails loudly.
 */
export async function loadModel(): Promise<SemanticModel> {
    const raw = await readFile(modelPath(), "utf8")
    if (cached && cached.source === raw) return cached.model
    const model = parseModel(parseYaml(raw))
    cached = { source: raw, model }
    return model
}

/** Tests read a string they wrote, not the repository's file. */
export function parseModel(document: unknown): SemanticModel {
    const root = asMap(document, "the model")
    const version = scalar(root.version, "version")
    const name = scalar(root.name, "name")
    const datasets = asList(root.datasets, "datasets")
    if (datasets.length !== 1) throw new Error(`semantic model: expected exactly one dataset, found ${datasets.length}`)
    const dataset = asMap(datasets[0], "dataset")

    // Ossie keys, not ours: fields, each with an expression object, and an optional
    // `dimension` role object carrying `is_time`.
    const fields = asList(dataset.fields ?? [], "fields").map(entry => {
        const map = asMap(entry, "field")
        const fieldName = scalar(map.name, "field name")
        const expression = asMap(map.expression, `${fieldName} expression`)
        const role = map.dimension ? asMap(map.dimension, `${fieldName} dimension`) : {}
        return {
            name: fieldName,
            description: String(map.description ?? ""),
            sql: scalar(expression.sql, `${fieldName} expression sql`),
            time: role.is_time === true,
            datatype: map.datatype ? scalar(map.datatype, `${fieldName} datatype`) : null,
        }
    })

    const metrics = asList(dataset.metrics ?? [], "metrics").map(entry => {
        const map = asMap(entry, "metric")
        const metricName = scalar(map.name, "metric name")
        const expression = asMap(map.expression, `${metricName} expression`)
        return {
            name: metricName,
            description: String(map.description ?? ""),
            sql: scalar(expression.sql, `${metricName} expression sql`),
            datatype: map.datatype ? scalar(map.datatype, `${metricName} datatype`) : null,
        }
    })

    if (!fields.length) throw new Error("semantic model: the dataset declares no fields")
    if (!metrics.length) throw new Error("semantic model: the dataset declares no metrics")

    // A field and a dataset-scoped metric share one namespace in the spec, so a collision
    // would make a name ambiguous to the model choosing from the list.
    const clash = fields.find(field => metrics.some(metric => metric.name === field.name))
    if (clash) throw new Error(`semantic model: "${clash.name}" is declared as both a field and a metric`)

    const primaryKey = dataset.primary_key === undefined
        ? []
        : asList(dataset.primary_key, "primary_key").map(entry => scalar(entry, "primary_key entry"))

    return {
        version,
        name,
        description: String(root.description ?? ""),
        dataset: {
            name: scalar(dataset.name, "dataset name"),
            description: String(dataset.description ?? ""),
            // A string source is a table reference whose interpretation is the consumer's.
            source: typeof dataset.source === "string" ? scalar(dataset.source, "dataset source") : "",
            primaryKey,
            fields,
            metrics,
        },
    }
}

function asMap(value: unknown, what: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`semantic model: ${what} is not a mapping`)
    return value as Record<string, unknown>
}

function asList(value: unknown, what: string): unknown[] {
    if (!Array.isArray(value)) throw new Error(`semantic model: ${what} is not a list`)
    return value
}

function scalar(value: unknown, what: string): string {
    if (typeof value === "string" && value.trim()) return value.trim()
    if (typeof value === "number") return String(value)
    throw new Error(`semantic model: ${what} is missing or empty`)
}

/* ------------------------------------------------------------------ YAML subset */

type Line = { indent: number; text: string }

/**
 * Lines with indentation, comments and blank lines removed.
 *
 * A `#` inside a quoted scalar is not a comment, so the scanner tracks quotes. A block
 * scalar (`>` or `|`) is collected by the map parser instead, since its body is data.
 */
function lines(source: string): Line[] {
    const out: Line[] = []
    for (const raw of source.split(/\r?\n/)) {
        const expanded = raw.replace(/\t/g, "  ")
        const trimmed = stripComment(expanded)
        if (!trimmed.trim()) continue
        out.push({ indent: trimmed.length - trimmed.trimStart().length, text: trimmed.trim() })
    }
    return out
}

function stripComment(line: string): string {
    let quote: string | null = null
    for (let index = 0; index < line.length; index += 1) {
        const char = line[index]
        if (quote) {
            if (char === quote && line[index - 1] !== "\\") quote = null
        } else if (char === '"' || char === "'") {
            quote = char
        } else if (char === "#" && (index === 0 || line[index - 1] === " ")) {
            return line.slice(0, index)
        }
    }
    return line
}

/** Parse the subset above. Exported for the tests that check the parser's strictness. */
export function parseYaml(source: string): unknown {
    const rows = lines(source)
    let index = 0

    const blockScalar = (indicator: string, parentIndent: number): string => {
        const body: string[] = []
        while (index < rows.length && rows[index].indent > parentIndent) {
            body.push(rows[index].text)
            index += 1
        }
        return indicator.startsWith("|") ? body.join("\n") : body.join(" ")
    }

    const parseValue = (text: string, parentIndent: number): unknown => {
        if (text === "" ) return parseBlock(parentIndent + 1)
        if (text === ">" || text === "|" || text.startsWith(">-") || text.startsWith("|-")) {
            return blockScalar(text, parentIndent)
        }
        const quoted = text.match(/^(['"])(.*)\1$/)
        if (quoted) return quoted[2]
        if (text === "true") return true
        if (text === "false") return false
        return text
    }

    const parseBlock = (minIndent: number): unknown => {
        if (index >= rows.length || rows[index].indent < minIndent) return null
        const indent = rows[index].indent
        return rows[index].text.startsWith("- ") || rows[index].text === "-"
            ? parseSequence(indent)
            : parseMap(indent)
    }

    const parseSequence = (indent: number): unknown[] => {
        const out: unknown[] = []
        while (index < rows.length && rows[index].indent === indent && (rows[index].text.startsWith("- ") || rows[index].text === "-")) {
            const rest = rows[index].text.slice(1).trim()
            if (!rest) {
                index += 1
                out.push(parseBlock(indent + 1))
                continue
            }
            // `- name: x` starts a map whose other keys sit at the dash's column + 2.
            const keyed = rest.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
            if (keyed) {
                rows[index] = { indent: indent + 2, text: rest }
                out.push(parseMap(indent + 2))
                continue
            }
            index += 1
            out.push(parseValue(rest, indent))
        }
        return out
    }

    const parseMap = (indent: number): Record<string, unknown> => {
        const out: Record<string, unknown> = {}
        while (index < rows.length && rows[index].indent === indent) {
            const match = rows[index].text.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
            if (!match) throw new Error(`semantic model: cannot read "${rows[index].text}" at line ${index + 1}`)
            const [, key, rest] = match
            index += 1
            out[key] = parseValue(rest, indent)
        }
        return out
    }

    const document = parseBlock(0)
    if (index < rows.length) throw new Error(`semantic model: unexpected indentation at line ${index + 1}: "${rows[index].text}"`)
    return document
}
