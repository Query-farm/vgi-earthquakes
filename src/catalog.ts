// The `earthquakes` VGI catalog.
//
// Both datasets are exposed as function-backed *tables* rather than table
// functions: they take no arguments, so `SELECT * FROM earthquakes.main.recent`
// works with no `()` and both relations are browsable and introspectable the
// way an analyst (or an agent) expects.
//
// Attach with:
//   ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION '…');

import {
  type CatalogDescriptor,
  constraintRecord,
  type FunctionRegistry,
  ReadOnlyCatalogInterface,
} from "vgi/worker-cf";

import {
  allFunctions,
  historical,
  HISTORICAL_DOC_LLM,
  HISTORICAL_DOC_MD,
  HISTORICAL_EXAMPLES,
  recent,
  RECENT_DOC_LLM,
  RECENT_DOC_MD,
  RECENT_EXAMPLES,
} from "./functions.js";
import { earthquakeSemanticTags, SEMANTIC_CATALOG_ID } from "./semantic.js";

export const CATALOG_NAME = "earthquakes";
export const DEFAULT_SCHEMA = "main";

/** Bumped on a data-shape change; surfaced through attach metadata. */
export const DATA_VERSION = "1.0.0";

/** NOT NULL for EVENT_SCHEMA's non-nullable fields: every USGS event has an id and an origin time. */
function eventNotNull(table: string): Uint8Array[] {
  return ["event_id", "time"].map((column) =>
    constraintRecord({
      schemaPath: [DEFAULT_SCHEMA],
      table,
      id: `${table}.${column}.not_null`,
      kind: "NOT_NULL",
      columns: [[column]],
      enforcement: "ENFORCED",
      validation: "ALL_ROWS",
    }),
  );
}

const CATALOG_DOC_LLM =
  "Live earthquake data from the U.S. Geological Survey, as two SQL tables. `recent` is the rolling " +
  "30-day feed of every recorded event worldwide — one cheap fetch, good for 'what just happened'. " +
  "`historical` is the full ComCat catalog going back over a century, searched through the FDSN event " +
  "service, with filters on time, magnitude, depth and location pushed upstream so only matching rows " +
  "are transferred. Both return the same columns: origin time, magnitude and its scale, hypocenter " +
  "depth, epicenter coordinates (plus a GeoArrow point), shaking intensity and felt reports, and the " +
  "provenance and quality metrics that tell you how well-constrained a solution is. Use `recent` for " +
  "the last 30 days and `historical` for anything older or for targeted catalog searches; always give " +
  "`historical` a closed time range with both lower and upper bounds.";

const CATALOG_DOC_MD = [
  "## USGS earthquakes for DuckDB",
  "",
  "Live seismicity from the [U.S. Geological Survey](https://earthquake.usgs.gov), exposed as tables",
  "that share one column set: origin time, magnitude, hypocenter depth, epicenter, shaking intensity,",
  "felt reports, and solution-quality metrics.",
  "",
  "### Two sources, one shape",
  "",
  "A rolling 30-day window comes from the USGS `all_month` summary feed: one cheap fetch of roughly",
  "11,000 events, with filters applied after fetching. The full ComCat catalog, back over a century,",
  "is searched through the FDSN event service: filters on time, magnitude, depth, location and event",
  "id become FDSN parameters, so USGS does the work. Give catalog searches a closed lower/upper time",
  "range; an unbounded scan walks the entire catalog. Because the column sets match, a recent window",
  "can be stitched onto a long baseline with `UNION ALL`.",
  "",
  "### Conventions",
  "",
  "Timestamps are `TIMESTAMP WITH TIME ZONE` in UTC. Depth is in kilometres below sea level and",
  "coordinates are WGS84, available both as `latitude`/`longitude` columns and as a GeoArrow `geom`",
  "point for the spatial extension. Magnitudes come from mixed scales — read `magtype` alongside `mag`.",
].join("\n");

const SCHEMA_DOC_LLM =
  "The main schema holds both earthquake tables, `recent` (rolling 30-day feed) and `historical` (full " +
  "ComCat catalog via FDSN). They share an identical column set, so a query written against one runs " +
  "against the other by changing the table name — useful for stitching a recent window onto a long " +
  "baseline with UNION ALL. Give `historical` lower and upper time bounds so the search is bounded upstream.";

const SCHEMA_CATEGORIES = [
  {
    name: "live",
    title: "Live Feeds",
    description: "Rolling windows of current seismicity, refreshed about once a minute.",
  },
  {
    name: "catalog",
    title: "Historical Catalog",
    description: "The full USGS ComCat event catalog, searched on demand via FDSN.",
  },
];

const KEYWORDS = [
  "earthquake", "seismicity", "seismology", "magnitude", "usgs", "comcat",
  "fdsn", "shakemap", "hypocenter", "geospatial",
];

const SCHEMA_EXAMPLE_QUERIES = [
  {
    description: "The strongest earthquakes in the last 30 days.",
    sql: "SELECT time, mag, place FROM earthquakes.main.recent WHERE mag >= 5 ORDER BY mag DESC",
  },
  {
    description: "Major earthquakes from 2020 through 2023, searched server-side.",
    sql: "SELECT time, mag, place FROM earthquakes.main.historical WHERE mag >= 7 AND time >= TIMESTAMPTZ '2020-01-01T00:00:00Z' AND time < TIMESTAMPTZ '2024-01-01T00:00:00Z' ORDER BY time",
  },
];

// Public analyst tasks for `vgi-lint simulate`. Private reference SQL and tool
// requirements live in vgi-agent-tests.yaml and are never exposed to the agent.
const AGENT_TEST_TASKS = [
  {
    name: "recent_significant",
    prompt:
      "Return the five largest earthquakes in the past 30 days as exactly time, mag, and place, ordered by magnitude descending.",
  },
  {
    name: "historical_major_2020_2023",
    prompt:
      "Return every magnitude 7 or greater earthquake from 2020 through 2023 as exactly time, mag, and place, ordered by time ascending.",
  },
  {
    name: "annual_m6_counts",
    prompt:
      "Using the semantic model, count magnitude 6+ earthquakes in each calendar year from 2000 through 2025. Return exactly yr and events, ordered by yr ascending.",
  },
  {
    name: "deep_focus",
    prompt:
      "Return recent earthquakes deeper than 300 km as exactly time, mag, depth, and place, ordered by depth descending.",
  },
  {
    name: "event_by_id",
    prompt:
      "For USGS event us7000m3q7, return exactly event_id, time, mag, magtype, depth, and place.",
  },
];

export const earthquakesCatalog: CatalogDescriptor = {
  name: CATALOG_NAME,
  defaultSchema: DEFAULT_SCHEMA,
  comment: "Live and historical earthquake data from the USGS (summary feeds + ComCat/FDSN).",
  sourceUrl: "https://earthquake.usgs.gov",
  tags: {
    "vgi.title": "USGS Earthquakes",
    "vgi.doc_llm": CATALOG_DOC_LLM,
    "vgi.doc_md": CATALOG_DOC_MD,
    "vgi.keywords": JSON.stringify(KEYWORDS),
    "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
    "vgi.executable_examples": JSON.stringify([
      {
        name: "known_event_lookup",
        description: HISTORICAL_EXAMPLES[1].description,
        sql: HISTORICAL_EXAMPLES[1].sql,
      },
    ]),
    "vgi.author": "Query Farm (VGI worker); earthquake data by the U.S. Geological Survey",
    "vgi.copyright": "Earthquake data courtesy of the U.S. Geological Survey (public domain)",
    "vgi.license": "MIT",
    "vgi.support_contact": "https://github.com/Query-farm/vgi-earthquakes/issues",
    "vgi.support_policy_url": "https://earthquake.usgs.gov/fdsnws/event/1/",
    "vgi.semantic_catalog": JSON.stringify({
      catalog_id: SEMANTIC_CATALOG_ID,
      binding_key: "earthquakes",
      title: "USGS Earthquakes",
      description: "Recent and historical earthquake events published by the USGS.",
      default_timezone: "UTC",
    }),
  },
  schemas: [
    {
      name: DEFAULT_SCHEMA,
      comment: "USGS earthquake tables: the live 30-day feed and the full historical catalog.",
      tags: {
        "vgi.title": "USGS Earthquake Data",
        "vgi.doc_llm": SCHEMA_DOC_LLM,
        "vgi.doc_md": CATALOG_DOC_MD,
        "vgi.keywords": JSON.stringify(KEYWORDS),
        "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
        "vgi.example_queries": JSON.stringify(SCHEMA_EXAMPLE_QUERIES),
        domain: "seismology",
      },
      // Both tables are declared *purely* function-backed — `function` with no
      // `columns`. That is load-bearing, not a style choice: `ReadOnlyCatalogInterface`
      // only inlines a table's `scan_function` when `columns` is absent
      // (see vgi's `catalog/read-only.ts`), and a table that declares both lands
      // on the legacy scan-function path, which never advertises the backing
      // function's pushdown capability. DuckDB then pushes no filters at all —
      // which for `historical` is fatal rather than merely slow, since an
      // unfiltered scan walks the catalog from its start date.
      //
      // Descriptor-level `columnComments` are not conveyed on this path; they
      // ride as Arrow field metadata on EVENT_SCHEMA instead, which DuckDB reads
      // off the bind result. Canonical `constraints` records are conveyed, and
      // must agree with EVENT_SCHEMA's non-nullable fields (eventNotNull).
      // The scan functions must be advertised here, not merely registered.
      // DuckDB learns a function's capabilities from the schema's function list,
      // and it is that FunctionInfo — not the table descriptor — that tells it
      // filter pushdown is available. Omit this and `pushdownFilters` arrives
      // `undefined` on every call: `recent` merely gets slower, but `historical`
      // stops working, because with no filters to translate it walks the catalog
      // from 1900 instead of resolving `WHERE event_id = …` to one request.
      //
      // The side effect is that both are also callable as `recent()` /
      // `historical()`. Harmless — DuckDB keeps table and table-function names
      // in separate namespaces, so the zero-argument tables still resolve first.
      functions: allFunctions,
      tables: [
        {
          name: "recent",
          function: recent,
          constraints: eventNotNull("recent"),
          comment: "Earthquakes worldwide from the past 30 days, all magnitudes (live USGS feed).",
          inlinedCardinality: { estimate: 11_000n, max: 40_000n },
          tags: {
            "vgi.title": "Recent Earthquakes (30 days)",
            "vgi.category": "live",
            "vgi.doc_llm": RECENT_DOC_LLM,
            "vgi.doc_md": RECENT_DOC_MD,
            "vgi.keywords": JSON.stringify(KEYWORDS),
            "vgi.example_queries": JSON.stringify(RECENT_EXAMPLES),
            domain: "seismology",
            provider: "USGS",
            ...earthquakeSemanticTags(
              "recent",
              "USGS events in the rolling 30-day summary feed, one row per event_id.",
            ),
          },
        },
        {
          name: "historical",
          function: historical,
          constraints: eventNotNull("historical"),
          comment:
            "Full USGS ComCat catalog, searched live via FDSN. Filter by time and/or magnitude.",
          tags: {
            "vgi.title": "Historical Earthquake Catalog (ComCat)",
            "vgi.category": "catalog",
            "vgi.doc_llm": HISTORICAL_DOC_LLM,
            "vgi.doc_md": HISTORICAL_DOC_MD,
            "vgi.keywords": JSON.stringify(KEYWORDS),
            "vgi.example_queries": JSON.stringify(HISTORICAL_EXAMPLES),
            domain: "seismology",
            provider: "USGS",
            ...earthquakeSemanticTags(
              "historical",
              "USGS ComCat events queried through FDSN, one row per event_id. Time filters bound scan cost.",
            ),
          },
        },
      ],
    },
  ],
};

/** Build a FunctionRegistry populated with the scan functions behind the tables. */
export function buildRegistry(registry: FunctionRegistry): FunctionRegistry {
  for (const f of allFunctions) registry.register(f);
  return registry;
}

/** The catalog interface both HTTP entries and the stdio worker share. */
export function makeCatalogInterface(registry: FunctionRegistry): ReadOnlyCatalogInterface {
  return new ReadOnlyCatalogInterface(earthquakesCatalog, registry);
}
