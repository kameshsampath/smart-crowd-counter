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
import { normalizeAnalysis, percentageOf } from "./crowd"
import { coordinates } from "./gps"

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

export type PhotoMeta = { latitude: number | null; longitude: number | null }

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

export async function putPhoto(path: string, bytes: Buffer, gps: PhotoMeta) {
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
    const rawLat = metaField(head.Metadata, "latitude")
    const rawLon = metaField(head.Metadata, "longitude")
    if (!rawLat || !rawLon) return { latitude: null, longitude: null }
    return coordinates({ latitude: Number(rawLat), longitude: Number(rawLon) })
}

export async function deletePhoto(path: string) {
    const s3 = storage()
    await s3.send(new DeleteObjectCommand({ Bucket: PHOTOS_BUCKET, Key: path }))
    try {
        await s3.send(new DeleteObjectCommand({ Bucket: RESULTS_BUCKET, Key: resultKey(path) }))
    } catch (_error) {
        /* cached analysis is best-effort */
    }
}

export function resultKey(path: string) {
    return `${path}.json`
}

export async function getCachedResult(path: string): Promise<unknown | null> {
    const s3 = storage()
    try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: PHOTOS_BUCKET, Key: path }))
        if (metaField(head.Metadata, "analyzed") === "true") {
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
            }
        }
    } catch (_error) {
        /* fall back to results bucket */
    }
    try {
        const response = await s3.send(new GetObjectCommand({ Bucket: RESULTS_BUCKET, Key: resultKey(path) }))
        return JSON.parse((await bodyBytes(response.Body)).toString("utf8"))
    } catch (_error) {
        return null
    }
}

export async function putCachedResult(path: string, analysis: unknown) {
    const s3 = storage()
    await ensureBuckets()
    const bytes = Buffer.from(JSON.stringify(analysis), "utf8")
    await s3.send(
        new PutObjectCommand({
            Bucket: RESULTS_BUCKET,
            Key: resultKey(path),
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
                    analyzed: "true",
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
