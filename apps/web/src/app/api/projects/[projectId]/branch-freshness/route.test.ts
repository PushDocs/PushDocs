import { BranchUpdateStrategy } from "@pushdocs/contracts";
import { AccessDeniedError } from "@pushdocs/domain";
import { beforeEach, expect, it, vi } from "vitest";
import { resolvedBranchUpdatePolicy } from "../../../../../../../../tests/fixtures/branch-update-policy";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  target: vi.fn(),
  provider: vi.fn(),
  branches: vi.fn(),
  ancestor: vi.fn(),
  review: vi.fn(),
  update: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/server", () => ({
  requireUser: async () => ({ id: "user" }),
  repository: () => ({
    requireProjectAccess: mocks.access,
    getProjectSyncTarget: mocks.target,
    findOpenChangeRequestByBranch: mocks.review,
    getActiveReviewBranchUpdate: mocks.update,
  }),
}));
vi.mock("@/lib/provider", () => ({ providerForConnection: mocks.provider }));

import { GET } from "./route";

const context = { params: Promise.resolve({ projectId: "project" }) };
const request = (branch = "docs/task") =>
  GET(new Request(`https://cms.test/api?${new URLSearchParams({ branch })}`), context);

beforeEach(() => {
  mocks.review.mockReset();
  mocks.update.mockReset();
  mocks.access.mockResolvedValue({ role: "reader" });
  mocks.target.mockResolvedValue({
    provider_repository_id: "42",
    secret_encrypted: "secret",
    default_branch: "stable",
  });
  mocks.provider.mockResolvedValue({ listBranches: mocks.branches, isAncestor: mocks.ancestor });
  mocks.ancestor.mockResolvedValue(true);
  mocks.branches.mockResolvedValue([
    { name: "docs/task", sha: "live-head" },
    { name: "stable", sha: "base-head" },
    { name: "release", sha: "release-head" },
  ]);
});

it("reads the live SHA for readers without returning credentials or caching it", async () => {
  const response = await request();
  expect(await response.json()).toEqual({
    remoteSha: "live-head",
    defaultBranch: "stable",
    defaultHeadSha: "base-head",
    includesDefaultBranch: true,
    conflictReference: null,
    updateInProgress: false,
  });
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(mocks.access).toHaveBeenCalledWith("user", "project", "project:read");
  expect(mocks.branches).toHaveBeenCalledWith("42");
  expect(mocks.ancestor).toHaveBeenCalledWith("42", "base-head", "live-head");
});

function conflictedReview(strategy = BranchUpdateStrategy.Merge) {
  return {
    id: "review",
    external_id: "42",
    head_sha: "live-head",
    source_branch: "docs/task",
    target_branch: "release",
    details: {
      headSha: "live-head",
      source: { isFork: false },
      readiness: { state: "blocked", reason: "conflict" },
      branchUpdatePolicy: resolvedBranchUpdatePolicy({ strategy, targetSha: "release-head" }),
    },
  };
}

it.each([BranchUpdateStrategy.Merge, BranchUpdateStrategy.Rebase])(
  "offers an unpaused %s conflict against the MR target, preparing rebase only when needed",
  async (strategy) => {
    mocks.review.mockResolvedValue(conflictedReview(strategy));
    const data = await (await request()).json();
    expect(data).toMatchObject({
      conflictReference: "review",
      updateInProgress: false,
    });
    expect(data.conflictUpdate).toEqual(
      strategy === BranchUpdateStrategy.Rebase
        ? { reviewId: "review", expectedHeadSha: "live-head", expectedStrategy: strategy }
        : undefined,
    );
  },
);

it.each(["source-changed", "target-changed", "source-deleted", "target-deleted"])(
  "does not offer a saved MR conflict when its live branches are %s",
  async (change) => {
    mocks.review.mockResolvedValue(conflictedReview(BranchUpdateStrategy.Rebase));
    mocks.branches.mockResolvedValue(
      [
        { name: "docs/task", sha: change === "source-changed" ? "new-head" : "live-head" },
        { name: "stable", sha: "base-head" },
        { name: "release", sha: change === "target-changed" ? "new-target" : "release-head" },
      ].filter(
        (branch) =>
          !(change === "source-deleted" && branch.name === "docs/task") &&
          !(change === "target-deleted" && branch.name === "release"),
      ),
    );
    const data = await (await request()).json();
    expect(data).toMatchObject({ conflictReference: null, updateInProgress: false });
    expect(data.conflictUpdate).toBeUndefined();
  },
);

it.each(["branch-only", "matching-review", "other-target", "closed-review"])(
  "keeps a paused %s update bound to its actual operation",
  async (kind) => {
    const operationId = "00000000-0000-4000-8000-000000000001";
    if (kind !== "closed-review")
      mocks.review.mockResolvedValue({
        id: "review",
        external_id: "42",
        source_branch: "docs/task",
        target_branch: kind === "other-target" ? "release" : "stable",
        details: { source: { isFork: false } },
      });
    mocks.update.mockResolvedValue({
      id: operationId,
      status: "needs_resolution",
      payload: {
        branch: "docs/task",
        sourceBranch: "stable",
        ...(kind === "branch-only"
          ? { branchOnly: true }
          : { reviewId: "review", externalReviewId: "42" }),
      },
    });
    expect(await (await request()).json()).toMatchObject({
      conflictReference:
        kind === "branch-only"
          ? `branch-update:${operationId}`
          : kind === "matching-review"
            ? "review"
            : null,
      updateInProgress: true,
    });
  },
);

it("does not expose conflict editing for a fork or start another update while one is running", async () => {
  mocks.review.mockResolvedValue({
    id: "fork-review",
    details: {
      source: { isFork: true },
      readiness: { state: "blocked", reason: "conflict" },
      branchUpdatePolicy: resolvedBranchUpdatePolicy({ strategy: BranchUpdateStrategy.Merge }),
    },
  });
  expect(await (await request()).json()).toMatchObject({
    conflictReference: null,
    updateInProgress: false,
  });
  mocks.update.mockResolvedValue({ id: "update", status: "running", payload: {} });
  expect(await (await request()).json()).toMatchObject({
    conflictReference: null,
    updateInProgress: true,
  });
});

it("reports unknown freshness for a deleted branch", async () => {
  expect(await (await request("deleted")).json()).toMatchObject({
    remoteSha: null,
    includesDefaultBranch: null,
  });
  expect(mocks.ancestor).not.toHaveBeenCalled();
});

it("recognizes the default branch without an ancestry request", async () => {
  expect(await (await request("stable")).json()).toMatchObject({
    remoteSha: "base-head",
    includesDefaultBranch: true,
  });
  expect(mocks.ancestor).not.toHaveBeenCalled();
});

it("identifies updates needed from stable independently of review readiness", async () => {
  mocks.ancestor.mockResolvedValue(false);
  expect(await (await request()).json()).toMatchObject({
    remoteSha: "live-head",
    includesDefaultBranch: false,
  });
});

it("preserves the live SHA when ancestry cannot be determined", async () => {
  mocks.ancestor.mockRejectedValue(new Error("comparison unavailable"));
  expect(await (await request()).json()).toMatchObject({
    remoteSha: "live-head",
    includesDefaultBranch: null,
  });
  mocks.branches.mockResolvedValue([{ name: "docs/task", sha: "live-head" }]);
  expect(await (await request()).json()).toMatchObject({
    remoteSha: "live-head",
    defaultHeadSha: null,
    includesDefaultBranch: null,
  });
});

it("checks access before contacting Git", async () => {
  mocks.access.mockRejectedValue(new AccessDeniedError("project:read"));
  expect((await request()).status).toBe(403);
  expect(mocks.target).not.toHaveBeenCalled();
  expect(mocks.provider).not.toHaveBeenCalled();
});

it("handles a missing branch, unavailable connection and Git failure", async () => {
  expect((await request("")).status).toBe(400);
  mocks.target.mockResolvedValueOnce(null);
  expect((await request()).status).toBe(400);
  mocks.branches.mockRejectedValue(new Error("offline"));
  expect((await request()).status).toBe(400);
});
