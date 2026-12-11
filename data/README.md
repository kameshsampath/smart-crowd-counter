# Sample photos

Eight synthetic conference photos to play with the app before you upload your own.
They are drawn by `scripts/generate-sample-photos.mjs` as SVG scenes and rendered to
JPEG, so nothing is downloaded from a photo site, no camera took them, and no real
person appears in them. Every figure is a flat illustration.

## Licence

> [!NOTE]
> The files in this folder are dedicated to the public domain under
> [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). They carry no
> third-party imagery, no stock-photo terms and no model or property releases to clear,
> because there is no photographer, subject or location depicted. Use them for anything;
> the EXIF block also records `Copyright = CC0-1.0 synthetic sample` inside each file.
> The generator script itself is Apache-2.0 like the rest of the repository.

## What varies

The point of these files is a spread rather than a look: every photo mixes skin tones,
hair, head coverings, glasses and clothing, drawn from pools dealt evenly so that no
single appearance dominates a frame. Nothing in the generator encodes a category of
person; the values are independent, and the figures stay abstract.

Crowd size and raised hands grow across the set, so the dashboard has something to
chart:

| File | Figures | Hands raised | GPS pin |
|---|---|---|---|
| `session-01.jpg` | 7 | ~1 | 12.9748, 77.5905 (Bengaluru) |
| `session-02.jpg` | 12 | ~2 | -1.2831, 36.8212 (Nairobi) |
| `session-03.jpg` | 17 | ~5 | 52.5284, 13.4125 (Berlin) |
| `session-04.jpg` | 23 | ~4 | -23.5421, -46.6368 (São Paulo) |
| `session-05.jpg` | 28 | ~7 | -33.8672, 151.2120 (Sydney) |
| `session-06.jpg` | 34 | ~7 | 43.6506, -79.3873 (Toronto) |
| `session-07.jpg` | 41 | ~13 | 37.7827, -122.4211 (San Francisco) |
| `session-08.jpg` | 48 | ~8 | 35.6820, 139.6485 (Tokyo) |

GPS is written as real EXIF (degrees, minutes and seconds as rationals in a GPS IFD),
so `/api/upload` picks it up and the session map draws a pin. Each coordinate is a
random point within about 1.3 km of the city centre.

## Using them

Open http://localhost:3000 and upload up to four at a time; the app analyses each
photo through your local vision model.

> [!TIP]
> Upload `session-01.jpg` to `session-04.jpg` first: four photos, four map pins, and
> four dashboard rows without waiting on the whole set. Re-uploading a file under a
> new name is the quickest way to re-run the model with a different prompt.
>
> Local models count illustrated figures roughly, which is exactly what the
> "estimates, not attendance records" framing means. Totals across photos are not
> unique attendees.

## Regenerating

```sh
node scripts/generate-sample-photos.mjs              # new random GPS every run
node scripts/generate-sample-photos.mjs --seed 20260109   # reproducible
node scripts/generate-sample-photos.mjs --out /tmp/samples
```

Rendering is deterministic for a given `--seed`, except that the default seed is
random, so a plain run also re-rolls the coordinates. The files are committed, so a
difference after regenerating is expected rather than a problem.

`__tests__/lib/sample-photos.test.ts` keeps the checked-in files honest: it runs the
upload route's own validator and GPS extraction over every JPEG here.
