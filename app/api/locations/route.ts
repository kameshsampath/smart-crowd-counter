import { listPhotos, photoMeta } from "@/lib/storage"
import { pageWindow } from "@/lib/crowd"
import { apiError } from "@/lib/api"
export const dynamic = "force-dynamic"

export async function GET(request: Request) {
    try {
        // One page, like the list: GPS is object metadata, so a whole-library refresh
        // is one HEAD per photo, and the map shows the page it sits beside anyway.
        const params = new URL(request.url).searchParams
        const stored = await listPhotos()
        const window = pageWindow(stored.length, params.get("page"), params.get("pageSize") ?? undefined)
        const page = stored.slice((window.page - 1) * window.pageSize, window.end)
        const locations = await Promise.all(page.map(async photo => ({ path: photo.path, ...(await photoMeta(photo.path)) })))
        return Response.json({ locations, page: window.page, pages: window.pages, total: stored.length },
            { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return apiError(error, "Locations") }
}
