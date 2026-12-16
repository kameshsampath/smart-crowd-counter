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

let cachedVersion: { value: string | null; at: number } | null = null

/**
 * The prompt version the agent is running right now, or null when it cannot be asked.
 *
 * The agent owns the prompt, so the agent owns the version. Known versions are reused
 * for a few seconds, because the dashboard polls and a prompt change is not an event
 * that needs to be noticed within one request. A null result means the app cannot tell
 * a current cache from a stale one: it then serves what it has rather than guessing.
 */
export async function currentPromptVersion(): Promise<string | null> {
    const now = Date.now()
    if (cachedVersion && now - cachedVersion.at < PROMPT_VERSION_TTL_MS) return cachedVersion.value
    let value: string | null = null
    try {
        const response = await fetch(`${AGENT_URL}/health`, {
            cache: "no-store",
            signal: AbortSignal.timeout(PROMPT_VERSION_TIMEOUT_MS),
        })
        if (response.ok) value = promptVersionOf((await response.json())?.prompt_version)
    } catch (_error) {
        value = null
    }
    cachedVersion = { value, at: now }
    return value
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
