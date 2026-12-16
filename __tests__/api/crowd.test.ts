import { beforeEach, describe, expect, it, vi } from "vitest"

import sharp from "sharp"

const storage = vi.hoisted(() => ({
    listPhotos: vi.fn(),
    photoMeta: vi.fn(),
    getCachedResult: vi.fn(),
    putCachedResult: vi.fn(),
    getPhoto: vi.fn(),
    putPhoto: vi.fn(),
    deletePhoto: vi.fn(),
    parseEndpoint: () => ({ endPoint: "localhost", port: 9000, useSSL: false }),
}))
const analyzePhoto = vi.hoisted(() => vi.fn())
const agentInfo = vi.hoisted(() => vi.fn())
const recordAnalysis = vi.hoisted(() => vi.fn())
const flushIceberg = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("server-only", () => ({}))
vi.mock("@/lib/storage", () => storage)
vi.mock("@/lib/analysis", () => ({ analyzePhoto, agentInfo, AGENT_URL: "http://agent:8000", AGENT_TIMEOUT_MS: 1000 }))
// The history write is a side quest: the row builder stays real, the commit does not,
// so these tests assert what would be written without spawning a writer.
vi.mock("@/lib/iceberg", async importOriginal => ({
    ...(await importOriginal<typeof import("@/lib/iceberg")>()),
    recordAnalysis,
    flushIceberg,
}))
vi.mock("next/server", () => ({ after: (task: () => unknown) => { void task() } }))

import { GET as images } from "@/app/api/images/route"
import { POST as reset } from "@/app/api/reset/route"
import { POST as upload } from "@//app/api/upload/route"
import { GET as stageImage } from "@//app/api/stage-image/route"

const PROMPT_VERSION = "90e862a9591b"

beforeEach(() => {
    vi.clearAllMocks()
    storage.photoMeta.mockResolvedValue({ latitude: null, longitude: null, capturedAt: null, city: null })
    agentInfo.mockResolvedValue({ promptVersion: PROMPT_VERSION, provider: "lmstudio", model: "qwen/qwen2.5-vl-7b", maxDimension: 1280 })
})

describe("crowd API", () => {
    it("serves cached analysis without calling the agent and only analyzes new photos by bucket path", async () => {
        storage.listPhotos.mockResolvedValue([
            { path: "cached.JPG", size: 10, modified: new Date("2026-09-21T00:00:00Z") },
            { path: "new.JPG", size: 20, modified: new Date("2026-09-22T00:00:00Z") },
        ])
        storage.getCachedResult.mockImplementation(async (path: string) =>
            path === "cached.JPG" ? { total_attendees: 12, raised_hands: 3, caption: "Cached" } : null
        )
        storage.photoMeta.mockImplementation(async (path: string) => ({
            latitude: null, longitude: null,
            capturedAt: path === "new.JPG" ? "2026-01-09T09:00:00" : null,
            city: path === "new.JPG" ? "Bengaluru" : null,
        }))
        analyzePhoto.mockResolvedValueOnce({ total_attendees: 30, raised_hands: 6, caption: "Fresh", prompt_version: PROMPT_VERSION })
        const response = await images(new Request("http://localhost/api/images"))
        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body.photos[0].attendees).toBe(12)
        expect(body.photos[1].attendees).toBe(30)
        expect(body.prompt).toContain("ADK agent")
        expect(analyzePhoto).toHaveBeenCalledTimes(1)
        expect(analyzePhoto).toHaveBeenCalledWith("new.JPG")
        expect(storage.putCachedResult).toHaveBeenCalledWith("new.JPG", {
            total_attendees: 30, raised_hands: 6, caption: "Fresh", prompt_version: PROMPT_VERSION,
        })
        expect(storage.getPhoto).not.toHaveBeenCalled()
        // The cache is asked about the prompt in force, so a stale entry cannot answer.
        expect(storage.getCachedResult).toHaveBeenCalledWith("cached.JPG", PROMPT_VERSION)
        expect(storage.getCachedResult).toHaveBeenCalledWith("new.JPG", PROMPT_VERSION)
        expect(body.promptVersion).toBe(PROMPT_VERSION)

        // One history row for the one fresh analysis, carrying the camera's own clock
        // and the model that produced the answer. Cached photos add nothing.
        expect(recordAnalysis).toHaveBeenCalledTimes(1)
        expect(recordAnalysis).toHaveBeenCalledWith(expect.objectContaining({
            photo_path: "new.JPG",
            captured_at: "2026-01-09T09:00:00",
            city: "Bengaluru",
            provider: "lmstudio",
            model: "qwen/qwen2.5-vl-7b",
            max_dimension: 1280,
            prompt_version: PROMPT_VERSION,
            attendees: 30,
            hands: 6,
            percentage: 20,
            caption: "Fresh",
        }))
        // The commit is scheduled for after the response, never inside it.
        expect(flushIceberg).toHaveBeenCalled()
    })
    it("still serves the cache when the agent cannot say which prompt is in force", async () => {
        agentInfo.mockResolvedValueOnce({ promptVersion: null, provider: null, model: null, maxDimension: null })
        storage.listPhotos.mockResolvedValue([{ path: "cached.JPG", size: 10, modified: new Date("2026-09-21T00:00:00Z") }])
        storage.getCachedResult.mockResolvedValue({ total_attendees: 12, raised_hands: 3, caption: "Cached" })
        const body = await (await images(new Request("http://localhost/api/images"))).json()
        expect(storage.getCachedResult).toHaveBeenCalledWith("cached.JPG", null)
        expect(body.photos[0].attendees).toBe(12)
        expect(body.promptVersion).toBeNull()
    })
    it("reads and analyses only the requested page", async () => {
        const photos = Array.from({ length: 30 }, (_, index) => ({
            path: `photo-${String(index).padStart(2, "0")}.jpg`,
            size: 1,
            modified: new Date(2026, 0, 1, 0, 30 - index),
        }))
        storage.listPhotos.mockResolvedValue(photos)
        storage.getCachedResult.mockResolvedValue({ total_attendees: 5, raised_hands: 1, caption: "Cached" })

        const body = await (await images(new Request("http://localhost/api/images?page=2&pageSize=12"))).json()

        expect(body.photos).toHaveLength(12)
        expect([body.page, body.pageSize, body.pages, body.total, body.start, body.end]).toEqual([2, 12, 3, 30, 13, 24])
        expect(body.photos[0].path).toBe("photo-12.jpg")
        // The other eighteen photos are never touched: no HEAD, no cache read.
        expect(storage.photoMeta).toHaveBeenCalledTimes(12)
        expect(storage.getCachedResult).toHaveBeenCalledTimes(12)
        expect(analyzePhoto).not.toHaveBeenCalled()
    })
    it("clamps a page past the end and a page size past the maximum", async () => {
        storage.listPhotos.mockResolvedValue(
            Array.from({ length: 30 }, (_, index) => ({ path: `photo-${index}.jpg`, size: 1, modified: new Date() })),
        )
        storage.getCachedResult.mockResolvedValue({ total_attendees: 5 })

        const body = await (await images(new Request("http://localhost/api/images?page=99&pageSize=999"))).json()

        expect([body.page, body.pageSize, body.pages, body.start, body.end]).toEqual([1, 48, 1, 1, 30])
        expect(storage.photoMeta).toHaveBeenCalledTimes(30)
    })
    it("reports an empty library without inventing a first row", async () => {
        storage.listPhotos.mockResolvedValue([])
        const body = await (await images(new Request("http://localhost/api/images?page=4"))).json()
        expect([body.photos.length, body.page, body.pages, body.total, body.start, body.end]).toEqual([0, 1, 1, 0, 0, 0])
        expect(storage.photoMeta).not.toHaveBeenCalled()
    })
    it("requires explicit reset confirmation", async () => {
        expect((await reset(new Request("http://localhost/api/reset", { method: "POST" }))).status).toBe(403)
        expect((await reset(new Request("http://localhost/api/reset", { method: "POST", headers: { "x-crowd-action": "1" }, body: "{}" }))).status).toBe(400)
        expect(storage.deletePhoto).not.toHaveBeenCalled()
        storage.listPhotos.mockResolvedValue([])
        const request = new Request("http://localhost/api/reset", { method: "POST", headers: { "x-crowd-action": "1" }, body: JSON.stringify({ confirm: "CLEAR ALL PHOTOS" }) })
        expect((await reset(request)).status).toBe(200)
        expect(storage.deletePhoto).not.toHaveBeenCalled()
    })
    it("warns when uploaded photos have no GPS location", async () => {
        const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "white" } }).png().toBuffer()
        const form = new FormData()
        form.append("files", new File([bytes], "session 1.png", { type: "image/png" }))
        const request = new Request("http://localhost/api/upload", { method: "POST", headers: { "x-crowd-action": "1" }, body: form })
        const response = await upload(request)
        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body.uploaded).toHaveLength(1)
        expect(body.locationWarning).toContain("1 of 1 photo had no GPS location")
        expect(storage.putPhoto).toHaveBeenCalledTimes(1)
    })
    it("rejects cross-site uploads and invalid image paths", async () => {
        const request = new Request("http://localhost/api/upload", { method: "POST", headers: { "x-crowd-action": "1", "sec-fetch-site": "cross-site" } })
        expect((await upload(request)).status).toBe(403)
        expect((await stageImage(new Request("http://localhost/api/stage-image?path=..%2Fprivate.jpg"))).status).toBe(400)
        expect(storage.putPhoto).not.toHaveBeenCalled()
    })
})
