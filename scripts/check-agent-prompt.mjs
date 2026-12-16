// Sends one sample photo through a running agent and asserts the four keys the parsers
// read come back, plus the prompt version that produced them. This needs the model, so
// it is a manual check (`mise run agent-smoke`), never part of `mise run verify`.
//
// Usage: mise run agent-smoke
//        node scripts/check-agent-prompt.mjs data/session-02.jpg

import { readFile } from "node:fs/promises"
import path from "node:path"

const agent = process.env.AGENT_URL ?? "http://localhost:8000"
const file = process.argv[2] ?? "data/session-01.jpg"
const required = ["total_attendees", "raised_hands", "percentage_with_hands_up", "caption"]

const bytes = await readFile(file)
const response = await fetch(`${agent}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The bytes go inline, so this works without the photo being in the bucket.
    body: JSON.stringify({ path: path.basename(file), image_base64: bytes.toString("base64") }),
})
if (!response.ok) {
    console.error(`agent answered ${response.status} for ${file}: ${await response.text()}`)
    process.exit(1)
}

const analysis = await response.json()
const missing = required.filter(key => !(key in analysis))
const version = typeof analysis.prompt_version === "string" ? analysis.prompt_version : ""

console.log(JSON.stringify({
    agent,
    file,
    prompt_version: version || null,
    missing,
    analysis,
}, null, 2))

if (missing.length) {
    console.error(`the agent did not return ${missing.join(", ")}: the prompt and the parsers disagree.`)
    process.exit(1)
}
if (!/^[0-9a-f]{12}$/.test(version)) {
    console.error(`the agent did not report a prompt version (got ${version || "nothing"}).`)
    process.exit(1)
}
