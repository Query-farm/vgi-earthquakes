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
  type FunctionRegistry,
  ReadOnlyCatalogInterface,
} from "vgi/worker-cf";

import { allFunctions, historical, recent } from "./functions.js";

export const CATALOG_NAME = "earthquakes";
export const DEFAULT_SCHEMA = "main";

/** Bumped on a data-shape change; surfaced through attach metadata. */
export const DATA_VERSION = "1.0.0";

const CATALOG_DOC_LLM =
  "Live earthquake data from the U.S. Geological Survey, as two SQL tables. `recent` is the rolling " +
  "30-day feed of every recorded event worldwide — one cheap fetch, good for 'what just happened'. " +
  "`historical` is the full ComCat catalog going back over a century, searched through the FDSN event " +
  "service, with filters on time, magnitude, depth and location pushed upstream so only matching rows " +
  "are transferred. Both return the same columns: origin time, magnitude and its scale, hypocenter " +
  "depth, epicenter coordinates (plus a GeoArrow point), shaking intensity and felt reports, and the " +
  "provenance and quality metrics that tell you how well-constrained a solution is. Use `recent` for " +
  "the last 30 days and `historical` for anything older or for targeted catalog searches; always give " +
  "`historical` a time range or magnitude floor.";

const CATALOG_DOC_MD = [
  "## USGS earthquakes for DuckDB",
  "",
  "Live seismicity from the [U.S. Geological Survey](https://earthquake.usgs.gov), as two tables that",
  "share one column set.",
  "",
  "| Table | Source | Use it for |",
  "|---|---|---|",
  "| `recent` | `all_month` summary feed | Everything in the last 30 days. One fetch, ~11,000 events. |",
  "| `historical` | FDSN event service (ComCat) | The full catalog, back over a century. Filters pushed upstream. |",
  "",
  "### Choosing between them",
  "",
  "`recent` is a fixed feed: filters apply after fetching, which is fine at its size but caps you at 30",
  "days. `historical` is a real query — `time`, `mag`, `depth`, `latitude`/`longitude` and `event_id`",
  "become FDSN parameters, so USGS does the work. Always constrain `historical`; an unfiltered scan",
  "walks the entire catalog.",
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
  "baseline with UNION ALL. Filter `historical` on time and magnitude so the search happens upstream.";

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
    description: "Major earthquakes since 2020, searched server-side.",
    sql: "SELECT time, mag, place FROM earthquakes.main.historical WHERE mag >= 7 AND time >= '2020-01-01' ORDER BY time",
  },
];

// Analyst tasks for `vgi-lint simulate`; between them the reference SQL touches
// both tables, pushdown, and the shared column set.
const AGENT_TEST_TASKS = [
  {
    name: "recent_significant",
    prompt: "What are the five largest earthquakes in the past 30 days, and where were they?",
    reference_sql:
      "SELECT time, mag, place FROM earthquakes.main.recent ORDER BY mag DESC LIMIT 5",
  },
  {
    name: "historical_major_since_2020",
    prompt: "List every magnitude 7 or greater earthquake since the start of 2020.",
    reference_sql:
      "SELECT time, mag, place FROM earthquakes.main.historical WHERE mag >= 7 AND time >= '2020-01-01' ORDER BY time",
  },
  {
    name: "annual_m6_counts",
    prompt: "How many magnitude 6+ earthquakes occurred each year this century?",
    reference_sql:
      "SELECT year(time) AS yr, count(*) AS events FROM earthquakes.main.historical " +
      "WHERE mag >= 6 AND time >= '2000-01-01' GROUP BY 1 ORDER BY 1",
  },
  {
    name: "deep_focus",
    prompt: "Find recent earthquakes deeper than 300 km.",
    reference_sql:
      "SELECT time, mag, depth, place FROM earthquakes.main.recent WHERE depth > 300 ORDER BY depth DESC",
  },
  {
    name: "event_by_id",
    prompt: "Give me the details of USGS event us7000m3q7.",
    reference_sql:
      "SELECT event_id, time, mag, magtype, depth, place FROM earthquakes.main.historical WHERE event_id = 'us7000m3q7'",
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
    "vgi.author": "Query Farm (VGI worker); earthquake data by the U.S. Geological Survey",
    "vgi.copyright": "Earthquake data courtesy of the U.S. Geological Survey (public domain)",
    "vgi.license": "MIT",
    "vgi.support_policy_url": "https://earthquake.usgs.gov/fdsnws/event/1/",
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
      // The cost is that descriptor-level `columnComments`, `primaryKey` and
      // `notNull` are not conveyed on this path. Comments survive anyway: they
      // ride as Arrow field metadata on EVENT_SCHEMA, which DuckDB reads off the
      // bind result. The constraints are genuinely lost, and that is the right
      // trade — they were decorative here, whereas pushdown is the whole premise.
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
          comment: "Earthquakes worldwide from the past 30 days, all magnitudes (live USGS feed).",
          inlinedCardinality: { estimate: 11_000n, max: 40_000n },
          tags: {
            "vgi.title": "Recent Earthquakes (30 days)",
            "vgi.category": "live",
          },
        },
        {
          name: "historical",
          function: historical,
          comment:
            "Full USGS ComCat catalog, searched live via FDSN. Filter by time and/or magnitude.",
          tags: {
            "vgi.title": "Historical Earthquake Catalog (ComCat)",
            "vgi.category": "catalog",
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
