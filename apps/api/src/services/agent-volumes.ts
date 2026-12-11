/**
 * Agent volumes: Kubernetes volumes the operator declares for agent pods
 * (chart `agent.volumes` → `OPTIO_AGENT_VOLUMES`, a JSON array), so an agent
 * can read, say, Claude Code's managed policy from a ConfigMap at
 * /etc/claude-code, a CA bundle or tool config from a Secret, or a shared
 * cache. An entry marked `default` is mounted in every agent pod Optio makes;
 * any other only in the pods of work that picks it by name
 * (`settings.volumes`, the Work manifest's `environment.volumes`).
 *
 * The catalog is the operator's, and work only picks from it: work is written
 * by any workspace member, and a pod volume can read every Secret, ConfigMap
 * and claim in Optio's namespace (the API's own Secret among them). Work may
 * move a picked volume (`mountPath`) or make it read-only, never writable.
 *
 * Every agent pod spec builder (repo pods as bare pods or StatefulSets, Job
 * and session pods as bare pods or Jobs, persistent agent pods) adds the
 * volumes with `withAgentVolumes`; the work's picks and the entries they
 * resolve to are part of the pod's isolation key (`agentVolumesProfile`), so
 * work with other volumes never shares a pod, and a catalog change rolls
 * the pods it touches. Kubernetes only: other runtimes mount nothing, and
 * work can't pick a volume there.
 */
import { createHash } from "node:crypto";
import { stableStringify, type ContainerSpec, type WorkVolume } from "@optio/shared";
import type { RefinementCtx } from "zod";
import { parseJsonEnv } from "./agent-node-placement.js";
import { logger } from "../logger.js";

/** One entry of the catalog, as the API uses it. */
export interface AgentVolume {
  /** The volume's name in the pod (a DNS-1123 label); what work picks it by. */
  name: string;
  /** The Kubernetes volume source: one key (`configMap`, `secret`, `csi`, …) and its object. */
  source: Record<string, unknown>;
  mountPath: string;
  subPath?: string;
  readOnly: boolean;
  /** Mounted in every agent pod, picked or not. */
  default: boolean;
}

const ENV = "OPTIO_AGENT_VOLUMES";
const ENTRY_KEYS = new Set(["name", "volume", "mountPath", "subPath", "readOnly", "default"]);
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * Names Optio's own pod specs give volumes: the home and workspace claims,
 * the shared-directory cache (`optio-cache`), the secret proxy's
 * `envoy-*`, and the numbered `vol-N` / `tmpfs-N` (claims, Docker-in-Docker).
 */
const RESERVED_NAMES = new Set(["home", "workspace"]);
const RESERVED_NAME_PATTERNS = [/^optio-/, /^envoy-/, /^vol-\d+$/, /^tmpfs-\d+$/];

/**
 * Paths Optio mounts or runs from in the agent container: the home and
 * workspace volumes, its scripts, Docker-in-Docker's storage and the secret
 * proxy's CA. A volume may sit on none of them, above one, or inside one.
 */
const RESERVED_MOUNT_PATHS: readonly string[] = [
  "/home/agent",
  "/workspace",
  "/opt/optio",
  "/var/lib/docker",
  "/usr/local/share/ca-certificates/optio-envoy-ca.crt",
];

/** Why `path` can't be a volume's mount path, or null when it can. */
export function mountPathProblem(path: unknown): string | null {
  if (typeof path !== "string" || !path.startsWith("/")) return "must be an absolute path";
  if (path.length > 1024) return "is longer than 1024 characters";
  const segments = path.split("/").slice(1);
  if (path !== "/" && segments.some((s) => s === "" || s === "." || s === "..")) {
    return "must be a plain path (no empty, `.` or `..` parts, no trailing slash)";
  }
  const taken = RESERVED_MOUNT_PATHS.find(
    (r) => r === path || r.startsWith(path === "/" ? "/" : `${path}/`) || path.startsWith(`${r}/`),
  );
  return taken ? `overlaps ${taken}, which Optio mounts itself` : null;
}

function nameProblem(name: unknown): string | null {
  if (typeof name !== "string" || name.length > 63 || !DNS_LABEL.test(name)) {
    return "must be a DNS-1123 label (lowercase letters, digits and '-', at most 63 characters)";
  }
  if (RESERVED_NAMES.has(name) || RESERVED_NAME_PATTERNS.some((p) => p.test(name))) {
    return "is one Optio uses for its own volumes";
  }
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(raw: unknown, at: string): AgentVolume {
  if (!isObject(raw)) throw new Error(`${at} must be an object`);
  const unknown = Object.keys(raw).filter((k) => !ENTRY_KEYS.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `${at} has unknown field(s) ${unknown.join(", ")} (expected ${[...ENTRY_KEYS].join(", ")})`,
    );
  }
  const where = `${at} (${String(raw.name)})`;
  const badName = nameProblem(raw.name);
  if (badName) throw new Error(`${where}: name ${badName}`);

  const source = raw.volume;
  if (
    !isObject(source) ||
    Object.keys(source).length !== 1 ||
    !isObject(Object.values(source)[0])
  ) {
    throw new Error(
      `${where}: volume must hold exactly one volume source, e.g. { configMap: { name: ... } }`,
    );
  }
  const type = Object.keys(source)[0];
  if (type === "hostPath") {
    throw new Error(`${where}: hostPath volumes aren't allowed in agent pods`);
  }

  const badPath = mountPathProblem(raw.mountPath);
  if (badPath) throw new Error(`${where}: mountPath ${badPath}`);
  if (raw.subPath !== undefined) {
    const sub = raw.subPath;
    if (
      typeof sub !== "string" ||
      sub === "" ||
      sub.startsWith("/") ||
      sub.split("/").includes("..")
    ) {
      throw new Error(`${where}: subPath must be a relative path inside the volume`);
    }
  }
  for (const flag of ["readOnly", "default"] as const) {
    if (raw[flag] !== undefined && typeof raw[flag] !== "boolean") {
      throw new Error(`${where}: ${flag} must be true or false`);
    }
  }
  return {
    name: raw.name as string,
    source: { [type]: source[type] },
    mountPath: raw.mountPath as string,
    ...(raw.subPath !== undefined ? { subPath: raw.subPath as string } : {}),
    // Read-only unless the operator says otherwise.
    readOnly: raw.readOnly !== false,
    default: raw.default === true,
  };
}

/**
 * The catalog from `OPTIO_AGENT_VOLUMES`. Throws on anything Optio would
 * otherwise discover only when a pod fails to start: malformed JSON, an
 * entry that isn't a volume, two entries with one name or one mount path,
 * a name or path Optio uses itself, or a hostPath volume.
 */
export function parseAgentVolumes(raw: string | undefined): AgentVolume[] {
  const value = parseJsonEnv(ENV, raw?.trim() || undefined);
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${ENV} must be a JSON array of volumes (chart agent.volumes)`);
  }
  const volumes = value.map((entry, i) => parseEntry(entry, `${ENV}[${i}]`));
  const names = new Set<string>();
  const paths = new Map<string, string>();
  for (const v of volumes) {
    if (names.has(v.name)) throw new Error(`${ENV}: two volumes are named "${v.name}"`);
    names.add(v.name);
    const other = paths.get(v.mountPath);
    if (other) {
      throw new Error(`${ENV}: volumes "${other}" and "${v.name}" both mount at ${v.mountPath}`);
    }
    paths.set(v.mountPath, v.name);
  }
  return volumes;
}

let cached: { raw: string | undefined; volumes: AgentVolume[] } | null = null;

/** The deployment's agent volume catalog (parsed once per value of the variable). */
export function agentVolumeCatalog(): AgentVolume[] {
  const raw = process.env[ENV];
  if (!cached || cached.raw !== raw) cached = { raw, volumes: parseAgentVolumes(raw) };
  return cached.volumes;
}

function kubernetesRuntime(): boolean {
  return process.env.OPTIO_RUNTIME === "kubernetes";
}

/**
 * Startup check: a catalog Optio can't use stops the API with the reason,
 * instead of failing pods later. A catalog under a runtime that isn't
 * Kubernetes is only warned about: nothing mounts there.
 */
export function checkAgentVolumes(): void {
  const volumes = agentVolumeCatalog();
  if (volumes.length === 0) return;
  if (!kubernetesRuntime()) {
    logger.warn(
      { volumes: volumes.map((v) => v.name), runtime: process.env.OPTIO_RUNTIME ?? "docker" },
      `${ENV} is set, but agent volumes are mounted only by the Kubernetes runtime`,
    );
    return;
  }
  logger.info(
    { volumes: volumes.map((v) => ({ name: v.name, mountPath: v.mountPath, default: v.default })) },
    "Agent volume catalog loaded",
  );
}

/**
 * Why work can't pick these volumes, or null when it can: a name not in the
 * catalog, a name picked twice, a mount path Optio reserves, two volumes on
 * one path (the catalog's defaults included), or a runtime that mounts none.
 */
export function workVolumesRefusal(
  picked: readonly WorkVolume[] | null | undefined,
): string | null {
  if (!picked?.length) return null;
  if (!kubernetesRuntime()) {
    return "Agent volumes need the Kubernetes runtime (OPTIO_RUNTIME=kubernetes)";
  }
  const catalog = new Map(agentVolumeCatalog().map((v) => [v.name, v]));
  const seen = new Set<string>();
  for (const pick of picked) {
    const name = pick.name?.trim();
    if (!name || !catalog.has(name)) {
      return `Agent volume "${name ?? ""}" isn't available in this deployment`;
    }
    if (seen.has(name)) return `Agent volume "${name}" is picked twice`;
    seen.add(name);
    if (pick.mountPath !== undefined && pick.mountPath.trim() !== "") {
      const bad = mountPathProblem(pick.mountPath.trim());
      if (bad) return `Agent volume "${name}": mountPath ${bad}`;
    }
  }
  const { clashes } = resolve(picked);
  return clashes[0] ?? null;
}

/** A zod `superRefine` that refuses picks `workVolumesRefusal` refuses (the manifest's `environment.volumes`). */
export function refineAgentVolumes(
  value: readonly WorkVolume[] | undefined,
  ctx: RefinementCtx,
): void {
  const refusal = workVolumesRefusal(value);
  if (refusal) ctx.addIssue({ code: "custom", message: refusal });
}

/**
 * The volumes a pod mounts for these picks: every default entry and every
 * picked one, a pick's mountPath and readOnly applied (readOnly only ever
 * tightens). A pick the catalog no longer has is skipped, like an override
 * naming something since deleted; so is a volume whose path another already
 * took (`clashes` says which).
 */
function resolve(picked: readonly WorkVolume[] | null | undefined): {
  volumes: AgentVolume[];
  skipped: string[];
  clashes: string[];
} {
  const picks = new Map((picked ?? []).map((p) => [p.name?.trim(), p]));
  const catalog = agentVolumeCatalog();
  const known = new Set(catalog.map((v) => v.name));
  const volumes: AgentVolume[] = [];
  const clashes: string[] = [];
  const byPath = new Map<string, string>();
  for (const entry of catalog) {
    const pick = picks.get(entry.name);
    if (!entry.default && !pick) continue;
    const mountPath = pick?.mountPath?.trim() || entry.mountPath;
    const other = byPath.get(mountPath);
    if (other) {
      clashes.push(`Agent volumes "${other}" and "${entry.name}" both mount at ${mountPath}`);
      continue;
    }
    byPath.set(mountPath, entry.name);
    volumes.push({ ...entry, mountPath, readOnly: entry.readOnly || pick?.readOnly === true });
  }
  const skipped = [...picks.keys()].filter((n): n is string => !!n && !known.has(n));
  return { volumes, skipped, clashes };
}

/** The volumes a pod with these picks mounts (the catalog's defaults included). */
export function resolveAgentVolumes(picked?: readonly WorkVolume[] | null): AgentVolume[] {
  return resolve(picked).volumes;
}

/**
 * What the volumes add to a pod's isolation key: a digest of every volume
 * the pod would mount, as resolved — so pods of work with other volumes
 * aren't shared, and a catalog change to one of them makes new pods. Null
 * when the pod mounts none, which leaves the key as it always was.
 */
export function agentVolumesProfile(picked?: readonly WorkVolume[] | null): string | null {
  const volumes = resolveAgentVolumes(picked);
  if (volumes.length === 0) return null;
  return createHash("sha256").update(stableStringify(volumes)).digest("hex").slice(0, 32);
}

/** The volumes picked in a piece of work's stored settings (`settings.volumes`). */
export function pickedVolumes(settings: unknown): WorkVolume[] | null {
  if (!isObject(settings) || !Array.isArray(settings.volumes)) return null;
  return settings.volumes as WorkVolume[];
}

/**
 * `spec` with the agent volumes added after its own (the home and workspace
 * claims, the cache, the secret proxy's), which stay as they are.
 */
export function withAgentVolumes(
  spec: ContainerSpec,
  picked?: readonly WorkVolume[] | null,
): ContainerSpec {
  const { volumes, skipped, clashes } = resolve(picked);
  if (skipped.length > 0 || clashes.length > 0) {
    logger.warn(
      { pod: spec.name, skipped, clashes },
      "Some agent volumes the work picked aren't mounted (the catalog changed since it was saved)",
    );
  }
  if (volumes.length === 0) return spec;
  return {
    ...spec,
    extraVolumes: [
      ...(spec.extraVolumes ?? []),
      ...volumes.map((v) => ({ raw: { name: v.name, ...v.source } })),
    ],
    extraVolumeMounts: [
      ...(spec.extraVolumeMounts ?? []),
      ...volumes.map((v) => ({
        name: v.name,
        mountPath: v.mountPath,
        readOnly: v.readOnly,
        ...(v.subPath ? { subPath: v.subPath } : {}),
      })),
    ],
  };
}
