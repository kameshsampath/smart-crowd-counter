import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

import { describe, expect, it } from "vitest"

import { MAX_IMAGE_BYTES } from "@/lib/crowd"
import { extractGps } from "@/lib/gps"
import { validateImage } from "@/lib/validate-image"

const folder = path.join(process.cwd(), "data")

describe("sample photos in data/", () => {
    it("pass the upload route's validation and carry GPS for the map", async () => {
        const files = (await readdir(folder)).filter(file => /\.jpe?g$/i.test(file)).sort()
        expect(files.length).toBeGreaterThan(0)
        for (const file of files) {
            const bytes = await readFile(path.join(folder, file))
            expect(bytes.length, file).toBeLessThanOrEqual(MAX_IMAGE_BYTES)
            expect(await validateImage(file, bytes), file).toBe("jpg")
            const gps = await extractGps(bytes)
            expect(gps.latitude, file).not.toBeNull()
            expect(gps.longitude, file).not.toBeNull()
        }
    })
})
