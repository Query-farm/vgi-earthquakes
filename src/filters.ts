// Pushdown filters → fdsnws-event query parameters.
//
// This is what lets `historical` work without a local catalog: DuckDB hands us
// the WHERE clause, we hand as much of it as possible to USGS, and USGS does
// the filtering server-side. Whatever we can't express is left to the residual
// in-worker pass (`autoApplyFilters`), so the result is correct either way.
//
// The one invariant that matters: **every translation must widen, never
// narrow.** A pushed parameter that excluded a row the query wanted would be a
// silent wrong answer, whereas a parameter that lets extra rows through is
// merely less efficient — the residual pass drops them. So `>` becomes an
// inclusive bound, and a time bound is rounded outward to the whole second that
// fdsnws-event actually compares against (see `secondFloor`/`secondCeil`).

// `Filter` / `PushdownFilters` are imported **type-only**. The runtime
// `ComparisonOp` enum lives at the package root, and importing any value from
// `"vgi"` drags in the Node-only stdio `Worker` (→ `serveUnix`/`serveTcp`,
// absent from vgi-rpc's workerd build) and fails the Cloudflare bundle outright.
// `vgi/worker-cf` re-exports no filter-pushdown symbols, so the six comparison
// operators are spelled out below instead — they are stable wire strings shared
// with the C++ extension, not an implementation detail.
import type { Filter, PushdownFilters } from "vgi";

import type { FdsnQuery } from "./usgs.js";

const OP_EQ = "eq";
const OP_GT = "gt";
const OP_GE = "ge";
const OP_LT = "lt";
const OP_LE = "le";

/** The comparison operator of a constant filter, as its wire string. */
function opOf(f: Filter & { op?: unknown }): string {
  return String(f.op);
}

/** An inclusive numeric range distilled from the pushed-down filters. */
interface Range {
  min?: number;
  max?: number;
}

/**
 * Flatten the filter tree to the leaves that constrain a single column.
 *
 * `AND` children are collected (DuckDB pushes `col >= a AND col <= b` as one
 * AndFilter). `OR` is deliberately *not* descended into: a disjunction only
 * constrains the column if every branch does, and getting that wrong would
 * narrow the query. Leaving OR to the residual pass is always safe.
 */
function leaves(filters: Filter[]): Filter[] {
  const out: Filter[] = [];
  for (const f of filters) {
    if (f.type === "and") out.push(...leaves(f.children));
    else out.push(f);
  }
  return out;
}

/** Coerce a filter constant to a number; bigint arrives for integer columns. */
function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

/** The inclusive numeric range a set of filters implies for one column. */
function rangeFor(all: Filter[], column: string): Range {
  const range: Range = {};
  for (const f of all) {
    if (f.columnName !== column) continue;
    if (f.type !== "constant") continue;
    const v = toNumber(f.value);
    if (v === null) continue;
    switch (opOf(f)) {
      // `>` and `>=` both become an inclusive lower bound. For `>` that admits
      // the boundary value itself, which the residual pass then drops.
      case OP_GT:
      case OP_GE:
        range.min = range.min === undefined ? v : Math.max(range.min, v);
        break;
      case OP_LT:
      case OP_LE:
        range.max = range.max === undefined ? v : Math.min(range.max, v);
        break;
      case OP_EQ:
        range.min = range.min === undefined ? v : Math.max(range.min, v);
        range.max = range.max === undefined ? v : Math.min(range.max, v);
        break;
      default:
        break; // NE constrains nothing useful upstream
    }
  }
  return range;
}

/** The single value a column is pinned to by `=`, if any. */
function equalityFor(all: Filter[], column: string): string | null {
  for (const f of all) {
    if (f.columnName !== column) continue;
    if (f.type === "constant" && opOf(f) === OP_EQ && typeof f.value === "string") {
      return f.value;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/**
 * fdsnws-event compares against whole seconds — a millisecond component in
 * `starttime`/`endtime` is discarded — and the window is half-open:
 * `starttime <= t < endtime`. Rounding a lower bound down and an upper bound up
 * to the next second therefore widens in both directions, which is the
 * direction we need.
 */
export function secondFloor(epochMs: number): number {
  return Math.floor(epochMs / 1000);
}

export function secondCeil(epochMs: number): number {
  return Math.floor(epochMs / 1000) + 1;
}

/** Epoch seconds → the `YYYY-MM-DDTHH:MM:SS` form fdsnws-event parses. */
export function fdsnTime(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().replace(/\.\d{3}Z$/, "");
}

/** Arrow Timestamp(MICROSECOND) canonical value → epoch milliseconds. */
function microsToMs(value: unknown): number | null {
  if (typeof value === "bigint") return Number(value / 1000n);
  if (typeof value === "number" && Number.isFinite(value)) return value / 1000;
  return null;
}

/** The inclusive epoch-millisecond bounds implied for the `time` column. */
function timeRangeMs(all: Filter[]): Range {
  const range: Range = {};
  for (const f of all) {
    if (f.columnName !== "time" || f.type !== "constant") continue;
    const ms = microsToMs(f.value);
    if (ms === null) continue;
    switch (opOf(f)) {
      case OP_GT:
      case OP_GE:
        range.min = range.min === undefined ? ms : Math.max(range.min, ms);
        break;
      case OP_LT:
      case OP_LE:
        range.max = range.max === undefined ? ms : Math.min(range.max, ms);
        break;
      case OP_EQ:
        range.min = range.min === undefined ? ms : Math.max(range.min, ms);
        range.max = range.max === undefined ? ms : Math.min(range.max, ms);
        break;
      default:
        break;
    }
  }
  return range;
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

/** What the pushed-down WHERE clause told us, in fdsnws-event terms. */
export interface TranslatedFilters {
  /** Non-time parameters — magnitude, depth, bbox, categorical pins. */
  params: FdsnQuery;
  /** Lower bound on `time`, epoch seconds, or undefined if unconstrained. */
  startSec?: number;
  /** Exclusive upper bound on `time`, epoch seconds, or undefined. */
  endSec?: number;
  /** Set when the query pins a single event; the scan is then one request. */
  eventId?: string;
  /** Column names we translated, for EXPLAIN-style diagnostics. */
  pushed: string[];
}

/**
 * Translate the pushed-down filters into fdsnws-event parameters.
 *
 * Columns without an upstream equivalent (`nst`, `gap`, `rms`, `dmin`, `place`,
 * the list columns, …) are simply not translated; the residual pass handles
 * them against the rows that come back.
 */
export function translateFilters(pf: PushdownFilters | undefined): TranslatedFilters {
  const result: TranslatedFilters = { params: {}, pushed: [] };
  if (!pf || pf.filters.length === 0) return result;

  const all = leaves(pf.filters);
  const note = (col: string) => {
    if (!result.pushed.includes(col)) result.pushed.push(col);
  };

  // A pinned event_id collapses the whole scan to one lookup, so it wins over
  // every other parameter — fdsnws-event ignores the rest when eventid is set.
  const eventId = equalityFor(all, "event_id");
  if (eventId) {
    result.eventId = eventId;
    result.params.eventid = eventId;
    note("event_id");
    return result;
  }

  const time = timeRangeMs(all);
  if (time.min !== undefined) {
    result.startSec = secondFloor(time.min);
    note("time");
  }
  if (time.max !== undefined) {
    result.endSec = secondCeil(time.max);
    note("time");
  }

  const numeric: [string, string, string][] = [
    // column,     min param,      max param
    ["mag", "minmagnitude", "maxmagnitude"],
    ["depth", "mindepth", "maxdepth"],
    ["latitude", "minlatitude", "maxlatitude"],
    ["longitude", "minlongitude", "maxlongitude"],
    ["sig", "minsig", "maxsig"],
    ["cdi", "mincdi", "maxcdi"],
    ["mmi", "minmmi", "maxmmi"],
  ];
  for (const [column, minParam, maxParam] of numeric) {
    const r = rangeFor(all, column);
    if (r.min !== undefined) {
      result.params[minParam] = r.min;
      note(column);
    }
    if (r.max !== undefined) {
      result.params[maxParam] = r.max;
      note(column);
    }
  }

  // `felt` only has a lower-bound parameter upstream.
  const felt = rangeFor(all, "felt");
  if (felt.min !== undefined) {
    result.params.minfelt = felt.min;
    note("felt");
  }

  const categorical: [string, string][] = [
    ["magtype", "magnitudetype"],
    ["type", "eventtype"],
    ["alert", "alertlevel"],
    ["status", "reviewstatus"],
  ];
  for (const [column, param] of categorical) {
    const value = equalityFor(all, column);
    if (value !== null) {
      result.params[param] = value;
      note(column);
    }
  }

  return result;
}
