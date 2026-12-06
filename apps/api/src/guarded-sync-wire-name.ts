import type { FastifyInstance } from "fastify";
import { HYPERION_SYNC_PROTOCOL, SYNC_PROTOCOL, SYNC_DESCRIPTOR_SCHEMA, SYNC_MAX_PAGE_BYTES,
  isSyncProtocol, parseSyncJson } from "../../../packages/contracts/src/sync-protocol.js";

export const SYNC_PROTOCOL_HEADER = "x-exocortex-sync-protocol";
export function mergeVary(current: string | number | string[] | undefined, value: string): string {
  const values = (Array.isArray(current) ? current.join(",") : String(current ?? "")).split(",").map(part => part.trim()).filter(Boolean);
  if (!values.some(part => part.toLowerCase() === value.toLowerCase())) values.push(value);
  return values.join(", ");
}
const fields = ["server_identity", "root_id", "server_epoch", "policy_version", "binding_version"];
const capabilitySchemas = new Set(["saturn.sync-capabilities.v1", "saturn.small-file-batch-capabilities.v1",
  "saturn.small-execution-job-capabilities.v1", "saturn.small-execution-job-pipeline-capabilities.v1",
  "saturn.small-execution-job-single-request-capabilities.v1"]);
function projectBinding(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (!isSyncProtocol(row.protocol) || row.descriptor_schema !== SYNC_DESCRIPTOR_SCHEMA
    || fields.some(key => typeof row[key] !== "string")) return false;
  row.protocol = HYPERION_SYNC_PROTOCOL;
  return true;
}
/** Response-only transport projection. Stored clocks, cursor MAC inputs,
 * historical receipts and exact-byte request manifests are never rewritten.
 * Installed before child parsers so JSON is projected before gzip. */
export function guardedSyncWireName(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    const selected = request.headers[SYNC_PROTOCOL_HEADER];
    if (selected !== undefined && !isSyncProtocol(selected)) {
      return reply.code(400).header("Cache-Control", "no-store").send({ code: "unsupported_sync_protocol" });
    }
  });
  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("Vary", mergeVary(reply.getHeader("Vary"), "X-Exocortex-Sync-Protocol"));
    reply.header("Cache-Control", "no-store");
    const selected = request.headers[SYNC_PROTOCOL_HEADER] ?? SYNC_PROTOCOL;
    reply.header("X-Exocortex-Sync-Protocol", selected);
    if (selected !== HYPERION_SYNC_PROTOCOL || reply.statusCode >= 400
      || reply.getHeader("content-encoding")
      || !String(reply.getHeader("content-type") ?? "").startsWith("application/json")
      || !(typeof payload === "string" || Buffer.isBuffer(payload))) return payload;
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const parsed = parseSyncJson(bytes);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return payload;
    const row = parsed as Record<string, unknown>;
    const changed = row.schema === undefined && projectBinding(row);
    const nestedChanged = typeof row.schema === "string" && capabilitySchemas.has(row.schema) && projectBinding(row.binding);
    if (!changed && !nestedChanged) return payload;
    const projected = Buffer.from(JSON.stringify(row));
    reply.removeHeader("Content-Length");
    if (projected.length > SYNC_MAX_PAGE_BYTES) {
      reply.code(413);
      return Buffer.from('{"code":"page_limit"}');
    }
    return projected;
  });
}
