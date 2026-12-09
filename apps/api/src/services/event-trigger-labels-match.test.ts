/**
 * `labelsMatch` on the GitHub, GitLab, Linear and Jira triggers: `any` (the
 * default) passes a subject carrying one of the labels, `all` only one
 * carrying every one; under `all` a `labeled` event fires when the label it
 * adds completes the set.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: {} }));
vi.mock("./trigger-dispatch.js", () => ({ fireTrigger: vi.fn() }));

import {
  labelsMatch,
  matchGitHubTrigger,
  matchGitLabTrigger,
  matchJiraTrigger,
  matchLinearTrigger,
  normalizeGitHubEvent,
  normalizeGitLabEvent,
  normalizeJiraEvent,
  normalizeLinearEvent,
} from "./event-trigger-service.js";
import { validateTriggerConfig } from "./trigger-service.js";

describe("labelsMatch", () => {
  it("any (the default) wants one of the labels, all wants every one", () => {
    expect(labelsMatch({ labels: ["product1", "optio"] }, ["optio"])).toBe(true);
    expect(labelsMatch({ labels: ["product1", "optio"], labelsMatch: "any" }, ["bug"])).toBe(false);
    expect(labelsMatch({ labels: ["product1", "optio"], labelsMatch: "all" }, ["optio"])).toBe(
      false,
    );
    expect(
      labelsMatch({ labels: ["product1", "optio"], labelsMatch: "all" }, [
        "Optio",
        "product1",
        "x",
      ]),
    ).toBe(true);
  });

  it("no labels passes everything, in either mode", () => {
    expect(labelsMatch({}, [])).toBe(true);
    expect(labelsMatch({ labels: [], labelsMatch: "all" }, [])).toBe(true);
    expect(labelsMatch({ labels: [""], labelsMatch: "all" }, [])).toBe(true);
  });
});

describe("Linear", () => {
  const issue = {
    id: "i1",
    identifier: "ENG-123",
    title: "Login broken",
    url: "https://linear.app/acme/issue/ENG-123",
    team: { id: "t1", key: "ENG", name: "Engineering" },
    labels: [
      { id: "l-product1", name: "product1" },
      { id: "l-optio", name: "optio" },
    ],
    labelIds: ["l-product1", "l-optio"],
    assignee: { id: "u-me", name: "Me", displayName: "me" },
    assigneeId: "u-me",
  };
  const config = {
    user: "u-me",
    teams: ["ENG"],
    labels: ["product1", "optio"],
    labelsMatch: "all" as const,
  };

  it("assigning yourself an issue that already carries every label fires", () => {
    const ev = normalizeLinearEvent({
      type: "Issue",
      action: "update",
      data: issue,
      updatedFrom: { assigneeId: null },
      actor: { id: "u-me", name: "Me" },
    })!;
    expect(matchLinearTrigger({ ...config, events: ["assigned"] }, ev)).toBe("assigned");
  });

  it("assigning yourself an issue missing one of the labels doesn't", () => {
    const ev = normalizeLinearEvent({
      type: "Issue",
      action: "update",
      data: {
        ...issue,
        labels: [{ id: "l-product1", name: "product1" }],
        labelIds: ["l-product1"],
      },
      updatedFrom: { assigneeId: null },
      actor: { id: "u-me", name: "Me" },
    })!;
    expect(matchLinearTrigger({ ...config, events: ["assigned"] }, ev)).toBeNull();
    // `any` still fires on one of them.
    expect(matchLinearTrigger({ ...config, labelsMatch: "any", events: ["assigned"] }, ev)).toBe(
      "assigned",
    );
  });

  it("records the labels an update added", () => {
    const ev = normalizeLinearEvent({
      type: "Issue",
      action: "update",
      data: issue,
      updatedFrom: { labelIds: ["l-product1"] },
    })!;
    expect(ev.kinds).toEqual(["labeled"]);
    expect(ev.addedLabels).toEqual(["optio"]);
  });

  it("labeled under all: fires when the added label completes the set, not for an unrelated one", () => {
    const completes = normalizeLinearEvent({
      type: "Issue",
      action: "update",
      data: issue,
      updatedFrom: { labelIds: ["l-product1"] },
    })!;
    expect(matchLinearTrigger({ ...config, events: ["labeled"] }, completes)).toBe("labeled");

    const unrelated = normalizeLinearEvent({
      type: "Issue",
      action: "update",
      data: {
        ...issue,
        labels: [...issue.labels, { id: "l-bug", name: "bug" }],
        labelIds: [...issue.labelIds, "l-bug"],
      },
      updatedFrom: { labelIds: issue.labelIds },
    })!;
    expect(unrelated.addedLabels).toEqual(["bug"]);
    expect(matchLinearTrigger({ ...config, events: ["labeled"] }, unrelated)).toBeNull();

    const incomplete = normalizeLinearEvent({
      type: "Issue",
      action: "update",
      data: { ...issue, labels: [{ id: "l-optio", name: "optio" }], labelIds: ["l-optio"] },
      updatedFrom: { labelIds: [] },
    })!;
    expect(matchLinearTrigger({ ...config, events: ["labeled"] }, incomplete)).toBeNull();
  });
});

describe("Jira", () => {
  const ISSUE = {
    id: "10001",
    key: "ENG-42",
    self: "https://acme.atlassian.net/rest/api/2/issue/10001",
    fields: {
      summary: "Login broken",
      status: { name: "To Do" },
      project: { key: "ENG", name: "Engineering" },
      labels: ["bug", "urgent"],
      issuetype: { name: "Bug" },
    },
  };
  const labelUpdate = (from: string, to: string, labels: string[]) =>
    normalizeJiraEvent({
      webhookEvent: "jira:issue_updated",
      issue_event_type_name: "issue_generic",
      user: { accountId: "a1", displayName: "Alice" },
      issue: { ...ISSUE, fields: { ...ISSUE.fields, labels } },
      changelog: { items: [{ field: "labels", fromString: from, toString: to }] },
    })!;

  it("needs every label under all", () => {
    const created = normalizeJiraEvent({
      webhookEvent: "jira:issue_created",
      issue_event_type_name: "issue_created",
      user: { accountId: "a1", displayName: "Alice" },
      issue: ISSUE,
    })!;
    const all = {
      events: ["created" as const],
      labels: ["bug", "urgent"],
      labelsMatch: "all" as const,
    };
    expect(matchJiraTrigger(all, created)).toBe("created");
    expect(matchJiraTrigger({ ...all, labels: ["bug", "docs"] }, created)).toBeNull();
    expect(matchJiraTrigger({ ...all, labels: ["bug", "docs"], labelsMatch: "any" }, created)).toBe(
      "created",
    );
  });

  it("labeled under all: the added label completes the set", () => {
    const completes = labelUpdate("bug", "bug urgent", ["bug", "urgent"]);
    expect(completes.addedLabels).toEqual(["urgent"]);
    const all = {
      events: ["labeled" as const],
      labels: ["bug", "urgent"],
      labelsMatch: "all" as const,
    };
    expect(matchJiraTrigger(all, completes)).toBe("labeled");
    const unrelated = labelUpdate("bug urgent", "bug urgent docs", ["bug", "urgent", "docs"]);
    expect(matchJiraTrigger(all, unrelated)).toBeNull();
  });
});

describe("GitHub", () => {
  const REPO = { full_name: "acme/optio", html_url: "https://github.com/acme/optio" };
  const issue = (labels: string[]) => ({
    number: 7,
    title: "Login broken",
    html_url: "https://github.com/acme/optio/issues/7",
    user: { login: "alice" },
    labels: labels.map((name) => ({ name })),
  });

  it("an issue kind needs every label under all", () => {
    const opened = normalizeGitHubEvent("issues", {
      action: "opened",
      repository: REPO,
      issue: issue(["bug", "optio"]),
    })!;
    const all = {
      events: ["issue_opened" as const],
      labels: ["bug", "optio"],
      labelsMatch: "all" as const,
    };
    expect(matchGitHubTrigger(all, opened)).toBe("issue_opened");
    expect(matchGitHubTrigger({ ...all, labels: ["bug", "docs"] }, opened)).toBeNull();
  });

  it("labeled under all: the added label completes the set", () => {
    const all = {
      events: ["labeled" as const],
      labels: ["bug", "optio"],
      labelsMatch: "all" as const,
    };
    const completes = normalizeGitHubEvent("issues", {
      action: "labeled",
      repository: REPO,
      issue: issue(["bug", "optio"]),
      label: { name: "optio" },
    })!;
    expect(matchGitHubTrigger(all, completes)).toBe("labeled");
    const incomplete = normalizeGitHubEvent("issues", {
      action: "labeled",
      repository: REPO,
      issue: issue(["optio"]),
      label: { name: "optio" },
    })!;
    expect(matchGitHubTrigger(all, incomplete)).toBeNull();
    const unrelated = normalizeGitHubEvent("issues", {
      action: "labeled",
      repository: REPO,
      issue: issue(["bug", "optio", "docs"]),
      label: { name: "docs" },
    })!;
    expect(matchGitHubTrigger(all, unrelated)).toBeNull();
  });
});

describe("GitLab", () => {
  it("an issue kind needs every label under all", () => {
    const opened = normalizeGitLabEvent({
      object_kind: "issue",
      user: { username: "alice" },
      project: { path_with_namespace: "acme/optio", web_url: "https://gitlab.com/acme/optio" },
      object_attributes: {
        iid: 3,
        title: "Login broken",
        url: "https://gitlab.com/acme/optio/-/issues/3",
        action: "open",
      },
      labels: [{ title: "bug" }, { title: "optio" }],
    })!;
    const all = {
      events: ["issue_opened" as const],
      labels: ["bug", "optio"],
      labelsMatch: "all" as const,
    };
    expect(matchGitLabTrigger(all, opened)).toBe("issue_opened");
    expect(matchGitLabTrigger({ ...all, labels: ["bug", "docs"] }, opened)).toBeNull();
  });
});

describe("validateTriggerConfig", () => {
  it("takes any or all on the label-filtering types and refuses anything else", () => {
    expect(validateTriggerConfig("linear", { user: "me", labelsMatch: "all" })).toBeNull();
    expect(validateTriggerConfig("jira", { user: "me", labelsMatch: "any" })).toBeNull();
    expect(validateTriggerConfig("linear", { user: "me", labelsMatch: "both" })).toMatch(
      /linear\.labelsMatch must be one of any, all/,
    );
    expect(validateTriggerConfig("gitlab", { username: "me", labelsMatch: true })).toMatch(
      /gitlab\.labelsMatch/,
    );
  });
});
