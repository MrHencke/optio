import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerSpec } from "@optio/shared";

vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  agentVolumeCatalog,
  agentVolumesProfile,
  checkAgentVolumes,
  mountPathProblem,
  parseAgentVolumes,
  resolveAgentVolumes,
  withAgentVolumes,
  workVolumesRefusal,
} from "./agent-volumes.js";
import { podIsolationKey, workCredentialProfile } from "./pod-isolation.js";

const POLICY = {
  name: "claude-policy",
  volume: { configMap: { name: "claude-code-managed" } },
  mountPath: "/etc/claude-code",
  default: true,
};
const TOOLS = {
  name: "tools",
  volume: { secret: { secretName: "tool-config" } },
  mountPath: "/etc/tools",
};
const CACHE = {
  name: "cache",
  volume: { persistentVolumeClaim: { claimName: "shared-cache" } },
  mountPath: "/cache",
  readOnly: false,
};

const json = (value: unknown) => JSON.stringify(value);

function useCatalog(entries: unknown[], runtime = "kubernetes") {
  vi.stubEnv("OPTIO_AGENT_VOLUMES", json(entries));
  vi.stubEnv("OPTIO_RUNTIME", runtime);
}

afterEach(() => vi.unstubAllEnvs());

describe("parseAgentVolumes", () => {
  it("is empty when unset or blank", () => {
    expect(parseAgentVolumes(undefined)).toEqual([]);
    expect(parseAgentVolumes("")).toEqual([]);
    expect(parseAgentVolumes("  ")).toEqual([]);
    expect(parseAgentVolumes("[]")).toEqual([]);
    expect(parseAgentVolumes("null")).toEqual([]);
  });

  it("reads entries, read-only and not default unless they say otherwise", () => {
    expect(parseAgentVolumes(json([POLICY, TOOLS, { ...CACHE, subPath: "npm" }]))).toEqual([
      {
        name: "claude-policy",
        source: { configMap: { name: "claude-code-managed" } },
        mountPath: "/etc/claude-code",
        readOnly: true,
        default: true,
      },
      {
        name: "tools",
        source: { secret: { secretName: "tool-config" } },
        mountPath: "/etc/tools",
        readOnly: true,
        default: false,
      },
      {
        name: "cache",
        source: { persistentVolumeClaim: { claimName: "shared-cache" } },
        mountPath: "/cache",
        subPath: "npm",
        readOnly: false,
        default: false,
      },
    ]);
  });

  it.each([
    ["malformed JSON", "[{", /Invalid JSON in OPTIO_AGENT_VOLUMES/],
    ["not an array", json({ name: "x" }), /must be a JSON array/],
    ["an entry that isn't an object", json(["x"]), /\[0\] must be an object/],
    ["an unknown field", json([{ ...TOOLS, mountpath: "/x" }]), /unknown field\(s\) mountpath/],
    ["a missing name", json([{ ...TOOLS, name: undefined }]), /name must be a DNS-1123 label/],
    ["a name that isn't a DNS label", json([{ ...TOOLS, name: "Tools_1" }]), /DNS-1123/],
    ["Optio's home volume's name", json([{ ...TOOLS, name: "home" }]), /Optio uses for its own/],
    ["Optio's workspace volume's name", json([{ ...TOOLS, name: "workspace" }]), /Optio uses for/],
    ["the cache volume's name", json([{ ...TOOLS, name: "optio-cache" }]), /Optio uses for/],
    ["a secret proxy volume's name", json([{ ...TOOLS, name: "envoy-ca" }]), /Optio uses for/],
    ["a numbered claim's name", json([{ ...TOOLS, name: "vol-0" }]), /Optio uses for/],
    ["a tmpfs volume's name", json([{ ...TOOLS, name: "tmpfs-1" }]), /Optio uses for/],
    ["no volume source", json([{ ...TOOLS, volume: {} }]), /exactly one volume source/],
    [
      "two volume sources",
      json([{ ...TOOLS, volume: { secret: { secretName: "a" }, emptyDir: {} } }]),
      /exactly one volume source/,
    ],
    ["a source that isn't an object", json([{ ...TOOLS, volume: { emptyDir: 1 } }]), /exactly/],
    [
      "a hostPath volume",
      json([{ ...TOOLS, volume: { hostPath: { path: "/var/run/docker.sock" } } }]),
      /hostPath volumes aren't allowed/,
    ],
    ["a relative mountPath", json([{ ...TOOLS, mountPath: "etc/tools" }]), /absolute path/],
    ["a mountPath with ..", json([{ ...TOOLS, mountPath: "/etc/../home" }]), /plain path/],
    ["a trailing slash", json([{ ...TOOLS, mountPath: "/etc/tools/" }]), /plain path/],
    ["the agent's home", json([{ ...TOOLS, mountPath: "/home/agent" }]), /overlaps \/home\/agent/],
    ["inside the agent's home", json([{ ...TOOLS, mountPath: "/home/agent/.claude" }]), /overlaps/],
    ["above the workspace", json([{ ...TOOLS, mountPath: "/" }]), /overlaps/],
    ["the workspace", json([{ ...TOOLS, mountPath: "/workspace/x" }]), /overlaps \/workspace/],
    ["Optio's scripts", json([{ ...TOOLS, mountPath: "/opt/optio" }]), /overlaps \/opt\/optio/],
    ["Docker-in-Docker's storage", json([{ ...TOOLS, mountPath: "/var/lib" }]), /overlaps/],
    ["an absolute subPath", json([{ ...TOOLS, subPath: "/etc" }]), /subPath must be a relative/],
    ["a subPath with ..", json([{ ...TOOLS, subPath: "a/../.." }]), /subPath must be a relative/],
    ["a readOnly that isn't a boolean", json([{ ...TOOLS, readOnly: "yes" }]), /readOnly must be/],
    ["a default that isn't a boolean", json([{ ...TOOLS, default: 1 }]), /default must be/],
    ["two entries with one name", json([TOOLS, { ...CACHE, name: "tools" }]), /two volumes/],
    [
      "two entries on one path",
      json([TOOLS, { ...CACHE, mountPath: "/etc/tools" }]),
      /"tools" and "cache" both mount at \/etc\/tools/,
    ],
  ])("refuses %s", (_what, raw, message) => {
    expect(() => parseAgentVolumes(raw)).toThrow(message);
  });

  it("names the entry that is wrong", () => {
    expect(() => parseAgentVolumes(json([POLICY, { ...TOOLS, mountPath: "x" }]))).toThrow(
      "OPTIO_AGENT_VOLUMES[1] (tools): mountPath must be an absolute path",
    );
  });
});

describe("checkAgentVolumes (startup)", () => {
  it("stops the API on a catalog it can't use", () => {
    vi.stubEnv("OPTIO_AGENT_VOLUMES", "{oops");
    expect(() => checkAgentVolumes()).toThrow(/OPTIO_AGENT_VOLUMES/);
  });

  it("starts with a good catalog, or none, under any runtime", () => {
    expect(() => checkAgentVolumes()).not.toThrow();
    useCatalog([POLICY]);
    expect(() => checkAgentVolumes()).not.toThrow();
    useCatalog([POLICY], "docker");
    expect(() => checkAgentVolumes()).not.toThrow();
  });

  it("reads the variable again when it changes", () => {
    useCatalog([POLICY]);
    expect(agentVolumeCatalog().map((v) => v.name)).toEqual(["claude-policy"]);
    useCatalog([TOOLS]);
    expect(agentVolumeCatalog().map((v) => v.name)).toEqual(["tools"]);
  });
});

describe("mountPathProblem", () => {
  it("allows paths beside Optio's own", () => {
    expect(mountPathProblem("/etc/claude-code")).toBeNull();
    expect(mountPathProblem("/home/agentx")).toBeNull();
    expect(mountPathProblem("/usr/local/share/ca-certificates/corp.crt")).toBeNull();
  });
});

describe("workVolumesRefusal", () => {
  beforeEach(() => useCatalog([POLICY, TOOLS, CACHE]));

  it("accepts no picks, and picks from the catalog", () => {
    expect(workVolumesRefusal(undefined)).toBeNull();
    expect(workVolumesRefusal([])).toBeNull();
    expect(workVolumesRefusal([{ name: "tools" }, { name: "cache", readOnly: true }])).toBeNull();
    expect(workVolumesRefusal([{ name: "tools", mountPath: "/srv/tools" }])).toBeNull();
    // A default may be picked too (to move it or make it read-only).
    expect(workVolumesRefusal([{ name: "claude-policy", readOnly: true }])).toBeNull();
  });

  it("refuses a name the catalog doesn't have", () => {
    expect(workVolumesRefusal([{ name: "api-secrets" }])).toBe(
      'Agent volume "api-secrets" isn\'t available in this deployment',
    );
  });

  it("refuses a name picked twice", () => {
    expect(workVolumesRefusal([{ name: "tools" }, { name: "tools" }])).toBe(
      'Agent volume "tools" is picked twice',
    );
  });

  it("refuses a mountPath Optio reserves", () => {
    expect(workVolumesRefusal([{ name: "tools", mountPath: "/home/agent/.claude" }])).toBe(
      'Agent volume "tools": mountPath overlaps /home/agent, which Optio mounts itself',
    );
    expect(workVolumesRefusal([{ name: "tools", mountPath: "relative" }])).toMatch(/absolute/);
  });

  it("refuses moving a volume onto another's path, a default's included", () => {
    expect(workVolumesRefusal([{ name: "tools", mountPath: "/etc/claude-code" }])).toBe(
      'Agent volumes "claude-policy" and "tools" both mount at /etc/claude-code',
    );
  });

  it("refuses every pick when the runtime mounts no volumes", () => {
    useCatalog([TOOLS], "docker");
    expect(workVolumesRefusal([{ name: "tools" }])).toMatch(/need the Kubernetes runtime/);
    expect(workVolumesRefusal([])).toBeNull();
  });
});

describe("resolveAgentVolumes", () => {
  beforeEach(() => useCatalog([POLICY, TOOLS, CACHE]));

  it("mounts the defaults without any pick", () => {
    expect(resolveAgentVolumes().map((v) => v.name)).toEqual(["claude-policy"]);
  });

  it("adds the picks, moved where the work says", () => {
    const volumes = resolveAgentVolumes([{ name: "tools", mountPath: "/srv/tools" }]);
    expect(volumes.map((v) => [v.name, v.mountPath])).toEqual([
      ["claude-policy", "/etc/claude-code"],
      ["tools", "/srv/tools"],
    ]);
  });

  it("lets work make a volume read-only, never writable", () => {
    const [cache] = resolveAgentVolumes([{ name: "cache", readOnly: true }]).filter(
      (v) => v.name === "cache",
    );
    expect(cache.readOnly).toBe(true);
    const [tools] = resolveAgentVolumes([{ name: "tools", readOnly: false }]).filter(
      (v) => v.name === "tools",
    );
    expect(tools.readOnly).toBe(true);
  });

  it("skips a pick the catalog no longer has", () => {
    expect(resolveAgentVolumes([{ name: "gone" }]).map((v) => v.name)).toEqual(["claude-policy"]);
  });
});

describe("withAgentVolumes", () => {
  const base: ContainerSpec = {
    name: "pod",
    image: "agent",
    command: ["sleep"],
    env: {},
    workDir: "/workspace",
    labels: {},
    extraVolumes: [{ raw: { name: "optio-cache", persistentVolumeClaim: { claimName: "c" } } }],
    extraVolumeMounts: [{ name: "optio-cache", mountPath: "/home/agent/.npm", subPath: "npm" }],
  };

  it("leaves a spec alone when nothing is mounted", () => {
    expect(withAgentVolumes(base, [])).toBe(base);
  });

  it("adds the volumes after the spec's own, which stay", () => {
    useCatalog([POLICY, { ...CACHE, subPath: "pnpm" }]);
    const spec = withAgentVolumes(base, [{ name: "cache" }]);
    expect(spec.extraVolumes).toEqual([
      ...base.extraVolumes!,
      { raw: { name: "claude-policy", configMap: { name: "claude-code-managed" } } },
      { raw: { name: "cache", persistentVolumeClaim: { claimName: "shared-cache" } } },
    ]);
    expect(spec.extraVolumeMounts).toEqual([
      ...base.extraVolumeMounts!,
      { name: "claude-policy", mountPath: "/etc/claude-code", readOnly: true },
      { name: "cache", mountPath: "/cache", readOnly: false, subPath: "pnpm" },
    ]);
    // The caller's spec is not changed.
    expect(base.extraVolumes).toHaveLength(1);
  });
});

describe("pod isolation", () => {
  const work = { settings: { volumes: [{ name: "tools" }] }, podSecrets: null, agentOptions: null };
  const key = (w: Parameters<typeof workCredentialProfile>[0]) =>
    podIsolationKey({ workspaceId: "ws", credentialProfile: workCredentialProfile(w) });

  it("keeps the profile it always had when the pod mounts no volume", () => {
    expect(agentVolumesProfile()).toBeNull();
    expect(workCredentialProfile({ settings: null })).toEqual([null, null, null]);
  });

  it("gives work with other volumes another pod", () => {
    useCatalog([TOOLS, CACHE]);
    expect(key(work)).not.toBe(key({ ...work, settings: { volumes: [{ name: "cache" }] } }));
    expect(key(work)).not.toBe(
      key({ ...work, settings: { volumes: [{ name: "tools", mountPath: "/srv" }] } }),
    );
    expect(key(work)).toBe(key({ ...work }));
  });

  it("makes new pods when the operator changes a volume the pod mounts", () => {
    useCatalog([TOOLS]);
    const before = key(work);
    useCatalog([{ ...TOOLS, volume: { secret: { secretName: "tool-config-v2" } } }]);
    expect(key(work)).not.toBe(before);
  });

  it("keeps the pods when an entry they don't mount changes", () => {
    useCatalog([TOOLS, CACHE]);
    const before = key(work);
    useCatalog([TOOLS, { ...CACHE, mountPath: "/other-cache" }]);
    expect(key(work)).toBe(before);
  });

  it("puts a new default in every work pod's key", () => {
    useCatalog([TOOLS]);
    const plain = { settings: null };
    const before = key(plain);
    useCatalog([TOOLS, POLICY]);
    expect(key(plain)).not.toBe(before);
    expect(agentVolumesProfile()).not.toBeNull();
  });
});
