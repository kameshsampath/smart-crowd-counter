"use client"
import { useMemo, useState } from "react"
import { MapContainer, TileLayer, Marker, Popup } from "react-leaflet"
import { divIcon, LatLngBoundsExpression } from "leaflet"
import { mapPins, Photo } from "@/lib/crowd"
import "leaflet/dist/leaflet.css"

/**
 * The session map: one pin per distinct coordinate, labelled with how many photos were
 * taken there.
 *
 * The number is a count, not an index. An earlier version drew one pin per photo and
 * labelled it with the photo's position in the list, which read as "three photos here"
 * when it meant "third photo" — and near-identical coordinates, which same-city photos
 * produce, stacked those mislabelled pins on top of each other.
 *
 * Selecting happens in the photo table, which is the keyboard route: Leaflet markers are
 * divs and cannot be focused. The popup repeats that choice for the mouse, listing every
 * photo at the clicked place.
 */
export default function SessionMap({ photos, selectedPath, onSelect }: { photos: Photo[]; selectedPath?: string; onSelect: (path: string) => void }) {
    const [tileError, setTileError] = useState(false)
    const pins = useMemo(() => mapPins(photos), [photos])
    const bounds = useMemo(() => pins.map(pin => [pin.latitude, pin.longitude]) as LatLngBoundsExpression, [pins])
    if (!pins.length) return <div className="map-empty">No GPS locations available for these photos.</div>

    const holdsSelected = (photosAtPin: Photo[]) => photosAtPin.some(photo => photo.path === selectedPath)

    return <section aria-label="Session map">
        {tileError && <p role="alert">Map tiles are unavailable. The photo table below still selects every photo.</p>}
        <MapContainer key={pins.map(pin => `${pin.latitude},${pin.longitude}`).join("|")} bounds={bounds} boundsOptions={{ padding: [35, 35], maxZoom: 14 }} scrollWheelZoom={false} className="session-map">
            <TileLayer url="/api/tiles?z={z}&x={x}&y={y}" maxZoom={19} attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' eventHandlers={{ tileerror: () => setTileError(true) }} />
            {pins.map(pin => <Marker key={`${pin.latitude},${pin.longitude}`} position={[pin.latitude, pin.longitude]}
                title={`${pin.photos.length} photo${pin.photos.length === 1 ? "" : "s"} here`}
                icon={divIcon({ className: `session-pin ${holdsSelected(pin.photos) ? "active" : ""}`, html: "", iconSize: [22, 22] })}
                eventHandlers={{ click: () => onSelect(pin.photos[0].path) }}>
                {/* The count lives here and in the tooltip rather than on the dot: with one
                    photo per place it was always "1", which reads as a code to decode. */}
                <Popup>
                    <strong>{pin.photos.length} photo{pin.photos.length === 1 ? "" : "s"} at this location</strong>
                    {pin.photos.length > 1 && <ol className="pin-photos">{pin.photos.map(photo => <li key={photo.path}><button className="location-option" onClick={() => onSelect(photo.path)} aria-pressed={selectedPath === photo.path}>{photo.path}</button></li>)}</ol>}
                    {pin.photos.length === 1 && <button className="location-option" onClick={() => onSelect(pin.photos[0].path)} aria-pressed={selectedPath === pin.photos[0].path}>{pin.photos[0].path}</button>}
                </Popup>
            </Marker>)}
        </MapContainer>
    </section>
}
