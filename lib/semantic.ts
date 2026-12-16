import "server-only"
import { readFile } from "node:fs/promises"
import path from "node:path"

/**
 * The semantic model the chat may query, and the only names it may use.
 *
 * The file is Apache Ossie-shaped (0.1.1) but read here without Ossie tooling, whose
 * 0.2.0 is still in development. That keeps the artifact reviewable as a diff and
 * keeps the app free of a schema validator it would have to track.
 *
 * The parser below handles the subset such a file uses: block maps, block sequences,
 * plain and quoted scalars, and `>` / `|` folded and literal blocks. It is deliberately
 * strict: an indented block that makes no sense is an error, not a silently empty
 * metric, because an unrecognised key here means the chat promises something the SQL
 * compiler cannot deliver.
 */

export type Dimension = { name: string; description: string; time: boolean }
export type Metric = { name: string; description: string; expression: string }
export type Dataset = {
    name: string
    description: string
    table: string
    primaryKey: string | null
    dimensions: Dimension[]
    metrics: Metric[]
}
export type SemanticModel = { version: string; name: string; description: string; dataset: Dataset }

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
    const dimensions = asList(dataset.dimensions ?? [], "dimensions").map(entry => {
        const map = asMap(entry, "dimension")
        return { name: scalar(map.name, "dimension name"), description: scalar(map.description, `${map.name} description`), time: map.time === true }
    })
    const metrics = asList(dataset.metrics ?? [], "metrics").map(entry => {
        const map = asMap(entry, "metric")
        return {
            name: scalar(map.name, "metric name"),
            description: scalar(map.description, `${map.name} description`),
            expression: scalar(map.expression, `${map.name} expression`),
        }
    })
    if (!dimensions.length) throw new Error("semantic model: the dataset declares no dimensions")
    if (!metrics.length) throw new Error("semantic model: the dataset declares no metrics")
    return {
        version,
        name,
        description: String(root.description ?? ""),
        dataset: {
            name: scalar(dataset.name, "dataset name"),
            description: String(dataset.description ?? ""),
            table: scalar(dataset.table, "dataset table"),
            primaryKey: dataset.primary_key ? scalar(dataset.primary_key, "primary_key") : null,
            dimensions,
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
