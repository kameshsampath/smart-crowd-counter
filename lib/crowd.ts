export const MAX_IMAGE_BYTES = 3_750_000
export const MAX_DIMENSION = 8000
export const MAX_FILES = 4
/** One page of the photo list. Four uploads at a time, so twelve is three uploads. */
export const PAGE_SIZE = 12
/** A page larger than this buys nothing: the list is read by a person. */
export const MAX_PAGE_SIZE = 48

export type PageWindow = { page: number; pageSize: number; pages: number; start: number; end: number }

/**
 * Where one page starts and ends, given how many photos exist.
 *
 * Requested values come from a URL, so everything is clamped rather than trusted: a
 * page past the end lands on the last page, which keeps a stale bookmark useful, and a
 * nonsense size falls back to the default instead of returning the whole library.
 * `start` and `end` are 1-based and inclusive, ready for "showing 13-24 of 340"; an
 * empty library reports 0 for both.
 */
export function pageWindow(total: number, requestedPage: unknown, requestedSize: unknown = PAGE_SIZE): PageWindow {
    const pageSize = clampSize(requestedSize)
    const pages = Math.max(1, Math.ceil(total / pageSize))
    const page = Math.min(pages, clampPage(requestedPage))
    return {
        page,
        pageSize,
        pages,
        start: total === 0 ? 0 : (page - 1) * pageSize + 1,
        end: Math.min(total, page * pageSize),
    }
}

function clampSize(value: unknown): number {
    const size = Math.trunc(Number(value))
    if (!Number.isFinite(size) || size < 1) return PAGE_SIZE
    return Math.min(MAX_PAGE_SIZE, size)
}

function clampPage(value: unknown): number {
    const page = Math.trunc(Number(value))
    return Number.isFinite(page) && page >= 1 ? page : 1
}

export const PROMPT_PATTERN = `POST /analyze  (ADK agent service)
{
  "path": "session-1-<uuid>.jpg"
}

-- 1. Photo is uploaded to the 'snaps' bucket with EXIF GPS in S3 object metadata & tags.
-- 2. The ADK agent fetches the photo directly from 'snaps', downscales an in-memory copy
--    (<=1280px) to fit the model's context window, and prompts the vision model for JSON:
--    { total_attendees, raised_hands, percentage_with_hands_up, caption }
-- 3. The instructions live in agent/prompts/crowd-v1.md. The version is the first 12 hex
--    characters of that file's sha256, and the agent answers with prompt_version.
-- 4. Results are cached in 'analysis' at <prompt_version>/<photo>.json and stamped onto
--    the photo's S3 metadata/tags with the same version, so a photo is not sent to the
--    model again while the prompt version is unchanged. Edit the prompt and the version
--    changes, the cache key no longer matches, and the photo is re-analysed on demand.
-- 5. With ICEBERG_ENABLED on, every fresh analysis is also appended to an Apache
--    Iceberg table (crowd.analyses) as history: one row per run, one commit per batch.
--    The cache above stays the fast path and answers on its own when the table does not.`

/**
 * A prompt version is the first 12 hex of the prompt file's sha256. It becomes an S3
 * key segment, so anything else is rejected rather than written: the value arrives
 * over HTTP, and a path in a key is a path traversal waiting to happen.
 */
export function promptVersionOf(value: unknown): string | null {
    return typeof value === "string" && /^[0-9a-f]{12}$/.test(value) ? value : null
}

export type Photo = {
    latitude?: number | null
    longitude?: number | null
    path: string
    size: number
    modified: string | null
    attendees: number | null
    hands: number | null
    percentage: number | null
    caption: string | null
}

/** A place on the map and the photos taken there. */
export type MapPin = { latitude: number; longitude: number; photos: Photo[] }

/**
 * One pin per distinct coordinate, each carrying the photos at that point.
 *
 * Grouping by coordinate rather than per photo, because a photo's position is its own
 * fact and two photos a few metres apart are not two places. The number on the pin is how
 * many photos it holds, which is what the popup lists; it is not an index, and it is not
 * a count of sessions. Photos without a full location are left out, since there is nowhere
 * to draw them.
 */
export function mapPins(photos: Photo[]): MapPin[] {
    const byPlace = new Map<string, MapPin>()
    for (const photo of photos) {
        if (typeof photo.latitude !== "number" || typeof photo.longitude !== "number") continue
        const key = `${photo.latitude},${photo.longitude}`
        const pin = byPlace.get(key)
        if (pin) pin.photos.push(photo)
        else byPlace.set(key, { latitude: photo.latitude, longitude: photo.longitude, photos: [photo] })
    }
    return [...byPlace.values()]
}

export function exceedsMaxDimension(width: number, height: number): boolean {
    return width > MAX_DIMENSION || height > MAX_DIMENSION
}

export function imageExtension(name: string): string | null {
    const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase()
    return ["jpg", "jpeg", "png"].includes(extension) ? extension : null
}

export function safeImagePath(value: string): boolean {
    return value.length > 0 && value.length <= 250 && /^[A-Za-z0-9_. -]+$/.test(value)
        && !value.includes("..") && !value.startsWith(".") && imageExtension(value) !== null
}

export function normalizeAnalysis(analysis: unknown): Pick<Photo, "attendees" | "hands" | "caption"> {
    const count = (value: unknown) => {
        if (value === null || value === undefined || value === "" || typeof value === "boolean") return null
        const numeric = Number(value)
        return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null
    }
    if (!analysis || typeof analysis !== "object") return { attendees: null, hands: null, caption: null }
    const { total_attendees, raised_hands, caption } = analysis as Record<string, unknown>
    const attendees = count(total_attendees)
    let hands = count(raised_hands)
    if (hands !== null && attendees !== null && hands > attendees) hands = null
    return {
        attendees,
        hands,
        caption: typeof caption === "string" && caption.trim() ? caption.trim() : null,
    }
}

export function percentageOf(attendees: number | null, hands: number | null): number | null {
    return attendees !== null && attendees > 0 && hands !== null ? Math.round(hands / attendees * 1000) / 10 : null
}

export function sumKnown(photos: Photo[], key: "attendees" | "hands"): number | null {
    const values = photos.map(photo => photo[key]).filter(value => value !== null)
    return values.length ? values.reduce((total, value) => total + value, 0) : null
}
