/**
 * VLM Run API Skills resource.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { Client, APIRequestor } from "./base_requestor";
import { Files } from "./files";
import {
  AgentSkill,
  SkillInfo,
  SkillDownloadResponse,
  SkillCreateParams,
  SkillCreateFromDirectoryParams,
  SkillUpdateParams,
  SkillGetParams,
  SkillListParams,
} from "./types";

const FRONTMATTER_RE = /^---\s*\r?\n([\s\S]*?)\r?\n---/;

// Precomputed CRC-32 lookup table for ZIP archive creation.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFilesSorted(directory: string): string[] {
  const results: string[] = [];
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(fullPath).isFile()) {
            results.push(fullPath);
          }
        } catch {
          // Skip broken symlinks
        }
      }
    }
  };
  walk(directory);
  return results.sort();
}

/**
 * Create a standard ZIP buffer from all files in a directory using Node's
 * built-in `zlib.deflateRawSync`.
 */
export function zipDirectoryToBuffer(directory: string): Buffer {
  const files = collectFilesSorted(directory);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const filePath of files) {
    const relName = path.relative(directory, filePath).split(path.sep).join("/");
    const nameBuf = Buffer.from(relName, "utf-8");
    const rawData = fs.readFileSync(filePath);
    const compressed = zlib.deflateRawSync(rawData);
    const crc = crc32(rawData);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // compression method: deflate
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0, 14); // mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Extract `name` and `description` from a `SKILL.md` YAML frontmatter block.
 */
export function parseSkillFrontmatter(skillMdPath: string): {
  name?: string;
  description?: string;
} {
  const text = fs.readFileSync(skillMdPath, "utf-8");
  const match = FRONTMATTER_RE.exec(text);
  let name: string | undefined;
  let description: string | undefined;

  if (match) {
    const lines = match[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("name:")) {
        name = line.slice("name:".length).trim().replace(/^["']|["']$/g, "");
      } else if (line.startsWith("description:")) {
        const raw = line.slice("description:".length).trim();
        if (/^[|>][-+]?$/.test(raw)) {
          const blockLines: string[] = [];
          while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
            i++;
            blockLines.push(lines[i].trim());
          }
          description = raw.startsWith(">")
            ? blockLines.join(" ")
            : blockLines.join("\n");
        } else {
          description = raw.replace(/^["']|["']$/g, "");
        }
      }
    }
  }

  return { name, description };
}

/**
 * Zip a skill directory into a base64-encoded bundle string ready for
 * `InlineSkillSource.data`.
 */
export function bundleFromDirectory(directory: string): string {
  return zipDirectoryToBuffer(directory).toString("base64");
}

/**
 * Compute a stable SHA-256 hex digest over all file contents in a directory.
 */
export function hashDirectory(directory: string): string {
  const hash = crypto.createHash("sha256");
  for (const filePath of collectFilesSorted(directory)) {
    const rel = path.relative(directory, filePath).split(path.sep).join("/");
    hash.update(rel, "utf-8");
    hash.update(fs.readFileSync(filePath));
  }
  return hash.digest("hex");
}

export class Skills {
  /**
   * Skills resource for VLM Run API.
   *
   * Provides methods to list, lookup, create, update, and download skills.
   */
  private client: Client;
  private requestor: APIRequestor;

  constructor(client: Client) {
    /**
     * Initialize Skills resource with VLMRun instance.
     *
     * @param client - VLM Run API instance
     */
    this.client = client;
    this.requestor = new APIRequestor(client);
  }

  /**
   * List available skills.
   *
   * @param params - Optional listing parameters
   * @param params.limit - Max items to return (1-1000, default 25)
   * @param params.offset - Number of items to skip
   * @param params.orderBy - Sort field (created_at, updated_at, name)
   * @param params.descending - Sort direction (default true)
   * @param params.grouped - If true, return only the latest version per skill name
   * @returns List of SkillInfo objects
   */
  async list(params: SkillListParams = {}): Promise<SkillInfo[]> {
    const queryParams: Record<string, any> = {};
    if (params.limit !== undefined) queryParams.limit = params.limit;
    if (params.offset !== undefined) queryParams.offset = params.offset;
    if (params.orderBy !== undefined) queryParams.order_by = params.orderBy;
    if (params.descending !== undefined) queryParams.descending = params.descending;
    if (params.grouped !== undefined) queryParams.grouped = params.grouped;

    const [response] = await this.requestor.request<SkillInfo[]>(
      "GET",
      "skills",
      Object.keys(queryParams).length > 0 ? queryParams : undefined,
    );

    if (!Array.isArray(response)) {
      throw new TypeError("Expected array response");
    }

    return response;
  }

  /**
   * Lookup a skill by name, ID, or name + version.
   *
   * If `id` is provided, fetches the skill directly by ID via GET /v1/skills/{skill_id}.
   * Otherwise, looks up by `name` (and optional `version`) via POST /v1/skills/lookup.
   *
   * @param params - Skill lookup parameters
   * @returns Skill information
   */
  async get(params: SkillGetParams): Promise<SkillInfo> {
    const { name, id, skillVersion, version } = params;
    const effectiveVersion = skillVersion || version;

    if (id && !name) {
      const [response] = await this.requestor.request<SkillInfo>(
        "GET",
        `skills/${id}`,
      );

      if (typeof response !== "object") {
        throw new TypeError("Expected object response");
      }

      return response;
    } else if (name) {
      const data: Record<string, any> = { name };
      if (effectiveVersion) {
        data.skill_version = effectiveVersion;
      }

      const [response] = await this.requestor.request<SkillInfo>(
        "POST",
        "skills/lookup",
        undefined,
        data,
      );

      if (typeof response !== "object") {
        throw new TypeError("Expected object response");
      }

      return response;
    } else {
      throw new Error("Either `name` or `id` must be provided.");
    }
  }

  /**
   * Create a new skill.
   *
   * Skills can be created from a prompt (with optional JSON schema),
   * from a chat session, or from an uploaded skill zip file.
   *
   * @param params - Skill creation parameters
   * @returns Created skill information
   */
  async create(params: SkillCreateParams): Promise<SkillInfo> {
    const data: Record<string, any> = {};

    if (params.prompt !== undefined) data.prompt = params.prompt;
    if (params.jsonSchema !== undefined) data.json_schema = params.jsonSchema;
    if (params.sessionId !== undefined) data.session_id = params.sessionId;
    if (params.fileId !== undefined) data.file_id = params.fileId;
    if (params.name !== undefined) data.name = params.name;
    if (params.description !== undefined) data.description = params.description;

    const [response] = await this.requestor.request<SkillInfo>(
      "POST",
      "skills/create",
      undefined,
      data,
    );

    if (typeof response !== "object") {
      throw new TypeError("Expected object response");
    }

    return response;
  }

  /**
   * Update an existing skill (creates a new version).
   *
   * @param params - Skill update parameters
   * @returns Updated skill information
   */
  async update(params: SkillUpdateParams): Promise<SkillInfo> {
    const { skillId, ...rest } = params;
    const data: Record<string, any> = {};

    if (rest.fileId !== undefined) data.file_id = rest.fileId;
    if (rest.description !== undefined) data.description = rest.description;

    const [response] = await this.requestor.request<SkillInfo>(
      "POST",
      `skills/${skillId}/update`,
      undefined,
      data,
    );

    if (typeof response !== "object") {
      throw new TypeError("Expected object response");
    }

    return response;
  }

  /**
   * Get a presigned download URL for a skill zip.
   *
   * @param params - Object with skillId
   * @returns Download URL and expiry information
   */
  async download(params: { skillId: string }): Promise<SkillDownloadResponse> {
    const [response] = await this.requestor.request<SkillDownloadResponse>(
      "GET",
      `skills/${params.skillId}/download`,
    );

    if (typeof response !== "object") {
      throw new TypeError("Expected object response");
    }

    return response;
  }

  /**
   * Upload a local skill directory and create a server-side skill.
   *
   * Zips the directory, uploads the archive via the files API, and creates a
   * new skill pointing to it. Returns a referenced `AgentSkill` that can be
   * sent in chat completion or agent execution requests.
   */
  async createFromDirectory(
    params: SkillCreateFromDirectoryParams
  ): Promise<AgentSkill> {
    const { directory, name, description } = params;
    const skillMd = path.join(directory, "SKILL.md");
    if (!fs.existsSync(skillMd)) {
      throw new Error(`SKILL.md not found in ${directory}`);
    }

    const fm = parseSkillFrontmatter(skillMd);
    const skillName = name || fm.name || path.basename(directory);
    const skillDescription = description || fm.description;

    const archiveDir = path.join(os.homedir(), ".vlmrun", "skill_archives");
    fs.mkdirSync(archiveDir, { recursive: true });

    const shortHash = hashDirectory(directory).slice(0, 8);
    const safeName =
      skillName.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_") || "skill";
    const zipPath = path.join(archiveDir, `${safeName}_${shortHash}.zip`);
    fs.writeFileSync(zipPath, zipDirectoryToBuffer(directory));

    const files = new Files({ ...this.client, timeout: 0 });
    const fileResponse = await files.upload({
      filePath: zipPath,
      purpose: "assistants",
    });

    const skillInfo = await this.create({
      fileId: fileResponse.id,
      name: skillName,
      description: skillDescription,
    });

    return new AgentSkill({
      type: "skill_reference",
      skillId: skillInfo.id,
      skillName: skillInfo.name,
    });
  }
}
