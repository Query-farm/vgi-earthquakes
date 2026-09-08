// Semantic-model metadata shared by the recent and historical earthquake tables.
//
// The two sources expose the same event shape but have different access semantics:
// `recent` is a rolling feed and `historical` is a filter-pushed catalog scan. They
// are therefore separate semantic entities, not two sides of a relationship.

import { EVENT_SCHEMA, resultColumnsSchema } from "./schemas.js";

export const SEMANTIC_CATALOG_ID = "farm.query.earthquakes";

type SemanticMember = Record<string, unknown>;

function eventConformanceId(memberId: string): string {
  return `${SEMANTIC_CATALOG_ID}.event.${memberId}`;
}

const COLUMN_UNITS: Record<string, string> = {
  depth: "km",
  latitude: "deg",
  longitude: "deg",
  felt: "1",
  sig: "1",
  nst: "1",
  gap: "deg",
  dmin: "deg",
  rms: "s",
};

const HIDDEN_COLUMNS = new Set([
  "geom",
  "title",
  "url",
  "detail",
  "net",
  "code",
  "ids",
  "sources",
  "types",
]);

function eventMembers(): SemanticMember[] {
  const columns = JSON.parse(resultColumnsSchema(EVENT_SCHEMA)) as Array<{
    name: string;
    type: string;
    description: string;
  }>;
  const concrete: SemanticMember[] = [];
  const dimensions: SemanticMember[] = [];
  for (const { name, type, description } of columns) {
    if (name === "event_id") {
      concrete.push({
        member_id: name,
        kind: "identifier",
        conformance_id: eventConformanceId(name),
        column: name,
        data_type: type,
        description,
      });
      continue;
    }
    if (name === "time" || name === "updated") {
      concrete.push({
        member_id: name,
        kind: "time_dimension",
        conformance_id: eventConformanceId(name),
        column: name,
        data_type: type,
        timezone: "UTC",
        granularities: [
          "minute",
          "hour",
          "day",
          "week",
          "month",
          "quarter",
          "year",
        ],
        week_start: "monday",
        description,
      });
      continue;
    }
    dimensions.push({
      member_id: name,
      conformance_id: eventConformanceId(name),
      column: name,
      data_type: type,
      ...(COLUMN_UNITS[name] ? { unit: COLUMN_UNITS[name] } : {}),
      ...(HIDDEN_COLUMNS.has(name) ? { hidden: true } : {}),
      description,
    });
  }

  const members: SemanticMember[] = [
    ...concrete,
    {
      template_id: "event_dimensions",
      template: { kind: "dimension" },
      members: dimensions,
    },
  ];

  members.push(
    {
      member_id: "event_count",
      kind: "measure",
      aggregation: "count_rows",
      additivity: "additive",
      unit: "1",
      description: "Number of earthquake event rows in the selected groups.",
    },
    {
      member_id: "magnitude_6_or_greater_event_count",
      kind: "measure",
      aggregation: "count_rows",
      filter: { member: "mag", operator: "gte", value: 6 },
      additivity: "additive",
      unit: "1",
      description:
        "Number of earthquake event rows with a reported magnitude of at least 6. Magnitude scales can differ; group or filter by magtype when strict scale comparability is required.",
    },
    {
      member_id: "maximum_magnitude",
      kind: "measure",
      aggregation: "max",
      member: "mag",
      additivity: "non_additive",
      description:
        "Largest reported magnitude. Magnitudes use mixed scales; select magtype when scale comparability matters.",
    },
    {
      member_id: "average_depth",
      kind: "measure",
      aggregation: "avg",
      member: "depth",
      additivity: "non_additive",
      description: "Average hypocenter depth below sea level, in kilometres.",
    },
    {
      member_id: "maximum_depth",
      kind: "measure",
      aggregation: "max",
      member: "depth",
      additivity: "non_additive",
      description: "Deepest hypocenter below sea level, in kilometres.",
    },
    {
      member_id: "total_felt_reports",
      kind: "measure",
      aggregation: "sum",
      member: "felt",
      additivity: "additive",
      description:
        "Total number of Did You Feel It? reports across selected events.",
    },
    {
      member_id: "maximum_significance",
      kind: "measure",
      aggregation: "max",
      member: "sig",
      additivity: "non_additive",
      description: "Largest USGS significance score among selected events.",
    },
    {
      member_id: "maximum_reported_intensity",
      kind: "measure",
      aggregation: "max",
      member: "cdi",
      additivity: "non_additive",
      description:
        "Largest community-reported intensity among selected events.",
    },
    {
      member_id: "maximum_instrumental_intensity",
      kind: "measure",
      aggregation: "max",
      member: "mmi",
      additivity: "non_additive",
      description:
        "Largest instrumentally estimated Modified Mercalli intensity.",
    },
  );
  return members;
}

export function earthquakeSemanticTags(
  entityId: "recent" | "historical",
  description: string,
): Record<string, string> {
  return {
    "vgi.semantic_entity": JSON.stringify({
      entity_id: entityId,
      title:
        entityId === "recent" ? "Recent Earthquakes" : "Historical Earthquakes",
      description,
      grain: ["event_id"],
      default_time_dimension: "time",
    }),
    "vgi.semantic_members": JSON.stringify(eventMembers()),
  };
}
