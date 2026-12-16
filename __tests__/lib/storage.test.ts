import { beforeEach, describe, expect, it, vi } from "vitest"

const send = vi.hoisted(() => vi.fn())

vi.mock("server-only", () => ({}))
// Only the client is mocked: the command classes stay real, so the tests assert on
// what the SDK would actually put on the wire.
vi.mock("@aws-sdk/client-s3", async importOriginal => {
    const actual = await importOriginal<typeof import("@aws-sdk/client-s3")>()
    return {
        ...actual,
        S3Client: class {
            send = send
        },
    }
})

import { deletePhoto, getCachedResult, parseEndpoint, photoMeta, putCachedResult, putPhoto, resultKey } from "@/lib/storage"

type Input = Record<string, unknown>
let responses: Record<string, (input: Input) => unknown>

const sentNames = () => send.mock.calls.map(([command]) => (command as object).constructor.name)
const inputFor = (name: string) => {
    const call = send.mock.calls.find(([command]) => (command as object).constructor.name === name)
    if (!call) throw new Error(`${name} was never sent`)
    return (call[0] as { input: Input }).input
}

beforeEach(() => {
    send.mockReset()
    responses = {}
    send.mockImplementation(async (command: { constructor: { name: string }; input: Input }) => {
        const handler = responses[command.constructor.name]
        return handler ? handler(command.input) : {}
    })
})

describe("S3 storage helpers", () => {
    it("returns null GPS coordinates when object metadata is empty or missing", async () => {
        responses.HeadObjectCommand = () => ({ Metadata: { latitude: "", longitude: "" } })
        expect(await photoMeta("photo.jpg")).toEqual({ latitude: null, longitude: null, capturedAt: null, city: null })

        responses.HeadObjectCommand = () => ({ Metadata: {} })
        expect(await photoMeta("photo.jpg")).toEqual({ latitude: null, longitude: null, capturedAt: null, city: null })

        expect(inputFor("HeadObjectCommand")).toMatchObject({ Bucket: "snaps", Key: "photo.jpg" })
    })

    it("parses valid GPS object metadata and rejects partial or out-of-range coordinates", async () => {
        responses.HeadObjectCommand = () => ({ Metadata: { latitude: "37.7749", longitude: "-122.4194" } })
        expect(await photoMeta("photo.jpg")).toEqual({ latitude: 37.7749, longitude: -122.4194, capturedAt: null, city: null })

        responses.HeadObjectCommand = () => ({ Metadata: { latitude: "0", longitude: "0" } })
        expect(await photoMeta("photo.jpg")).toEqual({ latitude: 0, longitude: 0, capturedAt: null, city: null })

        responses.HeadObjectCommand = () => ({ Metadata: { latitude: "95", longitude: "0" } })
        expect(await photoMeta("photo.jpg")).toEqual({ latitude: null, longitude: null, capturedAt: null, city: null })

        responses.HeadObjectCommand = () => ({ Metadata: { latitude: "37.7749", longitude: "" } })
        expect(await photoMeta("photo.jpg")).toEqual({ latitude: null, longitude: null, capturedAt: null, city: null })
    })

    it("reads cached analysis directly from RustFS S3 photo metadata when analyzed=true", async () => {
        responses.HeadObjectCommand = () => ({
            Metadata: {
                analyzed: "true",
                total_attendees: "40",
                raised_hands: "10",
                caption: encodeURIComponent("Keynote audience with raised hands."),
            },
        })
        expect(await getCachedResult("photo.jpg")).toEqual({
            total_attendees: 40,
            raised_hands: 10,
            percentage_with_hands_up: 25,
            caption: "Keynote audience with raised hands.",
            prompt_version: null,
        })
        expect(sentNames()).not.toContain("GetObjectCommand")
    })

    it("falls back to the analysis bucket JSON when the photo carries no stamped metadata", async () => {
        responses.HeadObjectCommand = () => ({ Metadata: { analyzed: "false" } })
        responses.GetObjectCommand = () => ({
            Body: { transformToByteArray: async () => new TextEncoder().encode('{"total_attendees":7,"raised_hands":1}') },
        })
        expect(await getCachedResult("photo.jpg")).toEqual({ total_attendees: 7, raised_hands: 1 })
        expect(inputFor("GetObjectCommand")).toMatchObject({ Bucket: "analysis", Key: "photo.jpg.json" })
    })

    it("returns null when neither the photo metadata nor the cached JSON is readable", async () => {
        responses.HeadObjectCommand = () => { throw new Error("NoSuchKey") }
        responses.GetObjectCommand = () => { throw new Error("NoSuchKey") }
        expect(await getCachedResult("missing.jpg")).toBeNull()
    })

    it("transliterates a city to ASCII so the signed metadata header stays valid", async () => {
        // RustFS answers SignatureDoesNotMatch when metadata carries non-ASCII, and the
        // SDK signs what it sends, so "São Paulo" used to fail the whole upload.
        await putPhoto("sao.jpg", Buffer.from("jpeg"), { latitude: -23.5505, longitude: -46.6333, capturedAt: null, city: "São Paulo" })
        expect(inputFor("PutObjectCommand")).toMatchObject({ Metadata: { city: "Sao Paulo" } })
    })

    it("uploads a photo with GPS metadata and its tags", async () => {
        await putPhoto("session.jpg", Buffer.from("jpeg"), { latitude: 12.9748, longitude: 77.5905, capturedAt: "2026-01-09T09:00:00", city: "Bengaluru" })
        expect(inputFor("PutObjectCommand")).toMatchObject({
            Bucket: "snaps",
            Key: "session.jpg",
            ContentType: "image/jpeg",
            Metadata: { latitude: "12.9748", longitude: "77.5905", captured_at: "2026-01-09T09:00:00", city: "Bengaluru", analyzed: "false" },
        })
        expect(inputFor("PutObjectTaggingCommand")).toMatchObject({
            Bucket: "snaps",
            Key: "session.jpg",
            Tagging: { TagSet: [{ Key: "analyzed", Value: "false" }, { Key: "has_gps", Value: "true" }] },
        })
    })

    it("stamps the photo copy with the analysis and tags the result", async () => {
        responses.HeadObjectCommand = () => ({ Metadata: { latitude: "37.7749", longitude: "-122.4194", captured_at: "2026-01-09T09:00:00", city: "San Francisco" } })
        await putCachedResult("session.jpg", { total_attendees: 40, raised_hands: 10, caption: "A keynote with raised hands." })

        expect(inputFor("PutObjectCommand")).toMatchObject({ Bucket: "analysis", Key: "session.jpg.json", ContentType: "application/json" })
        const copy = inputFor("CopyObjectCommand")
        expect(copy).toMatchObject({
            Bucket: "snaps",
            Key: "session.jpg",
            CopySource: "snaps/session.jpg",
            MetadataDirective: "REPLACE",
            TaggingDirective: "REPLACE",
            Metadata: {
                analyzed: "true",
                latitude: "37.7749",
                longitude: "-122.4194",
                // The stamp replaces the metadata map, so the upload-time facts are carried over.
                captured_at: "2026-01-09T09:00:00",
                city: "San Francisco",
                total_attendees: "40",
                raised_hands: "10",
                percentage_with_hands_up: "25",
                caption: encodeURIComponent("A keynote with raised hands."),
            },
        })
        expect(new URLSearchParams(copy.Tagging as string).get("analyzed")).toBe("true")
        expect(new URLSearchParams(copy.Tagging as string).get("attendees")).toBe("40")
    })

    it("serves the stamp only while its prompt version is the one in force", async () => {
        responses.HeadObjectCommand = () => ({
            Metadata: { analyzed: "true", total_attendees: "40", raised_hands: "10", prompt_version: "aaaaaaaaaaaa" },
        })
        // Same version: the stamp answers, and nothing is fetched from the bucket.
        expect(await getCachedResult("photo.jpg", "aaaaaaaaaaaa")).toMatchObject({ total_attendees: 40, prompt_version: "aaaaaaaaaaaa" })
        expect(sentNames()).not.toContain("GetObjectCommand")

        // Another version: the stamp is stale, so the versioned cache is tried instead.
        send.mockClear()
        responses.GetObjectCommand = () => { throw new Error("NoSuchKey") }
        expect(await getCachedResult("photo.jpg", "bbbbbbbbbbbb")).toBeNull()
        expect(inputFor("GetObjectCommand")).toMatchObject({ Bucket: "analysis", Key: "bbbbbbbbbbbb/photo.jpg.json" })
    })

    it("keeps serving the stamp when the agent cannot be asked for a version", async () => {
        // A null version means "unknown", not "stale": without the agent there is
        // nothing to compare against, and a served cache beats an outage.
        responses.HeadObjectCommand = () => ({
            Metadata: { analyzed: "true", total_attendees: "12", raised_hands: "3", prompt_version: "aaaaaaaaaaaa" },
        })
        expect(await getCachedResult("photo.jpg", null)).toMatchObject({ total_attendees: 12, prompt_version: "aaaaaaaaaaaa" })
        expect(sentNames()).not.toContain("GetObjectCommand")
    })

    it("writes the cache under the prompt version the answer came back with", async () => {
        expect(resultKey("photo.jpg")).toBe("photo.jpg.json")
        expect(resultKey("photo.jpg", "aaaaaaaaaaaa")).toBe("aaaaaaaaaaaa/photo.jpg.json")

        responses.HeadObjectCommand = () => ({ Metadata: {} })
        await putCachedResult("session.jpg", { total_attendees: 7, raised_hands: 1, prompt_version: "aaaaaaaaaaaa" })

        expect(inputFor("PutObjectCommand")).toMatchObject({ Bucket: "analysis", Key: "aaaaaaaaaaaa/session.jpg.json" })
        expect(inputFor("CopyObjectCommand")).toMatchObject({ Metadata: { analyzed: "true", prompt_version: "aaaaaaaaaaaa" } })
    })

    it("refuses a prompt version that would escape the cache prefix", async () => {
        // The version becomes a key segment, so anything but 12 hex characters falls
        // back to the flat key rather than writing outside the bucket layout.
        responses.HeadObjectCommand = () => ({ Metadata: {} })
        await putCachedResult("session.jpg", { total_attendees: 7, prompt_version: "../../etc/passwd" })

        expect(inputFor("PutObjectCommand")).toMatchObject({ Key: "session.jpg.json" })
        expect(inputFor("CopyObjectCommand")).toMatchObject({ Metadata: { prompt_version: "" } })
    })

    it("deletes the photo and every prompt's cached copy of it", async () => {
        responses.ListObjectsV2Command = () => ({
            Contents: [
                { Key: "aaaaaaaaaaaa/session.jpg.json" },
                { Key: "bbbbbbbbbbbb/session.jpg.json" },
                { Key: "session.jpg.json" },
                { Key: "another.jpg.json" },
            ],
            IsTruncated: false,
        })
        await deletePhoto("session.jpg")

        const deleted = send.mock.calls
            .filter(([command]) => (command as object).constructor.name === "DeleteObjectCommand")
            .map(([command]) => (command as { input: { Bucket: string; Key: string } }).input)
        expect(deleted).toEqual([
            { Bucket: "snaps", Key: "session.jpg" },
            { Bucket: "analysis", Key: "aaaaaaaaaaaa/session.jpg.json" },
            { Bucket: "analysis", Key: "bbbbbbbbbbbb/session.jpg.json" },
            { Bucket: "analysis", Key: "session.jpg.json" },
        ])
    })

    it("parses host:port endpoints with an explicit TLS hint", () => {
        expect(parseEndpoint("rustfs:9000", "false")).toEqual({ endPoint: "rustfs", port: 9000, useSSL: false })
    })

    it("derives TLS from the endpoint scheme when S3_USE_TLS is unset", () => {
        // The default argument reads S3_USE_TLS, which mise.toml sets to "false" for
        // the local stack; clear it so these assertions exercise the scheme-only path.
        const saved = process.env.S3_USE_TLS
        delete process.env.S3_USE_TLS
        try {
            expect(parseEndpoint("http://localhost:9000/", undefined)).toEqual({ endPoint: "localhost", port: 9000, useSSL: false })
            expect(parseEndpoint("https://s3.example.com", undefined)).toEqual({ endPoint: "s3.example.com", port: 443, useSSL: true })
        } finally {
            if (saved === undefined) delete process.env.S3_USE_TLS
            else process.env.S3_USE_TLS = saved
        }
    })
})
