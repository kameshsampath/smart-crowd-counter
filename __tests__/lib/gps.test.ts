import { describe, it, expect, vi } from "vitest"
vi.mock("exifr", () => ({ default: { gps: vi.fn(), parse: vi.fn() } }))
import exifr from "exifr"
import { coordinates, extractCapturedAt, extractGps, wallClockOf } from "@/lib/gps"
describe("GPS parsing", () => {
    it("accepts zero and boundary coordinates", () => {
        expect(coordinates({ latitude: 0, longitude: 0 })).toEqual({ latitude: 0, longitude: 0 })
        expect(coordinates({ latitude: -90, longitude: 180 })).toEqual({ latitude: -90, longitude: 180 })
    })
    it("rejects missing malformed nonfinite and out-of-range pairs", async () => {
        for (const value of [null, {}, { latitude: 91, longitude: 0 }, { latitude: 0, longitude: Infinity }, { latitude: "1", longitude: 2 }]) expect(coordinates(value)).toEqual({ latitude: null, longitude: null })
        vi.mocked(exifr.gps).mockRejectedValue(new Error("malformed"))
        expect(await extractGps(Buffer.from("valid image with malformed EXIF"))).toEqual({ latitude: null, longitude: null })
    })
})
describe("Capture time parsing", () => {
    it("returns the EXIF wall clock with no zone attached", () => {
        expect(wallClockOf("2026:01:09 09:00:00")).toBe("2026-01-09T09:00:00")
        expect(wallClockOf("2026-01-09T09:00:00")).toBe("2026-01-09T09:00:00")
    })

    it("rejects a value that is not EXIF text", () => {
        // A Date would have been read in the machine's own zone, which is exactly the
        // conversion this value must never go through.
        for (const value of [null, undefined, 1234, new Date("2026-01-09T09:00:00Z"), "", "not a date"]) {
            expect(wallClockOf(value), String(value)).toBeNull()
        }
    })

    it("reads DateTimeOriginal and falls back to CreateDate", async () => {
        vi.mocked(exifr.parse).mockResolvedValue({ DateTimeOriginal: "2026:01:09 09:00:00", CreateDate: "2026:01:10 10:00:00" })
        expect(await extractCapturedAt(Buffer.from("jpeg"))).toBe("2026-01-09T09:00:00")

        vi.mocked(exifr.parse).mockResolvedValue({ CreateDate: "2026:01:10 10:00:00" })
        expect(await extractCapturedAt(Buffer.from("jpeg"))).toBe("2026-01-10T10:00:00")
    })

    it("stays null for a photo with no date tag, and for a malformed block", async () => {
        vi.mocked(exifr.parse).mockResolvedValue({})
        expect(await extractCapturedAt(Buffer.from("jpeg"))).toBeNull()

        vi.mocked(exifr.parse).mockResolvedValue(undefined)
        expect(await extractCapturedAt(Buffer.from("jpeg"))).toBeNull()

        vi.mocked(exifr.parse).mockRejectedValue(new Error("malformed"))
        expect(await extractCapturedAt(Buffer.from("jpeg"))).toBeNull()
    })

    it("asks exifr for the raw tag text rather than a revived Date", async () => {
        vi.mocked(exifr.parse).mockResolvedValue({ DateTimeOriginal: "2026:01:09 09:00:00" })
        await extractCapturedAt(Buffer.from("jpeg"))
        expect(vi.mocked(exifr.parse)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reviveValues: false, translateValues: false }))
    })
})
