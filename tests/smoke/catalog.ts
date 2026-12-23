import { writeFileSync } from "fs";
import { CATALOG_FILE, GATEWAY_URL, API_KEY } from "./config";

export default async function fetchCatalog(): Promise<void> {
  const catalog = `${GATEWAY_URL.replace(/\/v1\/?$/, "")}/openai/models`;
  try {
    const response = await fetch(catalog, { headers: { Authorization: `Bearer ${API_KEY}` } });
    const body = (await response.json()) as { data: Array<Record<string, any>> };
    writeFileSync(CATALOG_FILE, JSON.stringify({ models: body.data.filter((m) => m.realtime) }));
  } catch (error) {
    writeFileSync(CATALOG_FILE, JSON.stringify({ error: String(error) }));
  }
}
