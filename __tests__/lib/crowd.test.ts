import { describe, expect, it } from "vitest"
import sharp from "sharp"
import { exceedsMaxDimension, imageExtension, normalizeAnalysis, pageWindow, percentageOf, PAGE_SIZE, pinNumbers, pinnedPhotos, safeImagePath, sumKnown, MAX_DIMENSION, MAX_IMAGE_BYTES, type Photo } from "@/lib/crowd"
import { validateImage } from "@/lib/validate-image"

describe("photo estimates", () => {
    it("distinguishes unavailable estimates from zero", () => {
        const unknown = normalizeAnalysis({ total_attendees: null, raised_hands: null })
        const empty = normalizeAnalysis({ total_attendees: 0, raised_hands: 0 })
        expect(unknown.attendees).toBeNull()
        expect(sumKnown([unknown as never], "attendees")).toBeNull()
        expect(sumKnown([empty as never], "attendees")).toBe(0)
        expect(percentageOf(empty.attendees, empty.hands)).toBeNull()
    })
    it("computes a safe percentage and rejects impossible counts", () => {
        const photo = normalizeAnalysis({ total_attendees: "30", raised_hands: "10", caption: " Keynote " })
        expect(percentageOf(photo.attendees, photo.hands)).toBe(33.3)
        expect(photo.caption).toBe("Keynote")
        expect(normalizeAnalysis({ total_attendees: 3, raised_hands: 5 }).hands).toBeNull()
        expect(normalizeAnalysis({ total_attendees: -1 }).attendees).toBeNull()
        expect(normalizeAnalysis(null)).toEqual({ attendees: null, hands: null, caption: null })
    })
})

describe("photo paging", () => {
    it("cuts the list into pages and reports the range on screen", () => {
        expect(pageWindow(340, 1)).toEqual({ page: 1, pageSize: PAGE_SIZE, pages: 29, start: 1, end: PAGE_SIZE })
        expect(pageWindow(340, 2)).toMatchObject({ page: 2, pages: 29, start: 13, end: 24 })
        expect(pageWindow(340, 29)).toMatchObject({ page: 29, start: 337, end: 340 })
    })
    it("clamps what the URL asks for instead of trusting it", () => {
        // A page past the end lands on the last page, so a stale bookmark still works.
        expect(pageWindow(30, 99)).toMatchObject({ page: 3, start: 25, end: 30 })
        expect(pageWindow(30, 0)).toMatchObject({ page: 1 })
        expect(pageWindow(30, "two" as never)).toMatchObject({ page: 1 })
        expect(pageWindow(30, 1, 999)).toMatchObject({ pageSize: 48, pages: 1 })
        expect(pageWindow(30, 1, -5)).toMatchObject({ pageSize: PAGE_SIZE })
    })
    it("reports zero for an empty library and never a page below one", () => {
        expect(pageWindow(0, 1)).toEqual({ page: 1, pageSize: PAGE_SIZE, pages: 1, start: 0, end: 0 })
        expect(pageWindow(0, 7)).toMatchObject({ page: 1, start: 0, end: 0 })
    })
})

describe("image validation", () => {
    it("accepts uppercase extensions but rejects unsafe object paths", () => {
        expect(imageExtension("photo.JPEG")).toBe("jpeg")
        expect(safeImagePath("Session 1.PNG")).toBe(true)
        for (const path of ["../x.jpg", "x'.jpg", "*.png", "x/y.jpg"]) expect(safeImagePath(path)).toBe(false)
    })
    it("flags oversized dimensions client-side before upload", () => {
        expect(MAX_DIMENSION).toBe(8000)
        expect(exceedsMaxDimension(8000, 8000)).toBe(false)
        expect(exceedsMaxDimension(8001, 100)).toBe(true)
        expect(exceedsMaxDimension(100, 9000)).toBe(true)
    })
    it("checks contents, size and dimensions", async () => {
        const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "white" } }).png().toBuffer()
        expect(await validateImage("photo.PNG", bytes)).toBe("png")
        await expect(validateImage("photo.jpg", bytes)).rejects.toThrow()
        await expect(validateImage("photo.png", Buffer.from("not an image"))).rejects.toThrow()
        await expect(validateImage("photo.jpg", Buffer.alloc(MAX_IMAGE_BYTES + 1))).rejects.toThrow("3.75 MB")
        const wide = await sharp({ create: { width: 8001, height: 1, channels: 3, background: "white" } }).png().toBuffer()
        await expect(validateImage("photo.png", wide)).rejects.toThrow("8000")
    })
})

describe("map pin numbering", () => {
    const photo = (path: string, latitude: number | null, longitude: number | null): Photo => ({
        path, latitude, longitude, size: 1, modified: null,
        attendees: null, hands: null, percentage: null, caption: null,
    })

    it("numbers only the photos that have a location, from one", () => {
        // A photo with no GPS has no pin, so it must not consume a number: otherwise the
        // table badge points at the wrong pin the moment one unlocated photo is uploaded.
        const photos = [photo("a.jpg", 1, 2), photo("no-gps.jpg", null, null), photo("b.jpg", 3, 4)]
        expect(pinnedPhotos(photos).map(entry => entry.path)).toEqual(["a.jpg", "b.jpg"])
        expect([...pinNumbers(photos)]).toEqual([["a.jpg", 1], ["b.jpg", 2]])
    })

    it("gives no number to a photo missing either coordinate", () => {
        const photos = [photo("half.jpg", 1, null), photo("ok.jpg", 3, 4)]
        expect(pinNumbers(photos).has("half.jpg")).toBe(false)
        expect(pinNumbers(photos).get("ok.jpg")).toBe(1)
    })
})
