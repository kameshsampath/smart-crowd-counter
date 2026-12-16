import { listPhotos, photoMeta, getCachedResult, putCachedResult } from "@/lib/storage"
import { normalizeAnalysis, pageWindow, percentageOf, PROMPT_PATTERN, type Photo } from "@/lib/crowd"
import { analyzePhoto, currentPromptVersion } from "@/lib/analysis"
import { apiError } from "@/lib/api"
export const dynamic = "force-dynamic"
export const maxDuration = 600

export async function GET(request: Request) {
    try {
        const params = new URL(request.url).searchParams
        const stored = await listPhotos()
        // Page before doing any per-photo work: browsing page 40 of a large library
        // must not HEAD, analyse or even look like it is going to analyse 480 photos.
        const window = pageWindow(stored.length, params.get("page"), params.get("pageSize") ?? undefined)
        const page = stored.slice((window.page - 1) * window.pageSize, window.end)
        // Ask first: without the version there is no way to tell a cached answer from
        // a stale one, and the cache keys are versioned.
        const promptVersion = await currentPromptVersion()
        let analysisWarning: string | null = null
        const photos: Photo[] = []
        for (const object of page) {
            const meta = await photoMeta(object.path)
            let analysis = await getCachedResult(object.path, promptVersion)
            if (!analysis) {
                try {
                    analysis = await analyzePhoto(object.path)
                    await putCachedResult(object.path, analysis)
                } catch (_error) {
                    analysisWarning = "Some photos could not be analyzed. The local inference server may be busy or offline — retry shortly."
                }
            }
            const { attendees, hands, caption } = normalizeAnalysis(analysis)
            photos.push({
                path: object.path, size: object.size, modified: object.modified.toISOString(),
                attendees, hands, caption, percentage: percentageOf(attendees, hands),
                latitude: meta.latitude, longitude: meta.longitude,
            })
        }
        return Response.json({
            photos, prompt: PROMPT_PATTERN, promptVersion, analysisWarning,
            page: window.page, pageSize: window.pageSize, pages: window.pages,
            total: stored.length, start: window.start, end: window.end,
        }, { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return apiError(error, "Photo analysis") }
}
