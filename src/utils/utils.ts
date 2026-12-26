import { toJSONSchema, type ZodType } from "zod";
import zodToJsonSchema from "zod-to-json-schema";

/**
 * A Zod schema, from Zod 3 or Zod 4. It is typed by the methods both share, as
 * TypeScript cannot match the schema classes of two different Zod installs.
 */
export interface ZodSchema {
  parse(data: unknown, params?: any): any;
  safeParse(data: unknown, params?: any): any;
}

/**
 * Converts a value to JSON schema if it's a Zod schema, otherwise returns it as-is
 * @param schema - The schema to convert (can be Zod schema or plain JSON schema)
 * @returns Converted JSON schema or the original value
 */
export function convertToJsonSchema(
  schema: ZodSchema | Record<string, any> | null | undefined,
  zodToJsonParams?: any
): Record<string, any> | null | undefined {
  if (!schema || typeof (schema as any).safeParse !== "function") {
    return schema;
  }
  // Only Zod 4 schemas carry `_zod`; zod-to-json-schema reads Zod 3 schemas only.
  if ("_zod" in schema) {
    return toJSONSchema(schema as unknown as ZodType, { target: "draft-7", ...zodToJsonParams });
  }
  return zodToJsonSchema(schema as any, zodToJsonParams);
}
