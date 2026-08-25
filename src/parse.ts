// USGS GeoJSON → Arrow column arrays.
//
// Both upstreams emit the same feature shape, so this is the single conversion
// point for the whole worker. It converts a *slice* of features rather than the
// whole collection, because both tables emit their results in chunks across
// producer turns and only ever materialize one chunk's columns at a time.

import type { UsgsFeature } from "./usgs.js";

/**
 * USGS packs its identifier lists as comma-delimited strings with leading and
 * trailing separators — `",aka2026pwculq,"` or `",origin,phase-data,"`. Split
 * on the comma and drop the empty edges.
 */
function splitList(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parts = value.split(",").filter((s) => s.length > 0);
  return parts.length > 0 ? parts : null;
}

/** Epoch milliseconds → Arrow Timestamp(MICROSECOND) canonical value. */
function msToMicros(value: unknown): bigint | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return BigInt(Math.trunc(value)) * 1000n;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function int(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Encode a longitude/latitude pair as little-endian WKB Point (21 bytes:
 * byte-order flag, uint32 geometry type, then two float64 ordinates). This is
 * what the `geoarrow.wkb` extension type on the `geom` field expects.
 *
 * Depth is deliberately *not* encoded as a Z ordinate. A 2D point keeps `geom`
 * compatible with every spatial predicate without callers having to think about
 * dimensionality, and depth is already a first-class column in its own units.
 */
export function wkbPoint(lon: number, lat: number): Uint8Array {
  const buf = new ArrayBuffer(21);
  const view = new DataView(buf);
  view.setUint8(0, 1); // little-endian
  view.setUint32(1, 1, true); // geometry type: Point
  view.setFloat64(5, lon, true);
  view.setFloat64(13, lat, true);
  return new Uint8Array(buf);
}

/** Column arrays keyed by the field names of `EVENT_SCHEMA`. */
export type EventColumns = Record<string, any[]>;

function emptyColumns(): EventColumns {
  return {
    event_id: [], time: [], mag: [], magtype: [], place: [],
    depth: [], latitude: [], longitude: [], geom: [], updated: [],
    tsunami: [], alert: [], cdi: [], mmi: [], felt: [], sig: [],
    status: [], type: [], title: [], url: [], detail: [],
    net: [], code: [], ids: [], sources: [], types: [],
    nst: [], gap: [], dmin: [], rms: [],
  };
}

/**
 * Convert `features[offset .. offset+limit)` into column arrays.
 *
 * Features whose origin time is unusable are skipped rather than emitted with a
 * null `time`: the column is non-nullable (it is the cursor key for
 * `historical`, so a null would break paging), and an event with no origin time
 * is malformed upstream rather than meaningfully time-less.
 */
export function featuresToColumns(
  features: UsgsFeature[],
  offset = 0,
  limit = features.length,
): { columns: EventColumns; rowCount: number } {
  const cols = emptyColumns();
  const end = Math.min(offset + limit, features.length);
  let rowCount = 0;

  for (let i = offset; i < end; i++) {
    const f = features[i];
    const p = f?.properties;
    if (!p) continue;

    const time = msToMicros(p.time);
    if (time === null) continue;

    const coords = f.geometry?.coordinates;
    const lon = Array.isArray(coords) ? num(coords[0]) : null;
    const lat = Array.isArray(coords) ? num(coords[1]) : null;
    // Depth rides in the geometry's third ordinate, not in `properties`.
    const depth = Array.isArray(coords) ? num(coords[2]) : null;

    cols.event_id.push(f.id ?? "");
    cols.time.push(time);
    cols.mag.push(num(p.mag));
    cols.magtype.push(str(p.magType));
    cols.place.push(str(p.place));
    cols.depth.push(depth);
    cols.latitude.push(lat);
    cols.longitude.push(lon);
    cols.geom.push(lon !== null && lat !== null ? wkbPoint(lon, lat) : null);
    cols.updated.push(msToMicros(p.updated));
    // `tsunami` arrives as 0/1, not a JSON boolean.
    cols.tsunami.push(p.tsunami === null || p.tsunami === undefined ? null : Boolean(p.tsunami));
    cols.alert.push(str(p.alert));
    cols.cdi.push(num(p.cdi));
    cols.mmi.push(num(p.mmi));
    cols.felt.push(int(p.felt));
    cols.sig.push(int(p.sig));
    cols.status.push(str(p.status));
    cols.type.push(str(p.type));
    cols.title.push(str(p.title));
    cols.url.push(str(p.url));
    cols.detail.push(str(p.detail));
    cols.net.push(str(p.net));
    cols.code.push(str(p.code));
    cols.ids.push(splitList(p.ids));
    cols.sources.push(splitList(p.sources));
    cols.types.push(splitList(p.types));
    cols.nst.push(int(p.nst));
    cols.gap.push(num(p.gap));
    cols.dmin.push(num(p.dmin));
    cols.rms.push(num(p.rms));
    rowCount++;
  }

  return { columns: cols, rowCount };
}
