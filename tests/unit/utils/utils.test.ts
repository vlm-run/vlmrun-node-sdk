import { z as z4 } from "zod";
import { z as z3 } from "zod/v3";

import { convertToJsonSchema } from "../../../src";

const EXPECTED = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: {
    id: { type: "string" },
    total: { type: "number", minimum: 0 },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["id", "tags"],
  additionalProperties: false,
};

describe("convertToJsonSchema", () => {
  it("converts Zod 3 and Zod 4 schemas to the same JSON schema", () => {
    const v3 = z3.object({
      id: z3.string(),
      total: z3.number().min(0).optional(),
      tags: z3.array(z3.string()),
    });
    const v4 = z4.object({
      id: z4.string(),
      total: z4.number().min(0).optional(),
      tags: z4.array(z4.string()),
    });
    expect(convertToJsonSchema(v3)).toEqual(EXPECTED);
    expect(convertToJsonSchema(v4)).toEqual(EXPECTED);
  });

  it("accepts zod-to-json-schema options with either version", () => {
    const params = { $refStrategy: "none" };
    expect(convertToJsonSchema(z3.object({ a: z3.string() }), params)).toMatchObject({
      properties: { a: { type: "string" } },
    });
    expect(convertToJsonSchema(z4.object({ a: z4.string() }), params)).toMatchObject({
      properties: { a: { type: "string" } },
    });
  });

  it("returns plain JSON schemas and empty values unchanged", () => {
    const schema = { type: "object", properties: {} };
    expect(convertToJsonSchema(schema)).toBe(schema);
    expect(convertToJsonSchema(null)).toBeNull();
    expect(convertToJsonSchema(undefined)).toBeUndefined();
  });
});
