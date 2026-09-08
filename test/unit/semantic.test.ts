import { describe, expect, test } from "bun:test";

import {
  earthquakeSemanticTags,
  SEMANTIC_CATALOG_ID,
} from "../../src/semantic.js";
import { EVENT_SCHEMA } from "../../src/schemas.js";

function members(entity: "recent" | "historical"): Array<Record<string, any>> {
  const packed = JSON.parse(
    earthquakeSemanticTags(entity, "test entity")["vgi.semantic_members"],
  ) as Array<Record<string, any>>;
  return packed.flatMap((item) =>
    item.template_id
      ? item.members.map((member: Record<string, any>) => ({
          ...item.template,
          ...member,
        }))
      : [item],
  );
}

describe("earthquake semantic metadata", () => {
  test("uses a stable catalog identity", () => {
    expect(SEMANTIC_CATALOG_ID).toBe("farm.query.earthquakes");
  });

  test("models every physical event column on both entities", () => {
    const physical = EVENT_SCHEMA.fields.map((field) => field.name).sort();
    for (const entity of ["recent", "historical"] as const) {
      const modeled = members(entity)
        .filter((member) => typeof member.column === "string")
        .map((member) => member.column)
        .sort();
      expect(modeled).toEqual(physical);
    }
  });

  test("declares event grain, time behavior, useful measures, and physical units", () => {
    const tags = earthquakeSemanticTags("historical", "test entity");
    const entity = JSON.parse(tags["vgi.semantic_entity"]);
    const byId = new Map(
      members("historical").map((member) => [member.member_id, member]),
    );

    expect(entity.grain).toEqual(["event_id"]);
    expect(entity.default_time_dimension).toBe("time");
    expect(byId.get("time")?.kind).toBe("time_dimension");
    expect(byId.get("time")?.conformance_id).toBe(
      "farm.query.earthquakes.event.time",
    );
    expect(byId.get("event_id")?.conformance_id).toBe(
      "farm.query.earthquakes.event.event_id",
    );
    expect(byId.get("event_count")?.aggregation).toBe("count_rows");
    expect(byId.get("magnitude_6_or_greater_event_count")).toMatchObject({
      aggregation: "count_rows",
      filter: { member: "mag", operator: "gte", value: 6 },
      additivity: "additive",
      unit: "1",
    });
    expect(byId.get("depth")?.unit).toBe("km");
    expect(byId.get("rms")?.unit).toBe("s");
    expect(byId.get("mag")?.unit).toBeUndefined();
    expect(byId.get("maximum_magnitude")?.unit).toBeUndefined();
  });

  test("packs the uniform physical dimensions as a validated member template", () => {
    const packed = JSON.parse(
      earthquakeSemanticTags("recent", "test entity")["vgi.semantic_members"],
    );
    const template = packed.find(
      (item: Record<string, any>) => item.template_id === "event_dimensions",
    );
    expect(template.template).toEqual({ kind: "dimension" });
    expect(template.members.length).toBeGreaterThan(10);
    expect(template.members).toContainEqual(
      expect.objectContaining({
        member_id: "depth",
        conformance_id: "farm.query.earthquakes.event.depth",
        unit: "km",
      }),
    );
  });
});
