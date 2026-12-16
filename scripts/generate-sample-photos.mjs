// Generates the sample photos in data/: original illustrated crowd scenes, drawn from
// code here and rendered to JPEG with an EXIF GPS block so the session map has pins.
// Nothing is downloaded, no camera produced these files and no real person appears in
// them, so there is no third-party image licence and no likeness to clear. See
// data/README.md for the licence of the generated files.
//
// Every run writes manifest.json beside the photos: the ground truth the generator
// drew, in a form a script can read. The eight files in data/ were drawn before the
// manifest existed, so their exact hand count is not recorded there. `captured_at`
// is a wall clock without a zone, because that is all EXIF holds.
//
// Usage:
//   node scripts/generate-sample-photos.mjs                 # the eight demo photos, into data/
//   node scripts/generate-sample-photos.mjs --seed 42       # reproducible
//   node scripts/generate-sample-photos.mjs --out /tmp/x    # write elsewhere
//   node scripts/generate-sample-photos.mjs --count 300     # a corpus, into .corpus/
//
// With --count the run is a corpus: the five edge cases come first (empty room,
// occlusion, low light, no GPS, no datetime), the rest are ordinary crowds, and the
// photos are grouped into sessions so a query can average over a session.

import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import sharp from "sharp"

const WIDTH = 1600
const HEIGHT = 1067

/** Venue coordinates; each photo is placed near one of them. */
const VENUES = [
    { city: "Bengaluru", latitude: 12.9716, longitude: 77.5946 },
    { city: "Berlin", latitude: 52.52, longitude: 13.405 },
    { city: "San Francisco", latitude: 37.7749, longitude: -122.4194 },
    { city: "São Paulo", latitude: -23.5505, longitude: -46.6333 },
    { city: "Nairobi", latitude: -1.2921, longitude: 36.8219 },
    { city: "Tokyo", latitude: 35.6762, longitude: 139.6503 },
    { city: "Sydney", latitude: -33.8688, longitude: 151.2093 },
    { city: "Toronto", latitude: 43.6532, longitude: -79.3832 },
]

/** Crowd size and share of raised hands per sample photo, like a day of sessions. */
const SCENES = [
    { audience: 7, hands: 0.14 },
    { audience: 12, hands: 0.2 },
    { audience: 17, hands: 0.3 },
    { audience: 23, hands: 0.18 },
    { audience: 28, hands: 0.26 },
    { audience: 34, hands: 0.22 },
    { audience: 41, hands: 0.31 },
    { audience: 48, hands: 0.16 },
]

/**
 * The cases a model gets wrong, which the happy path never exercises. A corpus opens
 * with one photo of each, so a mis-read has a name to hang on.
 */
const EDGE_CASES = ["empty-room", "occluded", "low-light", "no-gps", "no-datetime"]

/** Generated corpora are large, so they land outside git. */
const CORPUS_DIR = ".corpus"

/** Photos per session in a corpus. Four fills the upload limit in one go. */
const PHOTOS_PER_SESSION = 4

// Appearance is drawn from wide pools that are dealt evenly, so every photo holds a
// spread of skin tones, hair, head coverings, glasses and clothing instead of one
// dominant look. Nothing here models a category of person: the values are independent.
const SKIN_TONES = ["#f6d7c1", "#eec1a2", "#dda783", "#c98f68", "#b17451", "#96583b", "#7a4229", "#5c3020", "#42231a"]
const HAIR_COLORS = ["#141010", "#241a14", "#33231a", "#4a3220", "#6b4526", "#8f5f30", "#b98a52", "#9a9a9a", "#e0e0e0"]
const COVERING_COLORS = ["#b8443c", "#2f6f9f", "#dda63c", "#3f7a58", "#71518c", "#a84860", "#2c3e54", "#c4713a"]
const HAIR_STYLES = ["cropped", "bun", "long", "afro", "braids", "covering", "cap", "shaved", "covering"]

function mulberry32(seed) {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6d2b79f5) >>> 0
        let t = state
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

function makeRandom(seed) {
    const random = mulberry32(seed)
    const between = (min, max) => min + random() * (max - min)
    const chance = probability => random() < probability
    const shuffle = list => {
        const copy = [...list]
        for (let index = copy.length - 1; index > 0; index -= 1) {
            const swap = Math.floor(random() * (index + 1))
            ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
        }
        return copy
    }
    // Deals a shuffled, endlessly refilled pile so every value appears about equally
    // often across a photo instead of clustering by chance.
    const deck = list => {
        let pile = []
        return () => {
            if (!pile.length) pile = shuffle(list)
            return pile.pop()
        }
    }
    return { random, between, chance, shuffle, deck }
}

function hslToHex(hue, saturation, lightness) {
    const s = saturation / 100
    const l = lightness / 100
    const k = value => (value + hue / 30) % 12
    const a = s * Math.min(l, 1 - l)
    const channel = value => l - a * Math.max(-1, Math.min(k(value) - 3, Math.min(9 - k(value), 1)))
    const hex = value => Math.round(channel(value) * 255).toString(16).padStart(2, "0")
    return `#${hex(0)}${hex(8)}${hex(4)}`
}

/** Splits a count across rows, giving the shallower back rows more people. */
function rowCounts(audience, rows) {
    const weights = Array.from({ length: rows }, (_, row) => 1 / (1 + row * 0.3))
    const total = weights.reduce((sum, weight) => sum + weight, 0)
    const exact = weights.map(weight => (audience * weight) / total)
    const counts = exact.map(value => Math.max(1, Math.floor(value)))
    let assigned = counts.reduce((sum, count) => sum + count, 0)
    while (assigned < audience) {
        const gaps = exact.map((value, index) => value - counts[index])
        counts[gaps.indexOf(Math.max(...gaps))] += 1
        assigned += 1
    }
    while (assigned > audience) {
        const gaps = counts.map((count, index) => (count > 1 ? count - exact[index] : -Infinity))
        const next = gaps.indexOf(Math.max(...gaps))
        if (!Number.isFinite(gaps[next])) break
        counts[next] -= 1
        assigned -= 1
    }
    return counts
}

/**
 * One standing figure in a body about 105 units tall: feet at y = 0 and the head
 * around y = -100. Drawn around x = 0 so the caller scales and places it.
 */
function figure({ x, y, scale, build, skin, hairColor, covering, hair, top, sleeve, raised, glasses }) {
    const arm = side => {
        const shoulder = side * (build - 5)
        const up = raised === "both" || raised === (side < 0 ? "left" : "right")
        return up
            ? `<path d="M ${shoulder} -66 L ${side * (build + 1)} -116" stroke="${sleeve}" stroke-width="8.5" stroke-linecap="round" fill="none"/>`
                + `<circle cx="${side * (build + 1)}" cy="-120" r="5.4" fill="${skin}"/>`
            : `<path d="M ${shoulder} -64 L ${side * (build + 1)} -32" stroke="${sleeve}" stroke-width="8.5" stroke-linecap="round" fill="none"/>`
                + `<circle cx="${side * (build + 1)}" cy="-29" r="5" fill="${skin}"/>`
    }
    // Hair is drawn behind the face, so the face ellipse leaves a fringe and a rim.
    const behind = () => {
        switch (hair) {
            case "afro":
                return `<ellipse cx="0" cy="-102" rx="19" ry="19.5" fill="${hairColor}"/>`
            case "long":
                return `<ellipse cx="0" cy="-101" rx="14.5" ry="16" fill="${hairColor}"/>`
                    + `<path d="M -14 -97 L -13 -66 Q -9 -63 -7 -68 L -8 -95 Z" fill="${hairColor}"/>`
                    + `<path d="M 14 -97 L 13 -66 Q 9 -63 7 -68 L 8 -95 Z" fill="${hairColor}"/>`
            case "braids":
                return `<ellipse cx="0" cy="-101" rx="14.5" ry="16" fill="${hairColor}"/>`
                    + `<circle cx="-12.5" cy="-85" r="4" fill="${hairColor}"/><circle cx="-12.5" cy="-76" r="3.4" fill="${hairColor}"/>`
                    + `<circle cx="12.5" cy="-85" r="4" fill="${hairColor}"/><circle cx="12.5" cy="-76" r="3.4" fill="${hairColor}"/>`
            case "bun":
                return `<ellipse cx="0" cy="-101" rx="14.5" ry="16" fill="${hairColor}"/>`
                    + `<circle cx="0" cy="-119" r="7" fill="${hairColor}"/>`
            case "covering":
                return `<path d="M -16 -99 Q 0 -123 16 -99 L 16 -70 Q 12 -62 9 -67 L 8 -95 Q 0 -107 -8 -95 L -9 -67 Q -12 -62 -16 -70 Z" fill="${covering}"/>`
            case "cap":
                return `<ellipse cx="0" cy="-103" rx="14.6" ry="15.5" fill="${hairColor}"/>`
                    + `<rect x="-16" y="-102" width="28" height="4.4" rx="2.2" fill="${hairColor}"/>`
            case "shaved":
                return ""
            default:
                return `<ellipse cx="0" cy="-101" rx="14.5" ry="16" fill="${hairColor}"/>`
        }
    }
    const spectacles = glasses
        ? `<rect x="-9.5" y="-103" width="7" height="4.6" rx="2" fill="none" stroke="#1b2229" stroke-width="1.3"/>`
            + `<rect x="2.5" y="-103" width="7" height="4.6" rx="2" fill="none" stroke="#1b2229" stroke-width="1.3"/>`
            + `<path d="M -2.5 -100.7 L 2.5 -100.7" stroke="#1b2229" stroke-width="1.1"/>`
        : ""
    return `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${scale.toFixed(3)})">`
        + arm(-1) + arm(1)
        + `<path d="M ${-build} -73 Q 0 -83 ${build} -73 L ${build - 2} -12 Q 0 -4 ${-build + 2} -12 Z" fill="${top}"/>`
        + `<rect x="-5.5" y="-89" width="11" height="18" rx="4" fill="${skin}"/>`
        + behind()
        + `<ellipse cx="0" cy="-99.5" rx="13" ry="14.4" fill="${skin}"/>`
        + `<circle cx="-4.6" cy="-101" r="1.5" fill="#26201b" opacity="0.5"/>`
        + `<circle cx="4.6" cy="-101" r="1.5" fill="#26201b" opacity="0.5"/>`
        + spectacles
        + "</g>"
}

/**
 * Rows of people, shallow row first so nearer rows overlap the ones behind them.
 * Returns each row with its standing line, which the scene uses for depth haze, and
 * the number of arms actually raised: that count is the ground truth a manifest
 * records, so it is counted as the figures are drawn rather than estimated.
 */
function crowd({ audience, handShare, random }) {
    if (audience <= 0) return { rows: [], raised: 0 }
    const skin = random.deck(SKIN_TONES)
    const hairColor = random.deck(HAIR_COLORS)
    const covering = random.deck(COVERING_COLORS)
    const hair = random.deck(HAIR_STYLES)
    const rows = Math.max(2, Math.min(5, Math.round(Math.sqrt(audience / 3))))
    const counts = rowCounts(audience, rows)
    const baseScale = audience <= 12 ? 3.6 : audience <= 24 ? 3.1 : 2.7
    const seated = []
    let raised = 0
    counts.forEach((inRow, row) => {
        const depth = rows === 1 ? 1 : row / (rows - 1)
        const scale = baseScale * (0.42 + depth * 0.58)
        const baseline = HEIGHT * (0.62 + depth * 0.4)
        const span = WIDTH * (0.68 + depth * 0.4)
        const step = span / inRow
        const figures = []
        for (let index = 0; index < inRow; index += 1) {
            const top = hslToHex(random.between(0, 360), random.between(22, 62), random.between(24, 58))
            const arms = random.chance(handShare) ? (random.chance(0.15) ? "both" : random.chance(0.5) ? "left" : "right") : "none"
            if (arms !== "none") raised += 1
            figures.push(figure({
                x: WIDTH / 2 - span / 2 + step * (index + 0.5) + random.between(-6, 6) * scale,
                y: baseline + random.between(-5, 5) * scale,
                scale,
                build: random.between(16, 23),
                skin: skin(),
                hairColor: hairColor(),
                covering: covering(),
                hair: hair(),
                top,
                sleeve: top,
                raised: arms,
                glasses: random.chance(0.16),
            }))
        }
        seated.push({ svg: figures.join(""), baseline })
    })
    return { rows: seated, raised }
}

/** Faint dark band over everything above a row's feet, which gives the crowd depth. */
function haze(baseline) {
    return `<rect x="0" y="0" width="${WIDTH}" height="${Math.min(HEIGHT, baseline).toFixed(0)}" fill="#0b141b" opacity="0.13"/>`
}

function scene({ audience, handShare, random, occluded = false }) {
    const { rows, raised } = crowd({ audience, handShare, random })
    // A pillar and a foreground band hide more than half the frame, so the crowd is
    // drawn and counted but only partly visible. The figures stay in the ground truth,
    // which is the point: a model reading this frame will undercount.
    const foreground = occluded
        ? `<rect x="${WIDTH * 0.52}" y="0" width="${WIDTH * 0.48}" height="${HEIGHT}" fill="#0a1219" opacity="0.97"/>`
            + `<rect x="0" y="${HEIGHT * 0.7}" width="${WIDTH}" height="${HEIGHT * 0.3}" fill="#0b141b" opacity="0.97"/>`
        : ""
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`
        + "<defs>"
        + `<linearGradient id="wall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d1620"/><stop offset="1" stop-color="#223744"/></linearGradient>`
        + `<linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1c2b37"/><stop offset="1" stop-color="#090f15"/></linearGradient>`
        + `<radialGradient id="glow" cx="0.5" cy="0.1" r="0.62"><stop offset="0" stop-color="#ffeecb" stop-opacity="0.42"/><stop offset="1" stop-color="#ffeecb" stop-opacity="0"/></radialGradient>`
        + `<radialGradient id="vignette" cx="0.5" cy="0.5" r="0.8"><stop offset="0.5" stop-color="#000000" stop-opacity="0"/><stop offset="1" stop-color="#000000" stop-opacity="0.5"/></radialGradient>`
        + "</defs>"
        + `<rect width="${WIDTH}" height="${HEIGHT}" fill="url(#wall)"/>`
        + `<rect y="${HEIGHT * 0.62}" width="${WIDTH}" height="${HEIGHT * 0.38}" fill="url(#floor)"/>`
        + `<rect x="${WIDTH * 0.2}" y="${HEIGHT * 0.07}" width="${WIDTH * 0.6}" height="${HEIGHT * 0.26}" rx="10" fill="#cfe0ec" opacity="0.12"/>`
        + `<rect width="${WIDTH}" height="${HEIGHT * 0.66}" fill="url(#glow)"/>`
        + rows.map(row => row.svg + haze(row.baseline)).join("")
        + foreground
        + `<rect width="${WIDTH}" height="${HEIGHT}" fill="url(#vignette)"/>`
        + "</svg>"
    return { svg, figures: audience, hands: raised }
}

// --- EXIF: a hand-built APP1 segment, because sharp's withExif only writes string tags
// --- and GPS needs three unsigned rationals per coordinate.

const TYPE = { BYTE: 1, ASCII: 2, LONG: 4, RATIONAL: 5, UNDEFINED: 7 }
const TYPE_SIZE = { 1: 1, 2: 1, 4: 4, 5: 8, 7: 1 }

function ascii(value) {
    return { type: TYPE.ASCII, count: value.length + 1, payload: Buffer.from(`${value}\0`, "latin1") }
}

/** Degrees, minutes and seconds as the three unsigned rationals the GPS IFD wants. */
function degreesToRationals(value) {
    const total = Math.round(Math.abs(value) * 3600 * 10000)
    const degrees = Math.floor(total / (3600 * 10000))
    const rest = total - degrees * 3600 * 10000
    const minutes = Math.floor(rest / (60 * 10000))
    const seconds = rest - minutes * 60 * 10000
    const pair = (numerator, denominator) => {
        const buffer = Buffer.alloc(8)
        buffer.writeUInt32BE(numerator, 0)
        buffer.writeUInt32BE(denominator, 4)
        return buffer
    }
    return Buffer.concat([pair(degrees, 1), pair(minutes, 1), pair(seconds, 10000)])
}

function ifdSize(entries) {
    return 2 + entries.length * 12 + 4
}

/**
 * Assembles a big-endian TIFF/Exif block: IFD0, then the Exif IFD, then the GPS IFD.
 * Passing no latitude or longitude drops the GPS IFD, and passing no `takenAt` drops
 * the date tags: both are edge cases a real library produces and the app must survive.
 */
function buildExif({ latitude, longitude, takenAt, software, copyright }) {
    const hasGps = typeof latitude === "number" && typeof longitude === "number"
    const hasTime = typeof takenAt === "string" && takenAt.length > 0

    const exifPointer = { tag: 0x8769, type: TYPE.LONG, count: 1, payload: Buffer.alloc(4) }
    const gpsPointer = { tag: 0x8825, type: TYPE.LONG, count: 1, payload: Buffer.alloc(4) }

    const ifd0 = [
        { tag: 0x010f, ...ascii("Smart Crowd Counter sample generator") },
        { tag: 0x0110, ...ascii("synthetic-bench") },
        { tag: 0x0131, ...ascii(software) },
        ...(hasTime ? [{ tag: 0x0132, ...ascii(takenAt) }] : []),
        { tag: 0x013b, ...ascii("Smart Crowd Counter") },
        { tag: 0x8298, ...ascii(copyright) },
        exifPointer,
        ...(hasGps ? [gpsPointer] : []),
    ]
    const exif = [
        { tag: 0x9000, type: TYPE.UNDEFINED, count: 4, payload: Buffer.from("0232", "latin1") },
        ...(hasTime ? [{ tag: 0x9003, ...ascii(takenAt) }, { tag: 0x9004, ...ascii(takenAt) }] : []),
    ]
    const gps = hasGps ? [
        { tag: 0x0000, type: TYPE.BYTE, count: 4, payload: Buffer.from([2, 3, 0, 0]) },
        { tag: 0x0001, ...ascii(latitude >= 0 ? "N" : "S") },
        { tag: 0x0002, type: TYPE.RATIONAL, count: 3, payload: degreesToRationals(latitude) },
        { tag: 0x0003, ...ascii(longitude >= 0 ? "E" : "W") },
        { tag: 0x0004, type: TYPE.RATIONAL, count: 3, payload: degreesToRationals(longitude) },
        { tag: 0x0012, ...ascii("WGS-84") },
        ...(hasTime ? [{ tag: 0x001d, ...ascii(takenAt.slice(0, 10)) }] : []),
    ] : []

    const exifStart = 8 + ifdSize(ifd0)
    const gpsStart = exifStart + ifdSize(exif)
    exifPointer.payload.writeUInt32BE(exifStart, 0)
    if (hasGps) gpsPointer.payload.writeUInt32BE(gpsStart, 0)

    let cursor = gpsStart + (hasGps ? ifdSize(gps) : 0)
    const overflow = []
    const writeIfd = entries => {
        const ordered = [...entries].sort((left, right) => left.tag - right.tag)
        const head = Buffer.alloc(ifdSize(ordered))
        head.writeUInt16BE(ordered.length, 0)
        ordered.forEach((entry, index) => {
            const at = 2 + index * 12
            head.writeUInt16BE(entry.tag, at)
            head.writeUInt16BE(entry.type, at + 2)
            head.writeUInt32BE(entry.count, at + 4)
            if (TYPE_SIZE[entry.type] * entry.count <= 4) {
                entry.payload.copy(head, at + 8)
            } else {
                head.writeUInt32BE(cursor, at + 8)
                // Values live past the IFDs and start on an even offset, so odd-length
                // ones are padded. The padding has to be in the buffer, not only in the
                // pointer arithmetic.
                const padding = entry.payload.length % 2
                overflow.push(padding ? Buffer.concat([entry.payload, Buffer.alloc(padding)]) : entry.payload)
                cursor += entry.payload.length + padding
            }
        })
        return head
    }

    const tiff = Buffer.concat([
        Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]),
        writeIfd(ifd0), writeIfd(exif), ...(hasGps ? [writeIfd(gps)] : []), ...overflow,
    ])
    const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff])
    const segment = Buffer.alloc(4)
    segment.writeUInt16BE(0xffe1, 0)
    segment.writeUInt16BE(body.length + 2, 2)
    return Buffer.concat([segment, body])
}

/** Inserts an APP1 segment after SOI, and after a leading JFIF APP0 when there is one. */
function withExifSegment(jpeg, segment) {
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("Not a JPEG")
    let at = 2
    if (jpeg[2] === 0xff && (jpeg[3] === 0xe0 || jpeg[3] === 0xe1)) {
        at = 2 + 2 + jpeg.readUInt16BE(4)
    }
    return Buffer.concat([jpeg.subarray(0, at), segment, jpeg.subarray(at)])
}

function parseArgs(argv) {
    const options = { seed: undefined, out: undefined, count: undefined }
    for (let index = 2; index < argv.length; index += 1) {
        if (argv[index] === "--seed") options.seed = Number(argv[index + 1])
        if (argv[index] === "--out") options.out = argv[index + 1]
        if (argv[index] === "--count") options.count = Number(argv[index + 1])
    }
    return options
}

/** EXIF writes a local wall clock with no zone; the manifest repeats it verbatim. */
function exifTimestamp(date) {
    const pad = value => String(value).padStart(2, "0")
    return `${date.getUTCFullYear()}:${pad(date.getUTCMonth() + 1)}:${pad(date.getUTCDate())} `
        + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
}

/**
 * The same wall clock as an ISO 8601 string with no offset: "2026-01-09T09:00:00".
 *
 * EXIF has no time zone field, so the file records a wall clock and nothing else. A
 * parser reads that clock as the reader's own local time, which turns one file into
 * different instants on different machines: 09:00 is 03:30Z on an IST laptop and 06:00Z
 * on a Nairobi one. Writing `Z` here claimed a zone the file cannot support, and a
 * table built from it would partition the same photo into different days.
 */
function wallClock(date) {
    return exifTimestamp(date).replace(/^(\d{4}):(\d{2}):(\d{2}) /, "$1-$2-$3T")
}

/**
 * The eight demo photos: one scene each from the table above, one city each, so the
 * session map shows a spread of pins. Each file is its own session.
 */
function demoPlan(seed) {
    const venues = makeRandom(seed).shuffle(VENUES)
    return SCENES.map((source, index) => {
        const random = makeRandom(seed + index * 7919)
        const venue = venues[index % venues.length]
        const name = `session-${String(index + 1).padStart(2, "0")}`
        return {
            file: `${name}.jpg`,
            session: name,
            audience: source.audience,
            handShare: source.hands,
            city: venue.city,
            latitude: Number((venue.latitude + random.between(-0.012, 0.012)).toFixed(6)),
            longitude: Number((venue.longitude + random.between(-0.012, 0.012)).toFixed(6)),
            capturedAt: new Date(Date.UTC(2026, 0, 9 + index, 10, index * 6)),
            edgeCase: null,
            random,
        }
    })
}

/**
 * A corpus: the edge cases first, then ordinary crowds. Photos are grouped into
 * sessions of four, and a session keeps one city, one day and two-hourly slots, so
 * the rows have something to group by. The date spans four days because the day of
 * capture is the partition this app will use.
 */
function corpusPlan(seed, count) {
    const venues = makeRandom(seed).shuffle(VENUES)
    const width = String(count).length
    return Array.from({ length: count }, (_, index) => {
        const random = makeRandom(seed + index * 7919)
        const sessionIndex = Math.floor(index / PHOTOS_PER_SESSION)
        const venue = venues[sessionIndex % venues.length]
        const edgeCase = index < EDGE_CASES.length ? EDGE_CASES[index] : null
        return {
            file: `photo-${String(index + 1).padStart(width, "0")}.jpg`,
            session: `sess-${String(sessionIndex + 1).padStart(2, "0")}`,
            audience: edgeCase === "empty-room" ? 0 : 4 + Math.floor(random.random() * 56),
            handShare: edgeCase === "empty-room" ? 0 : 0.08 + random.random() * 0.3,
            city: venue.city,
            latitude: Number((venue.latitude + random.between(-0.012, 0.012)).toFixed(6)),
            longitude: Number((venue.longitude + random.between(-0.012, 0.012)).toFixed(6)),
            capturedAt: new Date(Date.UTC(2026, 0, 9 + (sessionIndex % 4), 9 + (sessionIndex % 3), (index % PHOTOS_PER_SESSION) * 11)),
            edgeCase,
            random,
        }
    })
}

/** Draws one photo and returns its bytes and the ground truth it carries. */
async function render(spec) {
    const drawn = scene({
        audience: spec.audience,
        handShare: spec.handShare,
        random: spec.random,
        occluded: spec.edgeCase === "occluded",
    })
    let pipeline = sharp(Buffer.from(drawn.svg))
    if (spec.edgeCase === "low-light") pipeline = pipeline.blur(2.5).modulate({ brightness: 0.3 })
    const jpeg = await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer()
    const hasGps = spec.edgeCase !== "no-gps"
    const hasDatetime = spec.edgeCase !== "no-datetime"
    const segment = buildExif({
        latitude: hasGps ? spec.latitude : null,
        longitude: hasGps ? spec.longitude : null,
        takenAt: hasDatetime ? exifTimestamp(spec.capturedAt) : null,
        software: "smart-crowd-counter sample generator",
        copyright: "CC0-1.0 synthetic sample",
    })
    return {
        bytes: withExifSegment(jpeg, segment),
        entry: {
            file: spec.file,
            session: spec.session,
            edge_case: spec.edgeCase,
            figures: drawn.figures,
            hands: drawn.hands,
            city: spec.city,
            latitude: spec.latitude,
            longitude: spec.longitude,
            captured_at: wallClock(spec.capturedAt),
            has_gps: hasGps,
            has_exif_datetime: hasDatetime,
        },
    }
}

async function main() {
    const options = parseArgs(process.argv)
    const seed = Number.isFinite(options.seed) ? options.seed : Math.floor(Math.random() * 2 ** 31)
    const mode = options.count === undefined ? "demo" : "corpus"
    if (mode === "corpus" && (!Number.isInteger(options.count) || options.count < 1)) {
        console.error("--count takes a whole number of photos, 1 or more.")
        process.exit(1)
    }
    const out = options.out ?? (mode === "corpus" ? CORPUS_DIR : "data")
    const specs = mode === "corpus" ? corpusPlan(seed, options.count) : demoPlan(seed)
    await mkdir(out, { recursive: true })

    const photos = []
    for (const spec of specs) {
        const { bytes, entry } = await render(spec)
        await writeFile(path.join(out, spec.file), bytes)
        photos.push({ ...entry, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") })
    }

    // No timestamp: the manifest is a function of the seed, so two runs can be diffed.
    const manifest = {
        generator: "scripts/generate-sample-photos.mjs",
        mode,
        seed,
        count: photos.length,
        edge_cases: [...new Set(photos.map(photo => photo.edge_case).filter(Boolean))],
        // Said out loud because EXIF cannot: captured_at is a camera wall clock with no
        // zone, so it is comparable across machines and safe to partition a day on.
        captured_at_semantics: "camera local wall clock, no zone (EXIF has no offset field)",
        photos,
    }
    const manifestFile = path.join(out, "manifest.json")
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)

    console.log(JSON.stringify({
        mode,
        seed,
        out,
        manifest: manifestFile,
        photos: photos.length,
        figures: photos.reduce((total, photo) => total + photo.figures, 0),
        hands: photos.reduce((total, photo) => total + photo.hands, 0),
        edge_cases: manifest.edge_cases,
    }, null, 2))
}

await main()
