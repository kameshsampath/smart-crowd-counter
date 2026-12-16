import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import exifr from "exifr"
import { afterAll, describe, expect, it } from "vitest"

import { extractGps } from "@/lib/gps"
import { validateImage } from "@/lib/validate-image"

const generator = path.join(process.cwd(), "scripts", "generate-sample-photos.mjs")
const folders: string[] = []

type Photo = {
    file: string
    session: string
    edge_case: string | null
    figures: number
    hands: number
    city: string
    latitude: number
    longitude: number
    captured_at: string
    has_gps: boolean
    has_exif_datetime: boolean
    bytes: number
    sha256: string
}

type Manifest = { mode: string; seed: number; count: number; edge_cases: string[]; captured_at_semantics: string; photos: Photo[] }

/** Runs the generator into a throwaway folder and reads back what it declared. */
async function generate(...args: string[]) {
    const out = await mkdtemp(path.join(os.tmpdir(), "corpus-"))
    folders.push(out)
    execFileSync(process.execPath, [generator, ...args, "--out", out], { stdio: "pipe" })
    const raw = await readFile(path.join(out, "manifest.json"), "utf8")
    return { out, raw, manifest: JSON.parse(raw) as Manifest }
}

/** The wall clock a reader sees, with no zone: what EXIF actually stores. */
function wallClockOf(date: Date) {
    const pad = (value: number) => String(value).padStart(2, "0")
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
        + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function byEdgeCase(manifest: Manifest, edgeCase: string) {
    const photo = manifest.photos.find(candidate => candidate.edge_case === edgeCase)
    if (!photo) throw new Error(`no ${edgeCase} photo in the corpus: ${manifest.edge_cases.join(", ")}`)
    return photo
}

afterAll(async () => {
    await Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true })))
})

describe("corpus generator", () => {
    it("writes a manifest with the ground truth each photo carries", async () => {
        const { manifest } = await generate("--count", "6", "--seed", "1234")

        expect(manifest.mode).toBe("corpus")
        expect(manifest.seed).toBe(1234)
        expect(manifest.count).toBe(6)
        expect(manifest.captured_at_semantics).toContain("wall clock")
        expect(manifest.photos).toHaveLength(6)
        for (const photo of manifest.photos) {
            expect(photo.file, photo.file).toMatch(/^photo-\d+\.jpg$/)
            expect(photo.session, photo.file).toMatch(/^sess-\d{2}$/)
            expect(Number.isInteger(photo.figures), photo.file).toBe(true)
            expect(Number.isInteger(photo.hands), photo.file).toBe(true)
            expect(photo.figures, photo.file).toBeGreaterThanOrEqual(0)
            expect(photo.hands, photo.file).toBeGreaterThanOrEqual(0)
            expect(photo.hands, photo.file).toBeLessThanOrEqual(photo.figures)
            expect(photo.city.length, photo.file).toBeGreaterThan(0)
            // No trailing Z and no offset: EXIF has no zone field, so claiming one
            // makes the same file a different instant on every machine that reads it.
            expect(photo.captured_at, photo.file).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
        }
    }, 60_000)

    it("opens a corpus with the five edge cases, and the files agree with the manifest", async () => {
        const { out, manifest } = await generate("--count", "6", "--seed", "1234")

        expect([...manifest.edge_cases].sort()).toEqual(
            ["empty-room", "low-light", "no-datetime", "no-gps", "occluded"],
        )
        expect(byEdgeCase(manifest, "empty-room").figures).toBe(0)

        for (const photo of manifest.photos) {
            const bytes = await readFile(path.join(out, photo.file))
            expect(bytes.length, photo.file).toBe(photo.bytes)
            expect(createHash("sha256").update(bytes).digest("hex"), photo.file).toBe(photo.sha256)
            expect(await validateImage(photo.file, bytes), photo.file).toBe("jpg")

            const gps = await extractGps(bytes)
            if (photo.has_gps) {
                expect(gps.latitude, photo.file).not.toBeNull()
                expect(gps.longitude, photo.file).not.toBeNull()
            } else {
                expect(gps.latitude, photo.file).toBeNull()
                expect(gps.longitude, photo.file).toBeNull()
            }

            const parsed = await exifr.parse(bytes)
            if (photo.has_exif_datetime) {
                // Compare the wall clock, not an instant: this same file reads as
                // 03:30Z on an IST machine and 06:00Z on a Nairobi one.
                expect(wallClockOf(parsed?.DateTimeOriginal as Date), photo.file).toBe(photo.captured_at)
            } else {
                expect(parsed?.DateTimeOriginal, photo.file).toBeUndefined()
            }
        }
    }, 60_000)

    it("is reproducible for a seed and differs for another", async () => {
        const first = await generate("--count", "6", "--seed", "1234")
        const again = await generate("--count", "6", "--seed", "1234")
        const other = await generate("--count", "6", "--seed", "4321")

        expect(again.raw).toBe(first.raw)
        expect(other.raw).not.toBe(first.raw)
    }, 60_000)

    it("keeps the eight demo photos one scene each, with no edge cases", async () => {
        const { manifest } = await generate("--seed", "1234")

        expect(manifest.mode).toBe("demo")
        expect(manifest.edge_cases).toEqual([])
        expect(manifest.photos.map(photo => photo.file)).toEqual([
            "session-01.jpg", "session-02.jpg", "session-03.jpg", "session-04.jpg",
            "session-05.jpg", "session-06.jpg", "session-07.jpg", "session-08.jpg",
        ])
        expect(manifest.photos.map(photo => photo.figures)).toEqual([7, 12, 17, 23, 28, 34, 41, 48])
    }, 60_000)
})
