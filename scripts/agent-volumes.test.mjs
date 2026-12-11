import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The chart's `agent.volumes` catalog, which reaches the API as OPTIO_AGENT_VOLUMES.

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/cli/package.json", import.meta.url));
const { parse } = require("yaml");
const read = (file) => readFileSync(join(root, file), "utf8");

describe("agent volumes setting", () => {
  it("is an empty catalog in the chart", () => {
    assert.deepEqual(parse(read("helm/optio/values.yaml")).agent.volumes, []);
  });
});

const helmAvailable = spawnSync("helm", ["version", "--short"]).status === 0;
describe("agent volumes rendering", { skip: !helmAvailable }, () => {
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

  it("leaves the environment unchanged by default", () => {
    assert.equal(config().OPTIO_AGENT_VOLUMES, undefined);
  });

  it("passes the catalog to the API as JSON", () => {
    const catalog = [
      {
        name: "claude-policy",
        volume: { configMap: { name: "claude-code-managed" } },
        mountPath: "/etc/claude-code",
        default: true,
      },
      {
        name: "tools",
        volume: { secret: { secretName: "tool-config" } },
        mountPath: "/etc/tools",
        subPath: "tools",
        readOnly: false,
      },
    ];
    const env = config("--set-json", `agent.volumes=${JSON.stringify(catalog)}`);
    assert.deepEqual(JSON.parse(env.OPTIO_AGENT_VOLUMES), catalog);
  });
});
