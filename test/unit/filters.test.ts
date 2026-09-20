// Unit tests for pushdown-filter → fdsnws-event translation.
//
// The invariant under test throughout: **translation must widen, never narrow.**
// A pushed parameter that excluded a wanted row is a silent wrong answer; one
// that admits extra rows is merely less efficient, because the residual
// in-worker pass drops them. Every assertion here is really checking that
// direction.

import { describe, expect, test } from "bun:test";

import { translateFilters } from "../../src/filters.js";
import type { PushdownFilters } from "vgi";

/** Build the minimal shape `translateFilters` reads off PushdownFilters. */
function pf(...filters: any[]): PushdownFilters {
  return { filters, version: "2" } as unknown as PushdownFilters;
}

const constant = (columnName: string, op: string, value: any) => ({
  node: "comparison",
  op,
  left: { node: "column_ref", columnName, columnIndex: 0 },
  right: { node: "literal", value, valueRef: 0, field: {} },
});

/** A timestamp filter value, in the Arrow canonical unit (microseconds). */
const micros = (...args: [number, number, number, number?, number?, number?, number?]) =>
  BigInt(Date.UTC(...(args as [number, number, number]))) * 1000n;

describe("translateFilters", () => {
  test("returns nothing when there are no filters", () => {
    expect(translateFilters(undefined).params).toEqual({});
    expect(translateFilters(pf()).params).toEqual({});
  });

  test("maps magnitude bounds", () => {
    const t = translateFilters(pf(constant("mag", "ge", 4.5), constant("mag", "le", 7)));
    expect(t.params.minmagnitude).toBe(4.5);
    expect(t.params.maxmagnitude).toBe(7);
    expect(t.pushed).toContain("mag");
  });

  test("widens a strict inequality to an inclusive bound", () => {
    // `mag > 5` becomes minmagnitude=5, which admits exactly 5.0. That row is
    // then dropped by the residual pass — narrowing to 5.0001 instead would
    // silently lose events between the two.
    const t = translateFilters(pf(constant("mag", "gt", 5)));
    expect(t.params.minmagnitude).toBe(5);
  });

  test("keeps the tightest bound when a column is constrained twice", () => {
    const t = translateFilters(pf(constant("mag", "ge", 4), constant("mag", "ge", 6)));
    expect(t.params.minmagnitude).toBe(6);
  });

  test("descends into AND but not into OR", () => {
    const and = {
      node: "and",
      children: [constant("mag", "ge", 5), constant("mag", "le", 6)],
    };
    const t = translateFilters(pf(and));
    expect(t.params.minmagnitude).toBe(5);
    expect(t.params.maxmagnitude).toBe(6);

    // An OR only constrains the column if every branch does. Rather than
    // reason about that, it is left entirely to the residual pass.
    const or = {
      node: "or",
      children: [constant("mag", "ge", 5), constant("place", "eq", "Alaska")],
    };
    expect(translateFilters(pf(or)).params).toEqual({});
  });

  test("converts time bounds to whole seconds, rounded outward", () => {
    const t = translateFilters(pf(
      constant("time", "ge", micros(2024, 0, 1)),
      constant("time", "lt", micros(2024, 1, 1)),
    ));
    expect(t.startSec).toBe(Math.floor(Date.UTC(2024, 0, 1) / 1000));
    // Upper bound rounds *up*: fdsnws-event's window is half-open and its
    // bounds are second-truncated, so the exclusive edge must clear the second.
    expect(t.endSec).toBe(Math.floor(Date.UTC(2024, 1, 1) / 1000) + 1);
  });

  test("maps depth, bbox and impact bounds", () => {
    const t = translateFilters(pf(
      constant("depth", "ge", 300),
      constant("latitude", "ge", 35), constant("latitude", "le", 40),
      constant("longitude", "ge", 140), constant("longitude", "le", 145),
      constant("felt", "ge", 100),
    ));
    expect(t.params.mindepth).toBe(300);
    expect(t.params.minlatitude).toBe(35);
    expect(t.params.maxlatitude).toBe(40);
    expect(t.params.minlongitude).toBe(140);
    expect(t.params.maxlongitude).toBe(145);
    expect(t.params.minfelt).toBe(100);
  });

  test("maps categorical equality to its FDSN parameter name", () => {
    const t = translateFilters(pf(
      constant("magtype", "eq", "mww"),
      constant("type", "eq", "earthquake"),
      constant("alert", "eq", "red"),
      constant("status", "eq", "reviewed"),
    ));
    expect(t.params.magnitudetype).toBe("mww");
    expect(t.params.eventtype).toBe("earthquake");
    expect(t.params.alertlevel).toBe("red");
    expect(t.params.reviewstatus).toBe("reviewed");
  });

  test("an event_id pin short-circuits every other parameter", () => {
    // fdsnws-event ignores the rest of the query when eventid is set, so
    // emitting them alongside it would be misleading at best.
    const t = translateFilters(pf(
      constant("event_id", "eq", "us7000m3q7"),
      constant("mag", "ge", 5),
    ));
    expect(t.eventId).toBe("us7000m3q7");
    expect(t.params).toEqual({ eventid: "us7000m3q7" });
  });

  test("ignores columns with no upstream equivalent", () => {
    const t = translateFilters(pf(
      constant("place", "eq", "Alaska"),
      constant("nst", "ge", 10),
      constant("rms", "le", 1),
    ));
    expect(t.params).toEqual({});
    expect(t.pushed).toEqual([]);
  });

  test("ignores NE, which constrains nothing useful upstream", () => {
    expect(translateFilters(pf(constant("mag", "ne", 5))).params).toEqual({});
  });

  test("accepts bigint constants from integer columns", () => {
    const t = translateFilters(pf(constant("sig", "ge", 600n)));
    expect(t.params.minsig).toBe(600);
  });
});
