// Unit tests for the pure conversion layer — no network, no DuckDB.
//
// These cover the pieces where a mistake is silent rather than loud: WKB
// ordinate order, timestamp units, USGS's comma-delimited list encoding, and
// the widening rules for filter translation. The sqllogictest suite exercises
// the same code end to end, but needs the live API and a DuckDB build with the
// vgi extension, so it is a poor place to iterate on any of this.

import { describe, expect, test } from "bun:test";

import { featuresToColumns, wkbPoint } from "../../src/parse.js";
import { fdsnTime, secondCeil, secondFloor } from "../../src/filters.js";
import type { UsgsFeature } from "../../src/usgs.js";

function feature(overrides: Partial<UsgsFeature> = {}, props: Record<string, any> = {}): UsgsFeature {
  return {
    type: "Feature",
    id: "us1234",
    geometry: { type: "Point", coordinates: [-153.201, 59.883, 150.3] },
    properties: {
      mag: 1.8,
      place: "51 km ENE of Pedro Bay, Alaska",
      time: 1786503435615,
      updated: 1786503671824,
      tsunami: 0,
      sig: 50,
      net: "ak",
      ids: ",aka2026pwculq,us1234,",
      sources: ",ak,",
      types: ",origin,phase-data,",
      magType: "ml",
      type: "earthquake",
      ...props,
    },
    ...overrides,
  };
}

describe("wkbPoint", () => {
  test("encodes a little-endian 2D point in lon/lat order", () => {
    const bytes = wkbPoint(-153.201, 59.883);
    expect(bytes.byteLength).toBe(21);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint8(0)).toBe(1); // little-endian flag
    expect(view.getUint32(1, true)).toBe(1); // geometry type: Point
    // X is longitude and Y is latitude — swapping these is the classic bug and
    // produces plausible-looking output, so it is pinned explicitly.
    expect(view.getFloat64(5, true)).toBe(-153.201);
    expect(view.getFloat64(13, true)).toBe(59.883);
  });
});

describe("featuresToColumns", () => {
  test("converts a feature to the expected column values", () => {
    const { columns, rowCount } = featuresToColumns([feature()]);
    expect(rowCount).toBe(1);

    expect(columns.event_id[0]).toBe("us1234");
    // Epoch milliseconds become Arrow Timestamp(MICROSECOND) canonical bigints.
    expect(columns.time[0]).toBe(1786503435615000n);
    expect(columns.updated[0]).toBe(1786503671824000n);
    expect(columns.mag[0]).toBe(1.8);
    expect(columns.magtype[0]).toBe("ml");
    // Depth rides in the geometry's third ordinate, not in `properties`.
    expect(columns.depth[0]).toBe(150.3);
    expect(columns.longitude[0]).toBe(-153.201);
    expect(columns.latitude[0]).toBe(59.883);
    // tsunami arrives as 0/1, not a JSON boolean.
    expect(columns.tsunami[0]).toBe(false);
  });

  test("splits USGS's comma-delimited lists without empty edge members", () => {
    const { columns } = featuresToColumns([feature()]);
    expect(columns.ids[0]).toEqual(["aka2026pwculq", "us1234"]);
    expect(columns.sources[0]).toEqual(["ak"]);
    expect(columns.types[0]).toEqual(["origin", "phase-data"]);
  });

  test("maps absent optional values to null rather than 0 or empty string", () => {
    const { columns } = featuresToColumns([
      feature({}, { mag: null, felt: null, alert: null, ids: "", tsunami: null }),
    ]);
    expect(columns.mag[0]).toBeNull();
    expect(columns.felt[0]).toBeNull();
    expect(columns.alert[0]).toBeNull();
    expect(columns.ids[0]).toBeNull();
    expect(columns.tsunami[0]).toBeNull();
  });

  test("emits a null geom when the feature has no geometry", () => {
    const { columns, rowCount } = featuresToColumns([feature({ geometry: null })]);
    expect(rowCount).toBe(1);
    expect(columns.geom[0]).toBeNull();
    expect(columns.latitude[0]).toBeNull();
  });

  test("skips features with no usable origin time", () => {
    // `time` is non-nullable and is the cursor key for `historical`, so a
    // feature without one is dropped rather than emitted with a null.
    const { rowCount } = featuresToColumns([feature({}, { time: null })]);
    expect(rowCount).toBe(0);
  });

  test("honors the offset/limit slice used for chunked emission", () => {
    const feats = [
      feature({ id: "a" }),
      feature({ id: "b" }),
      feature({ id: "c" }),
      feature({ id: "d" }),
    ];
    const { columns, rowCount } = featuresToColumns(feats, 1, 2);
    expect(rowCount).toBe(2);
    expect(columns.event_id).toEqual(["b", "c"]);
  });
});

describe("time bounds", () => {
  test("rounds outward, because fdsnws-event truncates bounds to whole seconds", () => {
    // An event at …:21.024 must stay inside a window derived from its own
    // timestamp, in both directions. Rounding the lower bound down and the
    // upper bound up is what guarantees that.
    const ms = Date.UTC(2024, 2, 1, 0, 25, 21, 24);
    expect(secondFloor(ms)).toBe(Math.floor(ms / 1000));
    expect(secondCeil(ms)).toBe(Math.floor(ms / 1000) + 1);
    // The window is half-open: starttime <= t < endtime.
    expect(secondFloor(ms) * 1000).toBeLessThanOrEqual(ms);
    expect(secondCeil(ms) * 1000).toBeGreaterThan(ms);
  });

  test("formats bounds in the form fdsnws-event parses", () => {
    expect(fdsnTime(Math.floor(Date.UTC(2024, 2, 1, 0, 25, 21) / 1000)))
      .toBe("2024-03-01T00:25:21");
  });
});
