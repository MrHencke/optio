import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// agent.image.presetTag: the preset images' tag, apart from the agent image's own, so the
// agent image can be one of your own (with its own tags) while presets stay upstream's.

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/cli/package.json", import.meta.url));
const { parse } = require("yaml");

const helmAvailable = spawnSync("helm", ["version", "--short"]).status === 0;
describe("agent image tags", { skip: !helmAvailable }, () => {
  const config = (...extra) => {
    const result = spawnSync(
      "helm",
      [
        "template",
        "optio",
        join(root, "helm/optio"),
        "--kube-version",
        "1.33.0",
        "--set",
        "publicUrl=https://optio.example.com",
        "--set",
        `encryption.key=${"a".repeat(64)}`,
        "--set",
        "postgresql.auth.password=render-only",
        "--set",
        "redis.auth.password=render-only",
        ...extra,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout
      .split(/^---\s*$/m)
      .map((text) => parse(text))
      .find((o) => o?.kind === "Secret" && o.metadata.name === "optio-config").stringData;
  };

  it("uses the agent image tag for the presets by default", () => {
    const env = config("--set", "agent.image.tag=1.2.3");
    assert.equal(env.OPTIO_AGENT_IMAGE, "ghcr.io/jonwiggins/optio-agent-base:1.2.3");
    assert.equal(env.OPTIO_AGENT_IMAGE_TAG, "1.2.3");
  });

  it("gives the presets their own tag when presetTag is set", () => {
    const env = config(
      "--set",
      "agent.image.repository=registry.example.com/agent-dotnet",
      "--set",
      "agent.image.tag=20261211-01",
      "--set",
      "agent.image.presetTag=1.2.3",
    );
    assert.equal(env.OPTIO_AGENT_IMAGE, "registry.example.com/agent-dotnet:20261211-01");
    assert.equal(env.OPTIO_AGENT_IMAGE_PREFIX, "ghcr.io/jonwiggins/optio-agent-");
    assert.equal(env.OPTIO_AGENT_IMAGE_TAG, "1.2.3");
  });
});
