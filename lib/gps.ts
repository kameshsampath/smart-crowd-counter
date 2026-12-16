import exifr from "exifr"
export type Coordinates = { latitude: number | null; longitude: number | null }
/** EXIF writes "YYYY:MM:DD HH:MM:SS"; the colon form is the only one with no zone. */
const EXIF_DATETIME = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/
export function coordinates(value: unknown): Coordinates {
    const empty = { latitude: null, longitude: null }
    if (!value || typeof value !== "object") return empty
    const { latitude, longitude } = value as Coordinates
    return typeof latitude === "number" && typeof longitude === "number"
        && Number.isFinite(latitude) && Number.isFinite(longitude)
        && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
        ? { latitude, longitude } : empty
}
export async function extractGps(buffer: Buffer): Promise<Coordinates> {
    try { return coordinates(await exifr.gps(buffer)) }
    catch (_error) { return coordinates(null) }
}

/**
 * A camera wall clock as "2026-01-09T09:00:00", which is what EXIF can support.
 *
 * The value is a reading off the camera's own clock, not an instant: EXIF stores no
 * offset, so the same bytes describe 09:00 to every reader. Anything that turns it
 * into a Date invents a zone, and the same photo then files under a different day on
 * a different machine.
 */
export function wallClockOf(value: unknown): string | null {
    if (typeof value !== "string") return null
    const parts = value.match(EXIF_DATETIME)
    if (!parts) return null
    const [, year, month, day, hour, minute, second] = parts
    return `${year}-${month}-${day}T${hour}:${minute}:${second}`
}

/**
 * When the camera said the photo was taken, or null when it did not say.
 *
 * `reviveValues: false` is the point: with its default parse, exifr hands back a
 * Date read in the machine's own zone, so a file holding 09:00 reads as 03:30Z here
 * and 09:00Z on a UTC box. The raw tag text is the only zone-free form available, and
 * a photo with no date tag stays null rather than borrowing the upload time.
 */
export async function extractCapturedAt(buffer: Buffer): Promise<string | null> {
    try {
        const parsed = await exifr.parse(buffer, {
            pick: ["DateTimeOriginal", "CreateDate"],
            translateValues: false,
            reviveValues: false,
        }) as Record<string, unknown> | undefined
        return wallClockOf(parsed?.DateTimeOriginal) ?? wallClockOf(parsed?.CreateDate)
    } catch (_error) { return null }
}