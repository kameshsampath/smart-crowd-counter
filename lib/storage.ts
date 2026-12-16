import "server-only"
import {
    CopyObjectCommand,
    CreateBucketCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadBucketCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    PutObjectTaggingCommand,
    S3Client,
} from "@aws-sdk/client-s3"
import { normalizeAnalysis, percentageOf, promptVersionOf } from "./crowd"
import { coordinates, type Coordinates } from "./gps"

export const PHOTOS_BUCKET = process.env.S3_PHOTOS_BUCKET ?? "snaps"
export const RESULTS_BUCKET = process.env.S3_RESULTS_BUCKET ?? "analysis"

let client: S3Client

export function parseEndpoint(raw = process.env.S3_ENDPOINT ?? "localhost:9000", useTlsEnv = process.env.S3_USE_TLS) {
    const trimmed = raw.trim().replace(/\/+$/, "")
    const schemeMatch = trimmed.match(/^(https?):\/\//i)
    const hostPort = schemeMatch ? trimmed.slice(schemeMatch[0].length) : trimmed
    const match = hostPort.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/)
    if (!match) throw new Error(`Invalid S3_ENDPOINT: ${raw}`)
    const [, endPoint, port] = match
    const useSSL = useTlsEnv !== undefined ? useTlsEnv !== "false" : schemeMatch ? schemeMatch[1].toLowerCase() === "https" : true
    return {
        endPoint: endPoint.replace(/^\[|\]$/g, ""),
        port: port ? Number(port) : useSSL ? 443 : 80,
        useSSL,
    }
}

export function storage() {
    if (!client) {
        const { endPoint, port, useSSL } = parseEndpoint()
        client = new S3Client({
            // The SDK takes one URL where the previous client took host and port.
            endpoint: `${useSSL ? "https" : "http"}://${endPoint}:${port}`,
            region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1",
            // RustFS serves path-style URLs; virtual-hosted style would need DNS.
            forcePathStyle: true,
            credentials: {
                accessKeyId: process.env.S3_ACCESS_KEY ?? "",
                secretAccessKey: process.env.S3_SECRET_KEY ?? "",
            },
        })
    }
    return client
}

let bucketsReady: Promise<void> | undefined
export function ensureBuckets() {
    if (!bucketsReady) {
        const s3 = storage()
        bucketsReady = (async () => {
            for (const bucket of [PHOTOS_BUCKET, RESULTS_BUCKET]) {
                try {
                    await s3.send(new HeadBucketCommand({ Bucket: bucket }))
                } catch (_error) {
                    await s3.send(new CreateBucketCommand({ Bucket: bucket }))
                }
            }
        })()
    }
    return bucketsReady
}

export type StoredObject = { path: string; size: number; modified: Date }

export async function listPhotos(): Promise<StoredObject[]> {
    const s3 = storage()
    await ensureBuckets()
    const objects: StoredObject[] = []
    let token: string | undefined
    do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: PHOTOS_BUCKET, ContinuationToken: token }))
        for (const object of page.Contents ?? []) {
            if (object.Key && isImagePath(object.Key)) {
                objects.push({ path: object.Key, size: object.Size ?? 0, modified: object.LastModified ?? new Date(0) })
            }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
    return objects.sort((a, b) => b.modified.getTime() - a.modified.getTime() || a.path.localeCompare(b.path))
}

export function isImagePath(path: string) {
    return /\.(jpe?g|png)$/i.test(path)
}

/**
 * What the photo itself says about place and time. `capturedAt` is the camera's wall
 * clock, zone-free by construction (EXIF has no offset), and null when the file has
 * no date tag: the upload time lives in `analyzed_at` and is not borrowed for it.
 * `city` is the reverse-geocoded place name, null when the photo has no GPS or the
 * geocoder could not answer.
 */
export type PhotoMeta = { latitude: number | null; longitude: number | null; capturedAt: string | null; city: string | null }

/** The upload-time facts the photo object carries in its metadata. */
export type PhotoFacts = Coordinates & { capturedAt: string | null; city: string | null }

function contentTypeFor(path: string) {
    return path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg"
}

function metaField(meta: Record<string, string> | undefined, key: string): string {
    if (!meta) return ""
    const val = meta[key] ?? meta[key.replace(/_/g, "-")] ?? meta[`x-amz-meta-${key}`] ?? meta[`x-amz-meta-${key.replace(/_/g, "-")}`]
    return typeof val === "string" ? val.trim() : ""
}

type StreamBody = { transformToByteArray(): Promise<Uint8Array> }

async function bodyBytes(body: unknown): Promise<Buffer> {
    const stream = body as StreamBody | undefined
    if (!stream || typeof stream.transformToByteArray !== "function") throw new Error("empty S3 response body")
    return Buffer.from(await stream.transformToByteArray())
}

/**
 * User metadata travels in a header, and a signed header must be US-ASCII: the SDK
 * signs the value it sends, so a name like "São Paulo" makes the server compute a
 * different signature and answer `SignatureDoesNotMatch`. Ward names are not ASCII in
 * most of the world, so they are transliterated to their base letters, which keeps
 * "Sao Paulo" stable and readable in a partition value. Anything still outside the
 * header charset after that is dropped rather than sent, because failing an upload
 * over a place name is worse than a coarser city.
 */
function metaAscii(value: string): string {
    return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "").trim()
}

export async function putPhoto(path: string, bytes: Buffer, gps: PhotoFacts) {
    const s3 = storage()
    await ensureBuckets()
    const hasGps = gps.latitude !== null && gps.longitude !== null
    await s3.send(
        new PutObjectCommand({
            Bucket: PHOTOS_BUCKET,
            Key: path,
            Body: bytes,
            ContentLength: bytes.length,
            ContentType: contentTypeFor(path),
            Metadata: {
                latitude: hasGps ? String(gps.latitude) : "",
                longitude: hasGps ? String(gps.longitude) : "",
                captured_at: gps.capturedAt ?? "",
                // A partition value once the table records it, so it is bounded and
                // free of anything a key or a path would choke on, and ASCII so the
                // signed request survives a non-Latin place name.
                city: metaAscii(gps.city ?? ""),
                analyzed: "false",
            },
        }),
    )
    try {
        await s3.send(
            new PutObjectTaggingCommand({
                Bucket: PHOTOS_BUCKET,
                Key: path,
                Tagging: { TagSet: [{ Key: "analyzed", Value: "false" }, { Key: "has_gps", Value: hasGps ? "true" : "false" }] },
            }),
        )
    } catch (_error) {
        /* tagging is best-effort on S3 stores */
    }
}

export async function getPhoto(path: string): Promise<{ bytes: Buffer; contentType: string }> {
    const s3 = storage()
    const response = await s3.send(new GetObjectCommand({ Bucket: PHOTOS_BUCKET, Key: path }))
    return { bytes: await bodyBytes(response.Body), contentType: contentTypeFor(path) }
}

export async function photoMeta(path: string): Promise<PhotoMeta> {
    const s3 = storage()
    const head = await s3.send(new HeadObjectCommand({ Bucket: PHOTOS_BUCKET, Key: path }))
    const rawCapturedAt = metaField(head.Metadata, "captured_at")
    const capturedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(rawCapturedAt) ? rawCapturedAt : null
    const rawCity = metaField(head.Metadata, "city")
    const city = rawCity ? rawCity.slice(0, 120) : null
    const rawLat = metaField(head.Metadata, "latitude")
    const rawLon = metaField(head.Metadata, "longitude")
    if (!rawLat || !rawLon) return { latitude: null, longitude: null, capturedAt, city }
    return { ...coordinates({ latitude: Number(rawLat), longitude: Number(rawLon) }), capturedAt, city }
}

export async function deletePhoto(path: string) {
    const s3 = storage()
    await s3.send(new DeleteObjectCommand({ Bucket: PHOTOS_BUCKET, Key: path }))
    try {
        await deleteCachedResults(path)
    } catch (error) {
        // The photo is gone either way; a leftover cache entry costs a GET, not a bug.
        console.error("[crowd] clearing cached analysis failed", error)
    }
}

/**
 * Cache keys carry the prompt version, so a caller cannot name every object a photo
 * owns: list the bucket and delete what ends with the photo's own path. The bucket
 * holds one small JSON per analysis, so one listing per deleted photo is cheap here
 * and correct, where guessing a version would leak objects on every prompt edit.
 */
async function deleteCachedResults(path: string) {
    const s3 = storage()
    const flat = resultKey(path)
    const stale: string[] = []
    let token: string | undefined
    do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: RESULTS_BUCKET, ContinuationToken: token }))
        for (const object of page.Contents ?? []) {
            const key = object.Key
            if (key && (key === flat || key.endsWith(`/${flat}`))) stale.push(key)
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
    for (const key of stale) {
        await s3.send(new DeleteObjectCommand({ Bucket: RESULTS_BUCKET, Key: key }))
    }
}

/**
 * Where one analysis lives. With a prompt version it is `<version>/<photo>.json`; with
 * none it is the flat key older versions of this app wrote, which is still read so a
 * clone that has not re-analysed anything keeps its cache.
 */
export function resultKey(path: string, version: string | null = null) {
    return version ? `${version}/${path}.json` : `${path}.json`
}

export async function getCachedResult(path: string, version: string | null = null): Promise<unknown | null> {
    const s3 = storage()
    try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: PHOTOS_BUCKET, Key: path }))
        const stamped = metaField(head.Metadata, "prompt_version")
        // The stamp is the fast path: no GET, one HEAD. It only answers for the prompt
        // in force, unless the agent cannot be asked at all, in which case serving what
        // is stamped beats serving nothing.
        if (metaField(head.Metadata, "analyzed") === "true" && (version === null || stamped === version)) {
            const rawAttendees = metaField(head.Metadata, "total_attendees")
            const rawHands = metaField(head.Metadata, "raised_hands")
            const rawCaption = metaField(head.Metadata, "caption")
            const attendees = rawAttendees !== "" ? Number(rawAttendees) : null
            const hands = rawHands !== "" ? Number(rawHands) : null
            let caption: string | null = null
            if (rawCaption) {
                try { caption = decodeURIComponent(rawCaption) } catch (_error) { caption = rawCaption }
            }
            return {
                total_attendees: attendees,
                raised_hands: hands,
                percentage_with_hands_up: percentageOf(attendees, hands),
                caption,
                prompt_version: promptVersionOf(stamped),
            }
        }
    } catch (_error) {
        /* fall back to results bucket */
    }
    try {
        const response = await s3.send(new GetObjectCommand({ Bucket: RESULTS_BUCKET, Key: resultKey(path, version) }))
        return JSON.parse((await bodyBytes(response.Body)).toString("utf8"))
    } catch (_error) {
        return null
    }
}

export async function putCachedResult(path: string, analysis: unknown) {
    const s3 = storage()
    await ensureBuckets()
    // The version comes from the answer itself, not from a second lookup: the agent
    // knows which prompt produced these numbers. An answer without one (an older
    // agent image) keeps the flat key, so the two versions of the app share a cache.
    const version = promptVersionOf((analysis as Record<string, unknown> | null)?.prompt_version)
    const bytes = Buffer.from(JSON.stringify(analysis), "utf8")
    await s3.send(
        new PutObjectCommand({
            Bucket: RESULTS_BUCKET,
            Key: resultKey(path, version),
            Body: bytes,
            ContentLength: bytes.length,
            ContentType: "application/json",
        }),
    )

    try {
        const gps = await photoMeta(path)
        const hasGps = gps.latitude !== null && gps.longitude !== null
        const { attendees, hands, caption } = normalizeAnalysis(analysis)
        const percentage = percentageOf(attendees, hands)
        const tags: Record<string, string> = { analyzed: "true", has_gps: hasGps ? "true" : "false" }
        if (attendees !== null) tags.attendees = String(attendees)
        if (hands !== null) tags.hands = String(hands)
        await s3.send(
            new CopyObjectCommand({
                // Copy onto itself: the only portable way to replace an object's
                // user metadata and tags without re-uploading the bytes.
                Bucket: PHOTOS_BUCKET,
                Key: path,
                CopySource: `${PHOTOS_BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`,
                MetadataDirective: "REPLACE",
                // S3 rejects a Tagging header without its directive: the whole copy
                // fails, and with it the metadata stamp on the photo.
                TaggingDirective: "REPLACE",
                ContentType: contentTypeFor(path),
                Metadata: {
                    latitude: hasGps ? String(gps.latitude) : "",
                    longitude: hasGps ? String(gps.longitude) : "",
                    // The copy replaces the whole metadata map, so the upload-time
                    // facts have to be carried over here or the stamp erases them.
                    captured_at: gps.capturedAt ?? "",
                    city: gps.city ?? "",
                    analyzed: "true",
                    // Recorded so a stale stamp is detectable instead of permanent: a
                    // photo stamped by another prompt reads as un-analysed next time.
                    prompt_version: version ?? "",
                    total_attendees: attendees === null ? "" : String(attendees),
                    raised_hands: hands === null ? "" : String(hands),
                    percentage_with_hands_up: percentage === null ? "" : String(percentage),
                    caption: caption ? encodeURIComponent(caption) : "",
                },
                Tagging: new URLSearchParams(tags).toString(),
            }),
        )
    } catch (error) {
        // The analysis cache above is the source of truth for the dashboard; a failed
        // stamp only costs the photo its metadata. Say so rather than hide it.
        console.error("[crowd] stamping the photo metadata failed", error)
    }
}
