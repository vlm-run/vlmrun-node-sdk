import { tmpdir } from "os";
import { join } from "path";
import { DEFAULT_GATEWAY_URL } from "../../src";

export const API_KEY = (process.env.VLMRUN_API_KEY ?? "").trim() || "vlmrun";
export const GATEWAY_URL = process.env.VLMRUN_GATEWAY_URL ?? DEFAULT_GATEWAY_URL;
export const CATALOG_FILE = join(tmpdir(), "vlmrun-realtime-catalog.json");
