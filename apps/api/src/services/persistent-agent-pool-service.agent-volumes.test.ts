import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  destroy: vi.fn(),
  status: vi.fn(),
  insertPod: vi.fn(),
  markPodReady: vi.fn(),
  markPodError: vi.fn(),
  deletePod: vi.fn(),
  provisioningAbandoned: vi.fn(),
  waitForProvisioning: vi.fn(),
  podHandle: (pod: { podId: string | null; podName: string }) => ({
    id: pod.podId ?? pod.podName,
    name: pod.podName,
  }),
  where: vi.fn(),
}));
vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: mocks.where,
    delete: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
  },
}));
vi.mock("./container-service.js", () => ({ getRuntime: () => mocks }));
vi.mock("./agent-pod-pool.js", () => mocks);
vi.mock("./repo-pool-service.js", () => ({ resolveImage: () => "optio-agent:latest" }));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("./pod-isolation.js", () => ({
  podIsolationKey: () => "boundary",
  workCredentialProfile: () => null,
}));

import { acquirePodForAgent } from "./persistent-agent-pool-service.js";

describe("persistent agent pod: agent volumes (OPTIO_AGENT_VOLUMES)", () => {
  const agent = (settings: unknown) => ({
    id: "agent-1",
    slug: "agent",
    podLifecycle: "on-demand",
    agentRuntime: "claude-code",
    settings,
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv(
      "OPTIO_AGENT_VOLUMES",
      JSON.stringify([
        {
          name: "claude-policy",
          volume: { configMap: { name: "claude-code-managed" } },
          mountPath: "/etc/claude-code",
          default: true,
        },
        { name: "tools", volume: { secret: { secretName: "t" } }, mountPath: "/etc/tools" },
      ]),
    );
    mocks.insertPod.mockResolvedValue({ id: "pod-1" });
    mocks.create.mockResolvedValue({ id: "runtime-id", name: "agent-pod" });
    mocks.markPodReady.mockResolvedValue({
      id: "pod-1",
      poolKey: "agent-1",
      podName: "agent-pod",
      state: "ready",
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  const names = () =>
    (mocks.create.mock.calls[0][0].extraVolumeMounts ?? []).map(
      (m: { name: string; mountPath: string }) => `${m.name}:${m.mountPath}`,
    );

  it("mounts the defaults for an agent that picks none", async () => {
    mocks.where.mockResolvedValue([agent(null)]);
    await acquirePodForAgent("agent-1");
    expect(names()).toEqual(["claude-policy:/etc/claude-code"]);
  });

  it("mounts the agent's picks from its settings", async () => {
    mocks.where.mockResolvedValue([agent({ volumes: [{ name: "tools", mountPath: "/srv" }] })]);
    await acquirePodForAgent("agent-1");
    expect(names()).toEqual(["claude-policy:/etc/claude-code", "tools:/srv"]);
  });
});
