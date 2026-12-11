import { isStatefulSetEnabled } from "./k8s-workload-service.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mocks ───────────────────────────────────────────────────────────

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    groupBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockReturnThis(),
  },
}));

vi.mock("../db/schema.js", () => ({
  agentPods: {
    id: "id",
    pool: "pool",
    poolKey: "poolKey",
    instanceIndex: "instanceIndex",
    workspaceId: "workspaceId",
    repoBranch: "repoBranch",
    podName: "podName",
    podId: "podId",
    state: "state",
    activeCount: "activeCount",
    lastUsedAt: "lastUsedAt",
    errorMessage: "errorMessage",
    managedBy: "managedBy",
    statefulSetName: "statefulSetName",
    cachePvcName: "cachePvcName",
    cachePvcState: "cachePvcState",
    createdAt: "createdAt",
    updatedAt: "updatedAt",
  },
  tasks: {
    id: "id",
    repoUrl: "repoUrl",
    state: "state",
    worktreeState: "worktreeState",
    lastPodId: "lastPodId",
    updatedAt: "updatedAt",
  },
  interactiveSessions: {
    id: "id",
    repoUrl: "repoUrl",
    state: "state",
    podId: "podId",
  },
  workspaces: {
    id: "id",
    allowDockerInDocker: "allowDockerInDocker",
  },
}));

vi.mock("./secret-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secret-service.js")>()),
  resolveSecretsForSetup: vi.fn(async () => ({})),
  workspaceRestrictsPodSecrets: vi.fn(async () => false),
}));

// Picking a pod, the row's lifecycle, slots, and count repair are
// agent-pod-pool's (exercised against a real database in
// agent-pod-pool.int.test.ts). Here we check what the repo pool asks of it and
// what it builds around it: the pod spec, admission checks, cleanup, exec.
const podPool = vi.hoisted(() => ({
  pickPod: vi.fn(),
  insertPod: vi.fn(),
  markPodReady: vi.fn(),
  markPodError: vi.fn(),
  getPod: vi.fn(),
  listPods: vi.fn(),
  deletePod: vi.fn(),
  acquireSlot: vi.fn(),
  releaseSlot: vi.fn(),
  idlePods: vi.fn(),
  reconcileActiveCounts: vi.fn(),
}));
vi.mock("./agent-pod-pool.js", () => podPool);

// No shared cache directories unless a test configures one.
const sharedDirs = vi.hoisted(() => ({
  getSharedDirectoriesForRepo: vi.fn(),
  ensureCachePvcForPod: vi.fn(),
}));
vi.mock("./shared-directory-service.js", () => sharedDirs);

const mockRuntimeCreate = vi.fn();
const mockRuntimeExec = vi.fn();
const mockRuntimeStatus = vi.fn();
const mockRuntimeDestroy = vi.fn();
const mockRuntimeStartRun = vi.fn();

vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    create: mockRuntimeCreate,
    exec: mockRuntimeExec,
    status: mockRuntimeStatus,
    destroy: mockRuntimeDestroy,
    startRun: mockRuntimeStartRun,
  }),
}));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (_cmd: string, _args: string[], cb: (err: null, stdout: string, stderr: string) => void) =>
      cb(null, "", ""),
  ),
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
  and: vi.fn(),
  lt: vi.fn(),
  sql: vi.fn(),
  asc: vi.fn(),
}));

vi.mock("../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const workloadManager = vi.hoisted(() => ({
  ensureStatefulSet: vi.fn(),
  waitForPodRunning: vi.fn(),
}));
vi.mock("./k8s-workload-service.js", () => ({
  isStatefulSetEnabled: vi.fn(() => false),
  getWorkloadManager: () => workloadManager,
  K8sWorkloadManager: {
    podNameForOrdinal: (name: string, ordinal: number) => `${name}-${ordinal}`,
  },
}));

import { db } from "../db/client.js";
import { getOrCreateRepoPod, type RepoPod } from "./repo-pool-service.js";

const REPO_URL = "https://github.com/org/repo";

/** An `agent_pods` row in the repo pool. */
function repoPod(overrides: Partial<RepoPod> = {}): RepoPod {
  return {
    id: "pod-1",
    isolationKey: null,
    pool: "repo",
    poolKey: REPO_URL,
    instanceIndex: 0,
    workspaceId: null,
    repoBranch: "main",
    podName: "optio-repo-org-repo-0",
    podId: "k8s-pod-1",
    state: "ready",
    activeCount: 0,
    lastUsedAt: null,
    keepWarmUntil: null,
    errorMessage: null,
    managedBy: "bare-pod",
    statefulSetName: null,
    jobName: null,
    cachePvcName: null,
    cachePvcState: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

/**
 * pickPod finds nothing to share and scales up: it calls the repo pool's
 * create callback for `instanceIndex`, whose row is recorded as "pod-1" and
 * then marked ready. `workspaceLookup` answers the DinD admission query.
 */
function provisionNewPod(opts: { instanceIndex?: number; workspaceLookup?: unknown[] } = {}) {
  podPool.pickPod.mockImplementation((_pool, _key, pickOpts) =>
    pickOpts.create(opts.instanceIndex ?? 0),
  );
  podPool.insertPod.mockImplementation(async (values) =>
    repoPod({ ...values, id: "pod-1", podName: null, podId: null, state: "provisioning" }),
  );
  podPool.markPodReady.mockImplementation(async (id, where) =>
    repoPod({ ...where, id, state: "ready" }),
  );
  if (opts.workspaceLookup !== undefined) {
    (db as any).where.mockResolvedValueOnce(opts.workspaceLookup);
  }
}

beforeEach(() => {
  for (const fn of Object.values(podPool)) fn.mockReset();
});

// ── OPTIO_AGENT_VOLUMES ─────────────────────────────────────────────

const CATALOG = [
  {
    name: "claude-policy",
    volume: { configMap: { name: "claude-code-managed" } },
    mountPath: "/etc/claude-code",
    default: true,
  },
  { name: "tools", volume: { secret: { secretName: "tool-config" } }, mountPath: "/etc/tools" },
];

describe("getOrCreateRepoPod — agent volumes (OPTIO_AGENT_VOLUMES)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (db as any).where.mockReset().mockReturnThis();
    sharedDirs.getSharedDirectoriesForRepo.mockResolvedValue([]);
    vi.stubEnv("OPTIO_AGENT_VOLUMES", JSON.stringify(CATALOG));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(isStatefulSetEnabled).mockReturnValue(false);
  });

  const names = (spec: { extraVolumeMounts?: { name: string; mountPath: string }[] }) =>
    (spec.extraVolumeMounts ?? []).map((m) => `${m.name}:${m.mountPath}`);

  it("mounts nothing extra without a catalog", async () => {
    vi.stubEnv("OPTIO_AGENT_VOLUMES", "");
    provisionNewPod();
    mockRuntimeCreate.mockResolvedValueOnce({ id: "k8s-id", name: "optio-repo-abc" });

    await getOrCreateRepoPod(REPO_URL, "main", {}, undefined, { volumes: [{ name: "tools" }] });
    const spec = mockRuntimeCreate.mock.calls[0][0];
    expect(spec.extraVolumes).toBeUndefined();
    expect(spec.extraVolumeMounts).toBeUndefined();
  });

  it("mounts the defaults and the work's picks in a bare repo pod, after its cache mounts", async () => {
    sharedDirs.getSharedDirectoriesForRepo.mockResolvedValue([{ id: "dir-1" }]);
    sharedDirs.ensureCachePvcForPod.mockResolvedValue({
      pvcName: "optio-cache-abc",
      volumeMounts: [{ mountPath: "/home/agent/.npm", subPath: "npm" }],
    });
    provisionNewPod();
    mockRuntimeCreate.mockResolvedValueOnce({ id: "k8s-id", name: "optio-repo-abc" });

    await getOrCreateRepoPod(REPO_URL, "main", {}, undefined, {
      volumes: [{ name: "tools", mountPath: "/srv/tools" }],
    });
    const spec = mockRuntimeCreate.mock.calls[0][0];
    expect(names(spec)).toEqual([
      "optio-cache:/home/agent/.npm",
      "claude-policy:/etc/claude-code",
      "tools:/srv/tools",
    ]);
    expect(spec.extraVolumes.map((v: { raw: { name: string } }) => v.raw.name)).toEqual([
      "optio-cache",
      "claude-policy",
      "tools",
    ]);
  });

  it("mounts only the defaults for work that picks none (a PR review's pod)", async () => {
    provisionNewPod();
    mockRuntimeCreate.mockResolvedValueOnce({ id: "k8s-id", name: "optio-repo-abc" });

    await getOrCreateRepoPod(REPO_URL, "main", {}, undefined, { isolationPurpose: "review" });
    expect(names(mockRuntimeCreate.mock.calls[0][0])).toEqual(["claude-policy:/etc/claude-code"]);
  });

  it("mounts them in the repository StatefulSet's pods", async () => {
    vi.mocked(isStatefulSetEnabled).mockReturnValue(true);
    provisionNewPod();
    workloadManager.ensureStatefulSet.mockResolvedValue({ replicas: 1 });

    await getOrCreateRepoPod(REPO_URL, "main", {}, undefined, {
      volumes: [{ name: "tools" }],
    }).catch(() => undefined);
    const { spec } = workloadManager.ensureStatefulSet.mock.calls[0][0];
    expect(names(spec)).toEqual(["claude-policy:/etc/claude-code", "tools:/etc/tools"]);
  });
});
