import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { cityOf, reverseGeocode } from "@/lib/geocode"

const response = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response

beforeEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
})

describe("City from a reverse geocode", () => {
    it("prefers the city field and falls back to smaller places", () => {
        expect(cityOf({ address: { city: "Berlin", town: "Ignored" } })).toBe("Berlin")
        expect(cityOf({ address: { town: "Garmisch-Partenkirchen" } })).toBe("Garmisch-Partenkirchen")
        expect(cityOf({ address: { village: "Kleinmachnow" } })).toBe("Kleinmachnow")
        expect(cityOf({ address: { county: "Bangalore North" } })).toBe("Bangalore North")
    })

    it("bounds and tidies a name, because it becomes a partition value", () => {
        expect(cityOf({ address: { city: "  São   Paulo " } })).toBe("São Paulo")
        expect(cityOf({ address: { city: "x".repeat(400) } })).toHaveLength(120)
    })

    it("answers null for every shape that does not name a place", () => {
        for (const payload of [null, {}, { address: null }, { address: {} }, { address: { city: "" } }, { address: { city: 42 } }]) {
            expect(cityOf(payload), JSON.stringify(payload)).toBeNull()
        }
    })

    it("skips the network entirely without coordinates", async () => {
        const fetchSpy = vi.fn()
        vi.stubGlobal("fetch", fetchSpy)
        expect(await reverseGeocode({ latitude: null, longitude: null })).toBeNull()
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    it("asks for city granularity with an identifying user agent", async () => {
        const fetchSpy = vi.fn(async () => response({ address: { city: "Nairobi" } }))
        vi.stubGlobal("fetch", fetchSpy)
        expect(await reverseGeocode({ latitude: -1.2921, longitude: 36.8219 })).toBe("Nairobi")

        const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
        expect(url).toContain("https://nominatim.openstreetmap.org/reverse?")
        expect(url).toContain("zoom=10")
        expect(url).toContain("lat=-1.2921")
        expect(String((init.headers as Record<string, string>)["User-Agent"])).not.toBe("")
        expect(init.signal).toBeInstanceOf(AbortSignal)
    })

    it("honours GEOCODER_URL, so a self-hosted instance replaces the public one", async () => {
        vi.stubEnv("GEOCODER_URL", "http://geocoder.internal:8080/")
        const fetchSpy = vi.fn(async () => response({ address: { city: "Tokyo" } }))
        vi.stubGlobal("fetch", fetchSpy)
        await reverseGeocode({ latitude: 35.6762, longitude: 139.6503 })
        expect((fetchSpy.mock.calls[0] as unknown as [string])[0]).toMatch(/^http:\/\/geocoder\.internal:8080\/reverse\?/)
    })

    it("leaves the city null when the service refuses or the network fails", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => response({}, false)))
        expect(await reverseGeocode({ latitude: 1, longitude: 2 })).toBeNull()

        vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline") }))
        expect(await reverseGeocode({ latitude: 1, longitude: 2 })).toBeNull()
    })
})
