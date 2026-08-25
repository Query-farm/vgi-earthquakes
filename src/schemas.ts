// Arrow schema for the earthquake tables.
//
// `recent` and `historical` return the *same* columns: both upstreams are USGS
// GeoJSON with an identical property set, so one schema and one parser serve
// both. That is the main simplification this worker buys over vgi-volcanos,
// where the two lived in different storage tiers (a DuckDB file vs. a live
// fetch) and drifted apart in column types.
//
// Every Arrow type comes from vgi's backend-agnostic factories via the
// `vgi/worker-cf` facade — never `@query-farm/apache-arrow` directly. Two
// reasons: on workerd vgi swaps in the flechette backend, so arrow-js objects
// wouldn't match; and the package root re-exports the Node-only stdio `Worker`,
// which drags in `serveUnix`/`serveTcp` and breaks the Cloudflare bundle.
// worker-cf is the workerd-safe surface and behaves identically on Bun.

import {
  binary,
  bool,
  field as makeField,
  float64,
  int32,
  isBinary,
  isBool,
  isFloat,
  isInt,
  isList,
  isTimestamp,
  isUtf8,
  list,
  schema,
  TimeUnit,
  timestamp,
  utf8,
  type VgiDataType,
  type VgiField,
  type VgiSchema,
} from "vgi/worker-cf";

/** Bump when the emitted column set or types change — folded into every cache
 *  validator so a client can never have pre-change rows confirmed as fresh. */
export const SCHEMA_VERSION = "1";

const tsUtc = (): VgiDataType => timestamp(TimeUnit.MICROSECOND, "UTC");
const strList = (): VgiDataType => list(makeField("item", utf8(), true));

/** GeoArrow extension metadata, so DuckDB's spatial extension reads `geom` as a
 *  GEOMETRY rather than an opaque BLOB. Mirrors vgi-volcanos. */
const GEOARROW_WKB = new Map<string, string>([["ARROW:extension:name", "geoarrow.wkb"]]);

/** Build a Field carrying a column comment (surfaced by `DESCRIBE` /
 *  `duckdb_columns()`), plus any extra field metadata. */
export function field(
  name: string,
  type: VgiDataType,
  comment: string,
  nullable = true,
  extra?: Map<string, string>,
): VgiField {
  const md = new Map<string, string>(extra ?? []);
  md.set("comment", comment);
  return makeField(name, type, nullable, md);
}

/**
 * The shared event schema.
 *
 * Column order is analyst-facing rather than upstream order: identity and the
 * three things every seismic query filters on (`time`, `mag`, location) come
 * first, provenance and quality metrics last.
 *
 * `latitude`/`longitude` are emitted as plain columns *in addition to* the
 * GeoArrow `geom`, which vgi-volcanos didn't do — it derived `geom` and dropped
 * the coordinates. Keeping both means ordinary numeric filtering and bbox
 * queries work with no spatial extension loaded, and `geom` is there when you
 * do want `ST_` functions.
 */
export const EVENT_SCHEMA: VgiSchema = schema([
  field("event_id", utf8(), "USGS event identifier, unique within ComCat (e.g. 'us7000m3q7'). Join key to other USGS products.", false),
  field("time", tsUtc(), "Event origin time (UTC).", false),
  field("mag", float64(), "Magnitude. Scale varies — read `magtype` alongside it."),
  field("magtype", utf8(), "Magnitude scale used (e.g. 'mww', 'mb', 'ml', 'md')."),
  field("place", utf8(), "Human-readable location, relative to the nearest named feature (e.g. '51 km ENE of Pedro Bay, Alaska')."),
  field("depth", float64(), "Hypocenter depth below sea level, in km. Negative values are above sea level."),
  field("latitude", float64(), "Epicenter latitude in degrees north (WGS84)."),
  field("longitude", float64(), "Epicenter longitude in degrees east (WGS84)."),
  field("geom", binary(), "Epicenter as a GeoArrow WKB point (WGS84), for use with the spatial extension.", true, GEOARROW_WKB),
  field("updated", tsUtc(), "When this event record was last revised (UTC). Recent events are revised as more data arrives."),
  field("tsunami", bool(), "Set when the event occurred in a region with an active tsunami notification. Not itself a tsunami warning."),
  field("alert", utf8(), "PAGER impact alert level: 'green', 'yellow', 'orange' or 'red'. Null for most events."),
  field("cdi", float64(), "Peak 'Did You Feel It?' community-reported intensity (1-12)."),
  field("mmi", float64(), "Peak instrumentally-estimated Modified Mercalli Intensity (1-12)."),
  field("felt", int32(), "Number of 'Did You Feel It?' reports submitted."),
  field("sig", int32(), "Significance score (0-1000), combining magnitude, felt reports and estimated impact."),
  field("status", utf8(), "Review status: 'automatic' (unreviewed) or 'reviewed' (checked by an analyst)."),
  field("type", utf8(), "Event type — 'earthquake', or an anthropogenic source such as 'quarry blast' or 'explosion'."),
  field("title", utf8(), "Pre-formatted event title (e.g. 'M 1.8 - 51 km ENE of Pedro Bay, Alaska')."),
  field("url", utf8(), "USGS event page for this earthquake."),
  field("detail", utf8(), "GeoJSON detail feed for this event, including its product list."),
  field("net", utf8(), "Network that produced the preferred origin (e.g. 'us', 'ak', 'ci')."),
  field("code", utf8(), "Event code within the contributing network; `net` + `code` reproduces `event_id`."),
  field("ids", strList(), "All identifiers this event is known by. Filter with list_contains(ids, 'nc12345')."),
  field("sources", strList(), "Networks that contributed data. Filter with list_contains(sources, 'us')."),
  field("types", strList(), "Product types available for this event (e.g. 'origin', 'shakemap', 'dyfi')."),
  field("nst", int32(), "Number of seismic stations used to locate the event."),
  field("gap", float64(), "Largest azimuthal gap between stations, in degrees. Below 180 indicates a well-constrained epicenter."),
  field("dmin", float64(), "Horizontal distance from the epicenter to the nearest station, in degrees."),
  field("rms", float64(), "Root-mean-square residual of the travel-time fit, in seconds. Lower is a better fit."),
]);

/**
 * A DuckDB-facing SQL type label for a field (for `vgi.result_columns_schema`).
 *
 * Takes the whole field, not just the type, because the GeoArrow extension
 * metadata changes the answer: DuckDB surfaces a `geoarrow.wkb`-tagged binary
 * column as `GEOMETRY`, not `BLOB`. The advertised schema has to match what
 * `duckdb_columns()` actually reports, so agents reading the tag aren't misled.
 */
function sqlTypeName(f: VgiField): string {
  if (f.metadata.get("ARROW:extension:name") === "geoarrow.wkb") return "GEOMETRY";
  const type = f.type;
  if (isFloat(type)) return "DOUBLE";
  if (isInt(type)) return (type as { bitWidth?: number }).bitWidth === 64 ? "BIGINT" : "INTEGER";
  if (isBool(type)) return "BOOLEAN";
  if (isUtf8(type)) return "VARCHAR";
  if (isTimestamp(type)) return "TIMESTAMP WITH TIME ZONE";
  if (isList(type)) return "VARCHAR[]";
  if (isBinary(type)) return "BLOB";
  return "VARCHAR";
}

/**
 * Serialize a result schema for the `vgi.result_columns_schema` tag: a JSON
 * array of {name, type, description}. A table function has no backing relation
 * for DuckDB to introspect, so this is how the exact column set and types get
 * advertised to agents.
 */
export function resultColumnsSchema(sch: VgiSchema): string {
  return JSON.stringify(
    sch.fields.map((f) => ({
      name: f.name,
      type: sqlTypeName(f),
      description: f.metadata.get("comment") ?? "",
    })),
  );
}

/** Column comments keyed by name, for `TableDescriptor.columnComments`. */
export function columnComments(sch: VgiSchema): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of sch.fields) {
    const c = f.metadata.get("comment");
    if (c) out[f.name] = c;
  }
  return out;
}
