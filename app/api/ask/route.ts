import { ask, askAgent } from "@/lib/chat"
import { apiError, mutationAllowed } from "@/lib/api"
import { assertReadOnly, compileQuery, validateQuery } from "@/lib/query"
import { runQuery } from "@/lib/query-runner"
import { loadModel } from "@/lib/semantic"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 300

/**
 * One question about the analysis history.
 *
 * The model resolves the question into names from `semantic/crowd.yaml`; this route
 * validates them, compiles one statement, checks it is a read, and runs it. The SQL is
 * returned with the rows on purpose: an answer a person cannot audit is a claim.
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
        const model = await loadModel()
        const outcome = await ask(question, model, { askAgent, runQuery, validate: validateQuery, compile: compileQuery, assertReadOnly })
        return Response.json({ question, ...outcome }, { headers: { "Cache-Control": "no-store" } })
    } catch (error) {
        // The semantic model is a file, so a broken one is a 500 with a message, not a guess.
        return apiError(error, "Question")
    }
}
