// Uploads a generated corpus through the app's own upload route, so the resulting
// rows are indistinguishable from a user's: EXIF is read, the city resolved, and
// captured_at taken from the camera's clock by the same code path.
//
// Two things depend on this existing. Analysis history only becomes interesting
// with more than a page of photos, and `captured_at` and `city` only carry values
// for photos the app uploaded, because both are derived at upload. Copying files
// straight into the `snaps` bucket leaves those columns null, which collapses the
// day and city partitions into one null partition.
//
// Usage:
//   node scripts/upload-corpus.mjs                       # .corpus/, 100 photos
//   node scripts/upload-corpus.mjs --count 24            # a quick run
//   node scripts/upload-corpus.mjs --dir /tmp/x --url http://localhost:3000
//   node scripts/upload-corpus.mjs --include-edge-cases   # add the five hard cases
//
// Uploads go four at a time, the app's own limit. Nothing here analyzes a photo:
// analysis is a page load, so the rows appear as the dashboard is browsed.

import { readFile } from "node:fs/promises"
import path from "node:path"

const args = process.argv.slice(2)
const option = (name, fallback) => {
    const at = args.indexOf(`--${name}`)
    return at === -1 ? fallback : args[at + 1]
}
const flag = name => args.includes(`--${name}`)

const dir = path.resolve(option("dir", ".corpus"))
const baseUrl = option("url", process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "")
const count = Number(option("count", "100"))
const includeEdgeCases = flag("include-edge-cases")
const appUploadLimit = 4

if (!Number.isInteger(count) || count < 1) {
    console.error(`--count must be a positive integer, got ${option("count", "100")}`)
    process.exit(2)
}

const manifestFile = path.join(dir, "manifest.json")
let manifest
try {
    manifest = JSON.parse(await readFile(manifestFile, "utf8"))
} catch (error) {
    // The first run of this script is almost always before `mise run corpus`, so the
    // missing manifest is the expected mistake and gets the command that fixes it.
    console.error(`cannot read ${manifestFile}: generate a corpus with \`mise run corpus\` first`)
    process.exit(1)
}
const edgeCases = new Set(manifest.edge_cases ?? [])
// Edge cases mislead a happy-path demo (an empty room, a photo with no date), so they
// stay out unless asked for. They are the interesting rows for a model comparison.
const photos = (includeEdgeCases ? manifest.photos : manifest.photos.filter(photo => !photo.edge_case))
    .slice(0, count)

if (!photos.length) {
    console.error(`no uploadable photos in ${dir}: generate a corpus with \`mise run corpus\` first`)
    process.exit(1)
}

// Asking for a hundred photos and quietly sending nineteen is worse than failing: the
// reader believes the table has a hundred rows in it.
if (photos.length < count) {
    console.warn(`asked for ${count} photos, ${dir} holds ${photos.length} uploadable: generate more with \`COUNT=${count} mise run corpus\``)
}

async function upload(batch) {
    const form = new FormData()
    for (const photo of batch) {
        const bytes = await readFile(path.join(dir, photo.file))
        form.append("files", new Blob([bytes], { type: "image/jpeg" }), photo.file)
    }
    // The route rejects a mutation without this header; the same guard the browser sets.
    const response = await fetch(`${baseUrl}/api/upload`, {
        method: "POST",
        headers: { "x-crowd-action": "1" },
        body: form,
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
    return body
}

const uploaded = []
for (let at = 0; at < photos.length; at += appUploadLimit) {
    const batch = photos.slice(at, at + appUploadLimit)
    const result = await upload(batch)
    uploaded.push(...result.uploaded)
    if (result.locationWarning) console.warn(`  warning: ${result.locationWarning}`)
    console.log(`${uploaded.length}/${photos.length} uploaded`)
}

const days = new Set(photos.map(photo => (photo.captured_at ?? "").slice(0, 10)).filter(Boolean))
const cities = new Set(photos.map(photo => photo.city).filter(Boolean))
console.log(JSON.stringify({
    uploaded: uploaded.length,
    skipped_edge_cases: includeEdgeCases ? 0 : manifest.photos.length - photos.length,
    distinct_days: days.size,
    distinct_cities: cities.size,
    // Said out loud because the value of the table is decided by this spread: one day
    // in one city gives the report nothing to prune on.
    hint: days.size < 2 || cities.size < 2
        ? "increase --count for a spread across days and cities"
        : "analyse a page in the dashboard, then `mise run iceberg-report`",
}, null, 2))
