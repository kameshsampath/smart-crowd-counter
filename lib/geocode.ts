import "server-only"

import type { Coordinates } from "./gps"

/**
 * The city a photo was taken in, from its GPS coordinates.
 *
 * Reverse geocoding is the one thing in this app that needs a network call beyond its
 * own stack, so it is deliberately narrow: one request per upload with coordinates, a
 * short timeout, a fixed city-level zoom, and a null on any failure. A photo without a
 * city is a fact the table records (its partition is the null one), not an error.
 *
 * Nominatim is OpenStreetMap's own service and is reachable wherever the map tiles are.
 * A public service is not a bootstrap step: it replies once at upload time, nothing is
 * cached, and `GEOCODER_URL` points it at a self-hosted instance.
 */

const DEFAULT_GEOCODER_URL = "https://nominatim.openstreetmap.org"
const DEFAULT_GEOCODER_TIMEOUT_MS = 5_000

/** Read per call, not at import: a test or one request can point it elsewhere. */
function geocoderUrl(): string {
    return (process.env.GEOCODER_URL ?? DEFAULT_GEOCODER_URL).replace(/\/+$/, "")
}
/** Nominatim's usage policy wants an identifying agent; a browser default is rejected. */
const GEOCODER_USER_AGENT = process.env.GEOCODER_USER_AGENT ?? "smart-crowd-counter/0.1 (local demo)"

/**
 * The city-level place name, or null.
 *
 * The address fields are tried in order of how much they say: `city` for a normal
 * place, `town` and `village` for smaller ones, and the county when nobody filled in a
 * city. Zoom 10 keeps the answer at city granularity, so a street name never becomes a
 * partition value.
 */
export async function reverseGeocode(gps: Coordinates): Promise<string | null> {
    if (gps.latitude === null || gps.longitude === null) return null
    if (!Number.isFinite(gps.latitude) || !Number.isFinite(gps.longitude)) return null
    const query = new URLSearchParams({
        format: "jsonv2",
        lat: String(gps.latitude),
        lon: String(gps.longitude),
        zoom: "10",
        addressdetails: "1",
    })
    try {
        const timeoutMs = Math.trunc(Number(process.env.GEOCODER_TIMEOUT_MS)) || DEFAULT_GEOCODER_TIMEOUT_MS
        const response = await fetch(`${geocoderUrl()}/reverse?${query}`, {
            cache: "no-store",
            headers: { "User-Agent": GEOCODER_USER_AGENT, Accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) return null
        return cityOf(await response.json())
    } catch (_error) {
        return null
    }
}

/** The city from a Nominatim `address` block, tolerating every shape it answers with. */
export function cityOf(payload: unknown): string | null {
    const address = (payload as { address?: Record<string, unknown> } | null)?.address
    if (!address || typeof address !== "object") return null
    for (const key of ["city", "town", "village", "municipality", "county"]) {
        const value = address[key]
        if (typeof value !== "string") continue
        // A name becomes a partition value, so it is bounded and trimmed rather than
        // stored as the service happened to format it.
        const name = value.trim().replace(/\s+/g, " ")
        if (name) return name.slice(0, 120)
    }
    return null
}
