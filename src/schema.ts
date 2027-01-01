import { z } from "zod";

type Json = { [key: string]: unknown };

/** The JSON Schema of an agent's answer. OpenAI takes a schema only when every field is required, so
 * a field that may be missing is `.nullable()`, never `.optional()`: that also makes the agent say
 * "unknown" instead of leaving it out. */
export function outputSchema(type: z.ZodType, of: string): Json {
  const { $schema: _, ...schema } = z.toJSONSchema(type) as Json;
  if (schema.type !== "object") throw new Error(`${of}: an agent's output is an object.`);
  const walk = (node: unknown, at: string) => {
    if (Array.isArray(node)) {
      for (const [i, n] of node.entries()) walk(n, `${at}[${i}]`);
      return;
    }
    if (!node || typeof node !== "object") return;
    const n = node as Json;
    if (n.type === "object") {
      if (!n.properties) throw new Error(`${of}: ${at} is a record; give a list of pairs instead.`);
      const required = new Set((n.required as string[] | undefined) ?? []);
      for (const key of Object.keys(n.properties as Json))
        if (!required.has(key))
          throw new Error(`${of}: ${at}.${key} is optional; make it .nullable() instead.`);
    }
    for (const [key, value] of Object.entries(n)) walk(value, `${at}.${key}`);
  };
  walk(schema, "output");
  return schema;
}
