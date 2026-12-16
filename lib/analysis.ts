import "server-only"

import { promptVersionOf } from "./crowd"

export const AGENT_URL = process.env.AGENT_URL ?? "http://localhost:8000"
export const AGENT_TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS ?? 300_000)
/** A health probe holds up a page load, so it fails fast instead of timing out slowly. */
export const PROMPT_VERSION_TIMEOUT_MS = Number(process.env.PROMPT_VERSION_TIMEOUT_MS ?? 2_000)
/** How long a known prompt version is trusted before asking the agent again. */
const PROMPT_VERSION_TTL_MS = 10_000

export type RawAnalysis = {
    total_attendees?: unknown
    raised_hands?: unknown
    percentage_with_hands_up?: unknown
    caption?: unknown
    prompt_version?: unknown
}

/** What the agent says about itself: which prompt and which model produced an answer. */
export type AgentInfo = {
    promptVersion: string | null
    provider: string | null
    model: string | null
    maxDimension: number | null
}

const UNKNOWN_AGENT: AgentInfo = { promptVersion: null, provider: null, model: null, maxDimension: null }

let cachedInfo: { value: AgentInfo; at: number } | null = null

function text(value: unknown): string | null {
    return typeof value === "string" && value.trim() ? value.trim() : null
}

function integer(value: unknown): number | null {
    const numeric = Math.trunc(Number(value))
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null
}

/**
 * The prompt version and model the agent is running right now.
 *
 * The agent owns both, so the agent is asked. Known answers are reused for a few
 * seconds, because the dashboard polls and a prompt change is not an event that needs
 * to be noticed within one request. A null version means the app cannot tell a current
 * cache from a stale one: it then serves what it has rather than guessing.
 */
export async function agentInfo(): Promise<AgentInfo> {
    const now = Date.now()
    if (cachedInfo && now - cachedInfo.at < PROMPT_VERSION_TTL_MS) return cachedInfo.value
    let value = UNKNOWN_AGENT
    try {
        const response = await fetch(`${AGENT_URL}/health`, {
            cache: "no-store",
            signal: AbortSignal.timeout(PROMPT_VERSION_TIMEOUT_MS),
        })
        if (response.ok) {
            const body = await response.json()
            value = {
                promptVersion: promptVersionOf(body?.prompt_version),
                provider: text(body?.provider),
                model: text(body?.model),
                maxDimension: integer(body?.max_inference_dimension),
            }
        }
    } catch (_error) {
        value = UNKNOWN_AGENT
    }
    cachedInfo = { value, at: now }
    return value
}

export async function currentPromptVersion(): Promise<string | null> {
    return (await agentInfo()).promptVersion
}

export async function analyzePhoto(path: string, bytes?: Buffer): Promise<RawAnalysis> {
    const payload: { path: string; image_base64?: string } = { path }
    if (bytes) payload.image_base64 = bytes.toString("base64")
    const response = await fetch(`${AGENT_URL}/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Agent analysis failed with status ${response.status}`)
    const body = await response.json()
    if (!body || typeof body !== "object") throw new Error("Agent returned an invalid analysis")
    return body as RawAnalysis
}
