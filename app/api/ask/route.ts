import { ask, askAgent } from "@/lib/chat"
import { apiError, mutationAllowed } from "@/lib/api"
import { runQuery } from "@/lib/query-runner"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 300

/**
 * One question about the analysis history.
 *
 * The semantic layer lives in `agent/`: it resolves the question into names from
 * `semantic/crowd.yaml`, validates them, compiles one statement and proves it is a read.
 * This route asks for that statement and runs it, because the runner that understands
 * the attached Iceberg catalog is here (`scripts/iceberg/sql.py`, through `uv`, which the
 * web image does not ship). Nothing on this side compiles or validates SQL any more, so
 * there is one compiler rather than two that could disagree.
 *
 * The SQL is returned with the rows on purpose: an answer a person cannot audit is a
 * claim.
 */
export async function POST(request: Request) {
    if (!mutationAllowed(request)) return Response.json({ error: "Invalid request." }, { status: 403 })
    let body: { question?: unknown }
    try {
        body = await request.json()
    } catch (_error) {
        return Response.json({ error: "Send { \"question\": \"...\" }." }, { status: 400 })
    }
    const question = typeof body.question === "string" ? body.question.trim() : ""
    if (question.length < 3 || question.length > 500) {
        return Response.json({ error: "Ask a question of 3 to 500 characters." }, { status: 400 })
    }

    try {
        const outcome = await ask(question, { askAgent, runQuery })
        return Response.json({ question, ...outcome }, { headers: { "Cache-Control": "no-store" } })
    } catch (error) {
        return apiError(error, "Question")
    }
}
