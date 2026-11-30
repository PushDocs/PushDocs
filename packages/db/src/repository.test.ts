import { randomUUID } from "node:crypto";
import {
  BranchConflictChoice,
  type BranchConflictSnapshot,
  BranchUpdateStrategy,
  branchConflictCache,
  branchUpdateLimits,
  type RebaseProgress,
} from "@pushdocs/contracts";
import { type Kysely, sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { resolvedBranchUpdatePolicy } from "../../../tests/fixtures/branch-update-policy";
import { createMemoryDatabase } from "../../../tests/fixtures/database";
import { decryptSecret } from "./crypto";
import { checkDatabase, closeDatabase, createDatabase, getDatabase } from "./database";
import { appendEvent } from "./events";
import { migrateToLatest } from "./migrations";
import { NotFoundError, PushDocsRepository, RevisionConflictError } from "./repository";
import type { Database } from "./schema";
import { totpCode } from "./totp";

let database: Kysely<Database>;
let repository: PushDocsRepository;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  database = await createMemoryDatabase();
  repository = new PushDocsRepository(database);
});

it("prepares only imported branches of available projects", async () => {
  const fixture = await synchronizedProject();
  await repository.ensureBranches(fixture.projectId, [{ name: "not-imported", sha: "never" }]);
  expect(await repository.listPreviewWorkspaces()).toEqual([
    expect.objectContaining({
      project_id: fixture.projectId,
      full_ref: "main",
      head_commit_sha: "head-1",
    }),
  ]);
  await database
    .updateTable("projects")
    .set({ status: "archived" })
    .where("id", "=", fixture.projectId)
    .execute();
  expect(await repository.listPreviewWorkspaces()).toEqual([]);
});

async function projectFixture() {
  const operator = await repository.createOperator({
    displayName: "Admin",
    email: "admin@example.test",
    passwordHash: "hash",
  });
  const connection = await repository.createConnection({
    baseUrl: "https://gitlab.example.test",
    kind: "gitlab",
    name: "GitLab",
    secretEncrypted: "encrypted",
  });
  const project = await repository.createProject({
    connectionId: connection.id,
    defaultBranch: "main",
    name: "Product Docs",
    operatorUserId: operator.id,
    repositoryFullName: "acme/docs",
    repositoryProviderId: "42",
    repositoryUrl: "https://gitlab.example.test/acme/docs.git",
    rootPath: ".",
    slug: "product-docs",
  });
  return { connectionId: connection.id, operatorId: operator.id, projectId: project.id };
}

async function synchronizedProject() {
  const fixture = await projectFixture();
  await repository.replaceImportedDocuments(fixture.projectId, "main", "head-1", [
    {
      content: "# Intro\n",
      contentHash: "hash-1",
      locale: "default",
      path: "docs/intro.md",
      title: "Intro",
      version: "current",
    },
  ]);
  return fixture;
}

afterEach(async () => {
  await database?.destroy();
});

async function reviewUpdateFixture() {
  const fixture = await synchronizedProject();
  await repository.replaceImportedDocuments(fixture.projectId, "docs/task", "task-head", [
    {
      path: "docs/intro.md",
      content: "# Task\n",
      contentHash: "task-hash",
      title: "Task",
      locale: "default",
      version: "current",
    },
  ]);
  await repository.replaceChangeRequests(fixture.projectId, [
    {
      externalId: "42",
      headSha: "task-head",
      sourceBranch: "docs/task",
      targetBranch: "main",
      state: "open",
      title: "Task",
      url: "https://git.example/review/42",
      checks: [],
      details: {
        headSha: "task-head",
        branchUpdatePolicy: resolvedBranchUpdatePolicy({
          strategy: BranchUpdateStrategy.Rebase,
          targetSha: "head-1",
        }),
        readiness: { state: "blocked", reason: "need_rebase" },
        source: { isFork: false, repositoryId: "42", branchUrl: null },
        labels: [],
        approvals: null,
        comments: [],
        commentsComplete: true,
      },
    },
  ]);
  const review = (await repository.listChangeRequests(fixture.projectId, "open"))[0];
  if (!review) throw new Error("Missing review fixture");
  const input = {
    projectId: fixture.projectId,
    reviewId: review.id,
    expectedHeadSha: "task-head",
    expectedStrategy: BranchUpdateStrategy.Rebase,
    userId: fixture.operatorId,
  };
  const prepared = {
    version: branchUpdateLimits.version,
    strategy: BranchUpdateStrategy.Rebase,
    branch: "docs/task",
    sourceBranch: "main",
    parentSha: "task-head",
    sourceSha: "head-1",
    sha: "updated-head",
    commits: [{ originalSha: "task-head", sha: "updated-head" }],
    targetKey: "identity",
  };
  return { ...fixture, review, input, prepared };
}

async function branchOnlyUpdateFixture(strategy = BranchUpdateStrategy.Merge) {
  const f = await synchronizedProject();
  await repository.replaceImportedDocuments(f.projectId, "docs/task", "task-head", [
    {
      path: "docs/intro.md",
      content: "# Task",
      contentHash: "task",
      title: "Task",
      locale: "default",
      version: "current",
    },
  ]);
  const input = {
    projectId: f.projectId,
    branch: "docs/task",
    sourceBranch: "main",
    expectedHeadSha: "task-head",
    updatePolicy: resolvedBranchUpdatePolicy({ strategy, targetSha: "head-1" }),
    repositoryKey: "repository-key",
    userId: f.operatorId,
  };
  return { ...f, input };
}

it.each([BranchUpdateStrategy.Merge, BranchUpdateStrategy.Rebase])(
  "queues one branch-only %s operation without a review",
  async (strategy) => {
    const f = await branchOnlyUpdateFixture(strategy);
    const id = await repository.queueBranchUpdate(f.input);
    expect(await repository.queueBranchUpdate(f.input)).toBe(id);
    expect(await repository.listChangeRequests(f.projectId)).toEqual([]);
    const operation = await repository.getBranchUpdateOperation(f.projectId, id);
    expect(operation?.payload).toMatchObject({
      branchOnly: true,
      strategy,
      expectedHeadSha: "task-head",
      repositoryKey: "repository-key",
    });
    await expect(
      repository.queueBranchUpdate({ ...f.input, expectedHeadSha: "new-head" }),
    ).rejects.toThrow("уже обновляется");
  },
);

it("persists and continues a branch-only merge with idempotent decisions and recovery", async () => {
  const f = await branchOnlyUpdateFixture();
  const id = await repository.queueBranchUpdate(f.input);
  expect(await repository.getBranchUpdateOperation(f.projectId, "not-a-uuid")).toBeUndefined();
  await database
    .updateTable("jobs")
    .set({ status: "running", attempts: 1 })
    .where("id", "=", id)
    .execute();
  const snapshot: BranchConflictSnapshot = {
    branch: "docs/task",
    sourceBranch: "main",
    parentSha: "task-head",
    sourceSha: "head-1",
    updatePolicy: f.input.updatePolicy,
    merge: { operationId: id, conflictId: "merge-token" },
    files: [
      {
        path: "docs/intro.md",
        kind: "text",
        baseContent: "Base",
        oursContent: "Ours",
        theirsContent: "Theirs",
        oursExists: true,
        theirsExists: true,
      },
    ],
  };
  await repository.pauseMergeUpdate(id, 1, snapshot, "repository-key");
  expect(await repository.listBranchesNeedingAttention(f.projectId)).toContain("docs/task");
  expect(await repository.getMcpOperation(f.projectId, id)).toMatchObject({
    result: { needsConflictResolution: true, comparisonKind: "merge" },
  });
  expect(
    (await repository.getMcpConflictInspection(f.projectId, id))?.externalReviewId,
  ).toBeUndefined();
  const continuation = {
    projectId: f.projectId,
    operationId: id,
    conflictId: "merge-token",
    userId: f.operatorId,
    files: [{ path: "docs/intro.md", choice: BranchConflictChoice.Ours }],
  };
  await expect(
    repository.continueMergeUpdate({ ...continuation, conflictId: "stale" }),
  ).rejects.toThrow("изменился");
  expect(await repository.continueMergeUpdate(continuation)).toBe(id);
  expect(await repository.continueMergeUpdate(continuation)).toBe(id);
  await expect(
    repository.continueMergeUpdate({
      ...continuation,
      files: [{ path: "docs/intro.md", choice: BranchConflictChoice.Theirs }],
    }),
  ).rejects.toThrow("другое решение");
  await database.updateTable("jobs").set({ status: "failed" }).where("id", "=", id).execute();
  expect(await repository.getActiveReviewBranchUpdate(f.projectId, "docs/task")).toMatchObject({
    id,
  });
  expect(await repository.retryReviewBranchUpdate(f.projectId, id, f.operatorId)).toBe(id);
  expect((await repository.getBranchUpdateOperation(f.projectId, id))?.payload).toMatchObject({
    resolutionSnapshot: snapshot,
    resolutionFiles: continuation.files,
  });
});

it("cancels a paused branch-only merge and releases its attention and reservation", async () => {
  const f = await branchOnlyUpdateFixture();
  const id = await repository.queueBranchUpdate(f.input);
  await database
    .updateTable("jobs")
    .set({ status: "running", attempts: 1 })
    .where("id", "=", id)
    .execute();
  await repository.pauseMergeUpdate(
    id,
    1,
    {
      branch: "docs/task",
      sourceBranch: "main",
      parentSha: "task-head",
      sourceSha: "head-1",
      files: [],
      updatePolicy: f.input.updatePolicy,
      merge: { operationId: id, conflictId: "token" },
    },
    "repository-key",
  );
  await repository.cancelRebaseUpdate(f.projectId, id, "token", f.operatorId);
  expect(await repository.listBranchesNeedingAttention(f.projectId)).toEqual([]);
  expect(await repository.getActiveReviewBranchUpdate(f.projectId, "docs/task")).toBeUndefined();
  expect(await repository.getBranchUpdateOperation(f.projectId, id)).toBeUndefined();
});

it("cancels a paused merge after its MR closes and makes the branch editable again", async () => {
  const f = await reviewUpdateFixture();
  const details = f.review.details;
  if (!details) throw new Error("Missing review details");
  const updatePolicy = resolvedBranchUpdatePolicy({
    strategy: BranchUpdateStrategy.Merge,
    targetSha: "head-1",
  });
  await database
    .updateTable("change_requests")
    .set({
      details: JSON.stringify({
        ...details,
        branchUpdatePolicy: updatePolicy,
        readiness: { state: "blocked", reason: "behind" },
      }),
    })
    .where("id", "=", f.review.id)
    .execute();
  const id = await repository.queueReviewBranchUpdate({
    ...f.input,
    expectedStrategy: BranchUpdateStrategy.Merge,
  });
  await database
    .updateTable("jobs")
    .set({ status: "running", attempts: 1 })
    .where("id", "=", id)
    .execute();
  await repository.pauseMergeUpdate(
    id,
    1,
    {
      branch: "docs/task",
      sourceBranch: "main",
      parentSha: "task-head",
      sourceSha: "head-1",
      files: [],
      updatePolicy,
      merge: { operationId: id, conflictId: "merge-token" },
    },
    "repository-key",
  );
  await database
    .updateTable("change_requests")
    .set({ state: "closed", head_sha: null, details: null })
    .where("id", "=", f.review.id)
    .execute();
  const draft = {
    projectId: f.projectId,
    branch: "docs/task",
    path: "docs/next.md",
    content: "# Next",
    userId: f.operatorId,
  };
  await expect(repository.createDraftDocument(draft)).rejects.toThrow("Ветка обновляется");
  await expect(
    repository.cancelRebaseUpdate(f.projectId, id, "stale-token", f.operatorId),
  ).rejects.toThrow("ожидания");
  await repository.cancelRebaseUpdate(f.projectId, id, "merge-token", f.operatorId);
  await repository.cancelRebaseUpdate(f.projectId, id, "merge-token", f.operatorId);
  expect(await repository.getActiveReviewBranchUpdate(f.projectId, "docs/task")).toBeUndefined();
  await repository.createDraftDocument(draft);
  expect(await repository.getWorkingFile(f.projectId, "docs/task", draft.path)).toMatchObject({
    content: draft.content,
  });
  expect((await repository.getBranchState(f.projectId, "docs/task")).branch.head_commit_sha).toBe(
    "task-head",
  );
});

it("blocks branch-only updates for saved drafts and protected branches", async () => {
  const f = await branchOnlyUpdateFixture();
  await database
    .updateTable("branch_contexts")
    .set({ is_protected: true })
    .where("project_id", "=", f.projectId)
    .where("full_ref", "=", "docs/task")
    .execute();
  await expect(repository.queueBranchUpdate(f.input)).rejects.toThrow("недоступны");
  await database
    .updateTable("branch_contexts")
    .set({ is_protected: false })
    .where("project_id", "=", f.projectId)
    .where("full_ref", "=", "docs/task")
    .execute();
  await repository.createDraftDocument({
    projectId: f.projectId,
    branch: "docs/task",
    path: "docs/new.md",
    content: "# Draft",
    userId: f.operatorId,
  });
  await expect(repository.queueBranchUpdate(f.input)).rejects.toThrow("текущие изменения");
});

async function failedReviewUpdateFixture(state: "closed" | "merged" = "merged") {
  const fixture = await reviewUpdateFixture();
  const id = await repository.queueReviewBranchUpdate(fixture.input);
  await database
    .updateTable("jobs")
    .set({ status: "running", attempts: 5 })
    .where("id", "=", id)
    .execute();
  await repository.savePreparedBranchUpdate(id, 5, fixture.prepared);
  await repository.failJob(id, "Lost push response", false, 5);
  await database
    .updateTable("change_requests")
    .set({ state, head_sha: null, details: null })
    .where("id", "=", fixture.review.id)
    .execute();
  const job = await database
    .selectFrom("jobs")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return { ...fixture, job };
}

describe("review branch updates", () => {
  async function pausedRebase() {
    const f = await reviewUpdateFixture();
    const id = await repository.queueReviewBranchUpdate(f.input);
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 8 })
      .where("id", "=", id)
      .execute();
    const progress: RebaseProgress = {
      version: branchUpdateLimits.version,
      branch: "docs/task",
      sourceBranch: "main",
      parentSha: "task-head",
      sourceSha: "head-1",
      originals: ["task-head", "next-commit"],
      commits: [],
      resolutions: [],
    };
    const snapshot: BranchConflictSnapshot = {
      branch: progress.branch,
      sourceBranch: progress.sourceBranch,
      parentSha: progress.parentSha,
      sourceSha: progress.sourceSha,
      inspectionVersion: branchConflictCache.version,
      updatePolicy: f.review.details?.branchUpdatePolicy,
      rebase: {
        operationId: id,
        conflictId: "conflict-one",
        commitSha: "task-head",
        currentParentSha: "head-1",
        originalParentSha: "base",
        index: 1,
        total: 2,
        title: "Edit",
      },
      files: [
        {
          path: "docs/intro.md",
          kind: "text",
          baseContent: "Base",
          oursContent: "Target",
          theirsContent: "Edit",
          oursExists: true,
          theirsExists: true,
        },
      ],
    };
    await repository.pauseRebaseUpdate(id, 8, progress, snapshot, "repository-key");
    return {
      ...f,
      id,
      progress,
      snapshot,
      continuation: {
        projectId: f.projectId,
        operationId: id,
        conflictId: "conflict-one",
        userId: f.operatorId,
        files: [{ path: "docs/intro.md", choice: BranchConflictChoice.Theirs }],
      },
    };
  }

  it("reserves a paused rebase, fences stale workers and atomically continues the same operation", async () => {
    const f = await pausedRebase();
    expect((await repository.getActiveReviewBranchUpdate(f.projectId, "docs/task"))?.status).toBe(
      "needs_resolution",
    );
    expect(await repository.getBranchConflictBlockers(f.projectId, "docs/task")).toMatchObject({
      busy: true,
      mergeJobId: f.id,
    });
    expect(await repository.listBranchesNeedingAttention(f.projectId)).toContain("docs/task");
    expect(await repository.getMcpOperation(f.projectId, f.id)).toMatchObject({
      status: "needs_resolution",
      result: { inspectionId: f.id, needsConflictResolution: true },
    });
    await expect(
      repository.pauseRebaseUpdate(f.id, 7, f.progress, f.snapshot, "repository-key"),
    ).rejects.toThrow("другому обработчику");
    await expect(
      repository.continueRebaseUpdate({ ...f.continuation, conflictId: "stale" }),
    ).rejects.toThrow("изменился");
    expect(await repository.continueRebaseUpdate(f.continuation)).toBe(f.id);
    expect(await repository.continueRebaseUpdate(f.continuation)).toBe(f.id);
    await expect(
      repository.continueRebaseUpdate({
        ...f.continuation,
        files: [{ path: "docs/intro.md", choice: BranchConflictChoice.Ours }],
      }),
    ).rejects.toThrow("другое решение");
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", f.id)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      status: "queued",
      attempts: 8,
      locked_at: null,
      payload: {
        retryBaseAttempt: 8,
        rebaseProgress: {
          resolutions: [{ conflictId: "conflict-one", files: f.continuation.files }],
        },
      },
    });
    expect(await repository.queueReviewBranchUpdate(f.input)).toBe(f.id);
    const nextProgress = {
      ...f.progress,
      commits: [{ originalSha: "task-head", sha: "rebased-first" }],
      resolutions: [
        { conflictId: "conflict-one", commitSha: "task-head", files: f.continuation.files },
      ],
    };
    if (!f.snapshot.rebase) throw new Error("Missing rebase fixture");
    const nextSnapshot = {
      ...f.snapshot,
      rebase: {
        ...f.snapshot.rebase,
        conflictId: "conflict-two",
        commitSha: "next-commit",
        currentParentSha: "rebased-first",
        index: 2,
      },
    };
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 9 })
      .where("id", "=", f.id)
      .execute();
    await repository.pauseRebaseUpdate(f.id, 9, nextProgress, nextSnapshot, "repository-key");
    expect(await repository.continueRebaseUpdate(f.continuation)).toBe(f.id);
    expect((await repository.getProjectJob(f.projectId, f.id))?.status).toBe("needs_resolution");
    expect(
      await repository.continueRebaseUpdate({ ...f.continuation, conflictId: "conflict-two" }),
    ).toBe(f.id);
  });

  it("requires push permission and a complete supported decision for a paused rebase", async () => {
    const f = await pausedRebase();
    const reader = await repository.createUser({
      displayName: "Reader",
      email: "reader@example.test",
      passwordHash: "hash",
    });
    await database
      .insertInto("project_memberships")
      .values({ project_id: f.projectId, user_id: reader.id, role: "reader" })
      .execute();
    await expect(
      repository.continueRebaseUpdate({ ...f.continuation, userId: reader.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      repository.cancelRebaseUpdate(f.projectId, f.id, "conflict-one", reader.id),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(repository.continueRebaseUpdate({ ...f.continuation, files: [] })).rejects.toThrow(
      "каждого",
    );
    await expect(
      repository.continueRebaseUpdate({
        ...f.continuation,
        files: [{ path: "unknown", choice: BranchConflictChoice.Ours }],
      }),
    ).rejects.toThrow("каждого");
    expect((await repository.getProjectJob(f.projectId, f.id))?.status).toBe("needs_resolution");
  });

  it.each(["open", "closed", "merged"] as const)(
    "cancels only the current paused commit and releases its reservation for a %s MR without deleting the journal",
    async (state) => {
      const f = await pausedRebase();
      await database
        .updateTable("change_requests")
        .set({ state, ...(state !== "open" ? { head_sha: null, details: null } : {}) })
        .where("id", "=", f.review.id)
        .execute();
      await expect(
        repository.cancelRebaseUpdate(f.projectId, f.id, "stale", f.operatorId),
      ).rejects.toThrow("ожидания");
      await repository.cancelRebaseUpdate(f.projectId, f.id, "conflict-one", f.operatorId);
      await repository.cancelRebaseUpdate(f.projectId, f.id, "conflict-one", f.operatorId);
      expect(
        await repository.getActiveReviewBranchUpdate(f.projectId, "docs/task"),
      ).toBeUndefined();
      expect(await repository.getBranchConflictBlockers(f.projectId, "docs/task")).toMatchObject({
        busy: false,
      });
      await expect(repository.continueRebaseUpdate(f.continuation)).rejects.toThrow("изменился");
      await expect(
        repository.retryReviewBranchUpdate(f.projectId, f.id, f.operatorId),
      ).rejects.toThrow("недоступно");
      const job = await database
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", f.id)
        .executeTakeFirstOrThrow();
      expect(job).toMatchObject({
        status: "failed",
        payload: { reservationReleased: true, rebaseProgress: f.progress },
      });
    },
  );

  it("renews the technical retry budget without resetting the lease generation", async () => {
    const f = await pausedRebase();
    await repository.continueRebaseUpdate(f.continuation);
    await database
      .updateTable("jobs")
      .set({ status: "failed", attempts: 13 })
      .where("id", "=", f.id)
      .execute();
    expect(
      await repository.retryReviewBranchUpdate(f.projectId, f.id, f.operatorId, "new-grant"),
    ).toBe(f.id);
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", f.id)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      status: "queued",
      attempts: 13,
      payload: { retryBaseAttempt: 13, oauthGrantId: "new-grant" },
    });
  });

  it.each(["closed", "merged"] as const)(
    "discovers and resumes the same prepared update after its review is %s",
    async (state) => {
      const fixture = await failedReviewUpdateFixture(state);
      expect(await repository.getMcpBranchOperation(fixture.projectId, " docs/task ")).toEqual({
        operationId: fixture.job.id,
        kind: "branch.update",
        status: "failed",
        canResumeReviewBranchUpdate: true,
        canResumeConflictResolution: false,
      });
      expect(
        (await repository.getMcpOperation(fixture.projectId, fixture.job.id))?.result,
      ).toMatchObject({
        canResumeReviewBranchUpdate: true,
        canResumeConflictResolution: false,
      });
      expect(
        await repository.retryReviewBranchUpdate(
          fixture.projectId,
          fixture.job.id,
          fixture.operatorId,
          "renewed-grant",
        ),
      ).toBe(fixture.job.id);
      const resumed = await database
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", fixture.job.id)
        .executeTakeFirstOrThrow();
      expect(resumed).toMatchObject({
        status: "queued",
        attempts: 5,
        created_at: fixture.job.created_at,
        last_error: null,
        payload: { ...(fixture.job.payload as object), oauthGrantId: "renewed-grant" },
      });
      expect(
        (await repository.getMcpBranchOperation(fixture.projectId, "docs/task"))
          ?.canResumeReviewBranchUpdate,
      ).toBe(false);
    },
  );

  it.each(["queued", "running"] as const)(
    "keeps the authorization of an already %s prepared update on another resume",
    async (status) => {
      const fixture = await failedReviewUpdateFixture();
      await repository.retryReviewBranchUpdate(
        fixture.projectId,
        fixture.job.id,
        fixture.operatorId,
        "first-grant",
      );
      await database.updateTable("jobs").set({ status }).where("id", "=", fixture.job.id).execute();
      expect(
        await repository.retryReviewBranchUpdate(
          fixture.projectId,
          fixture.job.id,
          fixture.operatorId,
          "second-grant",
        ),
      ).toBe(fixture.job.id);
      const saved = await database
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", fixture.job.id)
        .executeTakeFirstOrThrow();
      expect(saved).toMatchObject({
        status,
        attempts: 5,
        payload: { oauthGrantId: "first-grant" },
      });
    },
  );

  it.each(["unprepared", "released", "done", "other-kind", "other-project", "unknown"])(
    "rejects recovery of an %s update",
    async (reason) => {
      const fixture = await failedReviewUpdateFixture();
      const payload = { ...(fixture.job.payload as Record<string, unknown>) };
      if (reason === "unprepared") delete payload.preparedUpdate;
      if (reason === "released") payload.reservationReleased = true;
      if (reason === "other-project") payload.projectId = randomUUID();
      await database
        .updateTable("jobs")
        .set({
          payload,
          kind: reason === "other-kind" ? "branch.merge" : "branch.update",
          status: reason === "done" ? "done" : "failed",
        })
        .where("id", "=", fixture.job.id)
        .execute();
      await expect(
        repository.retryReviewBranchUpdate(
          fixture.projectId,
          reason === "unknown" ? randomUUID() : fixture.job.id,
          fixture.operatorId,
        ),
      ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    },
  );

  it("requires push permission to resume a prepared update", async () => {
    const fixture = await failedReviewUpdateFixture();
    const reader = await repository.createUser({
      displayName: "Reader",
      email: "resume-reader@example.test",
      passwordHash: "hash",
    });
    await database
      .insertInto("project_memberships")
      .values({
        project_id: fixture.projectId,
        role: "reader",
        user_id: reader.id,
      })
      .execute();
    await expect(
      repository.retryReviewBranchUpdate(fixture.projectId, fixture.job.id, reader.id),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    expect((await repository.getMcpBranchOperation(fixture.projectId, "docs/task"))?.status).toBe(
      "failed",
    );
  });

  it("discovers the actual reservation rather than a newer released or unprepared failure", async () => {
    const fixture = await failedReviewUpdateFixture();
    for (const payload of [
      { ...(fixture.job.payload as object), reservationReleased: true },
      { projectId: fixture.projectId, branch: "docs/task" },
    ]) {
      await database
        .insertInto("jobs")
        .values({
          kind: "branch.update",
          status: "failed",
          payload,
          created_at: new Date(Date.now() + 1000),
        })
        .execute();
    }
    expect(
      (await repository.getMcpBranchOperation(fixture.projectId, "docs/task"))?.operationId,
    ).toBe(fixture.job.id);
    expect(await repository.getMcpBranchOperation(randomUUID(), "docs/task")).toBeNull();
    expect(await repository.getMcpBranchOperation(fixture.projectId, "another-branch")).toBeNull();
    await database
      .updateTable("jobs")
      .set({ status: "done" })
      .where("id", "=", fixture.job.id)
      .execute();
    expect(await repository.getMcpBranchOperation(fixture.projectId, "docs/task")).toBeNull();
  });

  it("does not queue rebase when the user confirmed merge at an unchanged source SHA", async () => {
    const fixture = await reviewUpdateFixture();
    await expect(
      repository.queueReviewBranchUpdate({
        ...fixture.input,
        expectedStrategy: BranchUpdateStrategy.Merge,
      }),
    ).rejects.toThrow("Политика обновления ветки изменилась");
    expect(
      await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
    ).toBeUndefined();
  });
  it("requires policy refresh for a legacy review instead of deriving strategy from its status", async () => {
    const fixture = await reviewUpdateFixture();
    await database
      .updateTable("change_requests")
      .set({
        details: JSON.stringify({
          ...fixture.review.details,
          branchUpdatePolicy: undefined,
        }),
      })
      .where("id", "=", fixture.review.id)
      .execute();
    await expect(repository.queueReviewBranchUpdate(fixture.input)).rejects.toThrow(
      "определить способ обновления",
    );
    expect(
      await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
    ).toBeUndefined();
  });
  it("allows an explicit MCP update despite ready/draft status and binds its OAuth grant", async () => {
    const fixture = await reviewUpdateFixture();
    await database
      .updateTable("change_requests")
      .set({
        details: JSON.stringify({
          ...fixture.review.details,
          readiness: { state: "ready", reason: null },
        }),
      })
      .where("id", "=", fixture.review.id)
      .execute();
    const id = await repository.queueReviewBranchUpdate({
      ...fixture.input,
      refreshFromTarget: true,
      oauthGrantId: "grant",
    });
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(job.payload).toMatchObject({
      strategy: "rebase",
      refreshFromTarget: true,
      oauthGrantId: "grant",
    });
    expect((await repository.getMcpOperation(fixture.projectId, id))?.result).not.toHaveProperty(
      "updateOutcome",
    );
  });

  it("refreshes one review without closing unrelated reviews", async () => {
    const fixture = await reviewUpdateFixture();
    await repository.upsertOpenReview({
      projectId: fixture.projectId,
      externalId: "new",
      headSha: "new-head",
      sourceBranch: "docs/another",
      targetBranch: "stable",
      title: "Another",
      url: "https://git.test/review/new",
      details: fixture.review.details as NonNullable<typeof fixture.review.details>,
    });
    expect(
      (await repository.listChangeRequests(fixture.projectId, "open"))
        .map((review) => review.external_id)
        .sort(),
    ).toEqual(["42", "new"]);
  });

  it("requires branch write permission", async () => {
    const fixture = await reviewUpdateFixture();
    const reader = await repository.createUser({
      displayName: "Reader",
      email: "reader@example.test",
      passwordHash: "hash",
    });
    await database
      .insertInto("project_memberships")
      .values({ project_id: fixture.projectId, role: "reader", user_id: reader.id })
      .execute();
    await expect(
      repository.queueReviewBranchUpdate({ ...fixture.input, userId: reader.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    expect(
      await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
    ).toBeUndefined();
  });

  it("requires active uploads to finish before reserving the source branch", async () => {
    const fixture = await reviewUpdateFixture();
    await repository.beginUpload({
      projectId: fixture.projectId,
      branch: "docs/task",
      userId: fixture.operatorId,
      expectedRevision: 0,
    });
    await expect(repository.queueReviewBranchUpdate(fixture.input)).rejects.toThrow(
      "текущие изменения",
    );
    expect(
      await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
    ).toBeUndefined();
  });
  it("uses the stored review branches and strategy and reuses a queued operation", async () => {
    const fixture = await reviewUpdateFixture();
    const jobId = await repository.queueReviewBranchUpdate(fixture.input);
    expect(await repository.queueReviewBranchUpdate(fixture.input)).toBe(jobId);
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", jobId)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      kind: "branch.update",
      payload: {
        branch: "docs/task",
        sourceBranch: "main",
        expectedHeadSha: "task-head",
        strategy: "rebase",
        externalReviewId: "42",
      },
    });
    expect(
      (await repository.getBranchConflictBlockers(fixture.projectId, "docs/task")).mergeJobId,
    ).toBe(jobId);
    await expect(
      repository.stageFiles({
        projectId: fixture.projectId,
        branch: "docs/task",
        userId: fixture.operatorId,
        expectedRevision: 0,
        files: [{ path: "docs/intro.md", content: "Concurrent edit" }],
      }),
    ).rejects.toThrow("Ветка обновляется");
    await expect(
      repository.beginUpload({
        projectId: fixture.projectId,
        branch: "docs/task",
        userId: fixture.operatorId,
        expectedRevision: 0,
      }),
    ).rejects.toThrow("Ветка обновляется");
  });

  it("does not reserve a branch with saved drafts or an active upload", async () => {
    const fixture = await reviewUpdateFixture();
    await repository.saveDraft({
      projectId: fixture.projectId,
      branch: "docs/task",
      userId: fixture.operatorId,
      expectedRevision: 0,
      path: "docs/intro.md",
      content: "Draft",
      baseCommitSha: "task-head",
    });
    await expect(repository.queueReviewBranchUpdate(fixture.input)).rejects.toThrow(
      "текущие изменения",
    );
    expect(
      await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
    ).toBeUndefined();
  });

  it.each(["fork", "stale", "protected", "unavailable"])(
    "rejects %s branch updates",
    async (kind) => {
      const fixture = await reviewUpdateFixture();
      if (kind === "fork")
        await database
          .updateTable("change_requests")
          .set({
            details: {
              ...fixture.review.details,
              source: { isFork: true, repositoryId: "fork", branchUrl: null },
            },
          } as never)
          .where("id", "=", fixture.review.id)
          .execute();
      if (kind === "protected")
        await repository.ensureBranches(fixture.projectId, [
          { name: "docs/task", sha: "task-head", protected: true },
        ]);
      const input = {
        ...fixture.input,
        ...(kind === "stale" ? { expectedHeadSha: "outdated" } : {}),
        ...(kind === "unavailable" ? { reviewId: randomUUID() } : {}),
      };
      await expect(repository.queueReviewBranchUpdate(input)).rejects.toThrow();
      expect(
        await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
      ).toBeUndefined();
    },
  );

  it("retains the original journal and reservation after uncertain push, then resumes the same job", async () => {
    const fixture = await reviewUpdateFixture();
    const id = await repository.queueReviewBranchUpdate(fixture.input);
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 1 })
      .where("id", "=", id)
      .execute();
    await repository.savePreparedBranchUpdate(id, 1, fixture.prepared);
    await expect(repository.savePreparedBranchUpdate(id, 2, fixture.prepared)).rejects.toThrow(
      "другому обработчику",
    );
    await expect(
      repository.savePreparedBranchUpdate(id, 1, { ...fixture.prepared, sha: "different" }),
    ).rejects.toThrow("уже сохранён");
    await repository.failJob(id, "Lost response", false, 1);
    expect((await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"))?.id).toBe(
      id,
    );
    await database
      .updateTable("change_requests")
      .set({ state: "merged", head_sha: null, details: null })
      .where("id", "=", fixture.review.id)
      .execute();
    expect(await repository.queueReviewBranchUpdate(fixture.input)).toBe(id);
    const restored = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(restored).toMatchObject({
      status: "queued",
      payload: { preparedUpdate: fixture.prepared },
    });
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 2 })
      .where("id", "=", id)
      .execute();
    await repository.releaseBranchMergeReservation(id, 2);
    await repository.failJob(id, "Definite lease rejection", false, 2);
    expect(
      await repository.getActiveReviewBranchUpdate(fixture.projectId, "docs/task"),
    ).toBeUndefined();
  });

  it("does not mark clean updates or interrupted pushes as conflicts", async () => {
    const fixture = await reviewUpdateFixture();
    expect(await repository.listBranchesNeedingAttention(fixture.projectId)).toEqual([]);
    const id = await repository.queueReviewBranchUpdate(fixture.input);
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 1 })
      .where("id", "=", id)
      .execute();
    await repository.savePreparedBranchUpdate(id, 1, fixture.prepared);
    await repository.failJob(id, "Lost response", false, 1);
    await database
      .updateTable("change_requests")
      .set({
        details: { ...fixture.review.details, readiness: { state: "ready", reason: null } },
      } as never)
      .where("id", "=", fixture.review.id)
      .execute();
    expect(await repository.listBranchesNeedingAttention(fixture.projectId)).toEqual([]);
    expect(await repository.queueReviewBranchUpdate(fixture.input)).toBe(id);
  });

  it("marks known conflicts and paused updates even after cached readiness clears", async () => {
    const fixture = await reviewUpdateFixture();
    const id = await repository.queueReviewBranchUpdate(fixture.input);
    await database
      .updateTable("change_requests")
      .set({
        details: { ...fixture.review.details, readiness: { state: "blocked", reason: "conflict" } },
      } as never)
      .where("id", "=", fixture.review.id)
      .execute();
    expect(await repository.listBranchesNeedingAttention(fixture.projectId)).toEqual(["docs/task"]);
    await database
      .updateTable("change_requests")
      .set({
        details: { ...fixture.review.details, readiness: { state: "ready", reason: null } },
      } as never)
      .where("id", "=", fixture.review.id)
      .execute();
    await database
      .updateTable("jobs")
      .set({ status: "needs_resolution" })
      .where("id", "=", id)
      .execute();
    expect(await repository.listBranchesNeedingAttention(fixture.projectId)).toEqual(["docs/task"]);
  });
});

async function inspectedConflict(updatePolicy = resolvedBranchUpdatePolicy()) {
  const fixture = await synchronizedProject();
  const snapshot: BranchConflictSnapshot = {
    updatePolicy,
    inspectionVersion: branchConflictCache.version,
    branch: "main",
    sourceBranch: "stable",
    parentSha: "head-1",
    sourceSha: "target",
    files: [
      {
        path: "docs/intro.md",
        kind: "text",
        baseContent: "Base",
        oursContent: "Ours",
        theirsContent: "Theirs",
        oursExists: true,
        theirsExists: true,
      },
    ],
  };
  const inspectionId = await repository.enqueueConflictInspection({
    projectId: fixture.projectId,
    reviewId: "review",
    externalReviewId: "1",
    branch: "main",
    sourceBranch: "stable",
    userId: fixture.operatorId,
  });
  await database
    .updateTable("jobs")
    .set({ status: "running", attempts: 1 })
    .where("id", "=", inspectionId)
    .execute();
  await repository.saveConflictInspection(inspectionId, 1, snapshot, "repository-identity");
  await repository.completeJob(inspectionId, 1);
  return {
    ...fixture,
    inspectionId,
    snapshot,
    files: [{ path: "docs/intro.md", choice: BranchConflictChoice.Ours }],
  };
}

describe("branch conflict resolution reservation", () => {
  it("does not queue a merge resolution for a rebase policy", async () => {
    const fixture = await inspectedConflict(
      resolvedBranchUpdatePolicy({ strategy: BranchUpdateStrategy.Rebase }),
    );
    await expect(
      repository.queueConflictMerge({
        projectId: fixture.projectId,
        inspectionId: fixture.inspectionId,
        files: fixture.files,
        userId: fixture.operatorId,
      }),
    ).rejects.toThrow("выбран rebase");
    expect((await repository.getBranchConflictBlockers(fixture.projectId, "main")).busy).toBe(
      false,
    );
  });

  it("does not reuse a conflict inspection after repository policy changes at the same heads", async () => {
    const fixture = await inspectedConflict();
    const key = {
      projectId: fixture.projectId,
      reviewId: "review",
      branch: "main",
      sourceBranch: "stable",
      parentSha: "head-1",
      sourceSha: "target",
      repositoryKey: "repository-identity",
    };
    expect(
      await repository.findConflictInspection({
        ...key,
        updatePolicy: fixture.snapshot.updatePolicy,
      }),
    ).toBeDefined();
    expect(
      await repository.findConflictInspection({
        ...key,
        updatePolicy: resolvedBranchUpdatePolicy({ strategy: BranchUpdateStrategy.Rebase }),
      }),
    ).toBeUndefined();
  });
  it("exposes numeric download progress and ignores progress from a superseded worker", async () => {
    const fixture = await projectFixture();
    const jobId = await repository.enqueueReviewsSync(fixture.projectId);
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 2 })
      .where("id", "=", jobId)
      .execute();
    await repository.updateJobProgress(jobId, 2, "comparing-conflicts", undefined, {
      receivedBytes: 12_500_000,
      totalBytes: null,
    });
    await repository.updateJobProgress(jobId, 1, "fetching-conflicts", undefined, {
      receivedBytes: 0,
      totalBytes: null,
    });
    expect(await repository.getProjectJob(fixture.projectId, jobId)).toMatchObject({
      progress: "comparing-conflicts",
      progressAttempt: 2,
      transferProgress: { receivedBytes: 12_500_000, totalBytes: null },
    });
  });
  it.each(["same", "source", "target", "repository", "version"])(
    "reuses completed inspections only for matching heads and identity: %s",
    async (changed) => {
      const fixture = await inspectedConflict();
      if (changed === "version")
        await database
          .updateTable("jobs")
          .set({
            payload: {
              targetKey: "repository-identity",
              conflictSnapshot: { ...fixture.snapshot, inspectionVersion: 1 },
              projectId: fixture.projectId,
              reviewId: "review",
              branch: "main",
              sourceBranch: "stable",
            },
          })
          .where("id", "=", fixture.inspectionId)
          .execute();
      const id = await repository.enqueueConflictInspection(
        {
          projectId: fixture.projectId,
          reviewId: "review",
          externalReviewId: "1",
          branch: "main",
          sourceBranch: "stable",
          userId: fixture.operatorId,
        },
        {
          parentSha: changed === "source" ? "new-parent" : "head-1",
          sourceSha: changed === "target" ? "new-target" : "target",
          repositoryKey: changed === "repository" ? "other-repository" : "repository-identity",
        },
      );
      if (changed === "same") expect(id).toBe(fixture.inspectionId);
      else expect(id).not.toBe(fixture.inspectionId);
    },
  );
  it("reuses a running inspection when the same review is opened again", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      reviewId: "review",
      externalReviewId: "1",
      branch: "main",
      sourceBranch: "stable",
      userId: fixture.operatorId,
    };
    expect(await repository.enqueueConflictInspection(input)).toBe(
      await repository.enqueueConflictInspection(input),
    );
  });
  it("reserves only a clean branch and blocks every draft and upload entry point", async () => {
    const fixture = await inspectedConflict();
    const input = {
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      expectedRevision: 0,
    };
    const emptyChange = await repository.stageFiles({
      ...input,
      files: [{ path: "docs/intro.md", revert: true }],
    });
    const jobId = await repository.queueConflictMerge({ ...fixture, userId: fixture.operatorId });
    expect((await repository.getBranchConflictBlockers(fixture.projectId, "main")).mergeJobId).toBe(
      jobId,
    );
    const writes = [
      () =>
        repository.queueChangeSetSubmission({
          ...input,
          changeSetId: emptyChange.changeSetId,
          createReview: false,
          message: "Submit",
        }),
      () =>
        repository.retryChangeSetSubmission(
          emptyChange.changeSetId,
          fixture.projectId,
          fixture.operatorId,
        ),
      () =>
        repository.stageFiles({ ...input, files: [{ path: "docs/intro.md", content: "Other" }] }),
      () =>
        repository.saveDraft({
          ...input,
          baseCommitSha: "head-1",
          path: "docs/intro.md",
          content: "Other",
        }),
      () => repository.createDraftDocument({ ...input, path: "docs/new.md", content: "New" }),
      () => repository.exchangeDocument({ ...input, path: "docs/intro.md" }),
      () => repository.beginUpload(input),
      () =>
        repository.recordAttachment({
          ...input,
          repositoryPath: "static/a.png",
          originalName: "a.png",
          mediaType: "image/png",
          storageKey: "file",
          sha256: "hash",
          sizeBytes: 4,
        }),
    ];
    for (const write of writes) await expect(write()).rejects.toThrow("решение конфликтов");
    await expect(
      repository.queueConflictMerge({ ...fixture, userId: fixture.operatorId }),
    ).rejects.toThrow("текущие изменения");
    expect(
      (await repository.getProjectJob(fixture.projectId, fixture.inspectionId))?.conflictSnapshot,
    ).toEqual(fixture.snapshot);
    expect(await repository.getProjectJob(randomUUID(), fixture.inspectionId)).toBeUndefined();
  });

  it("rejects dirty or uploading branches without reserving them", async () => {
    const fixture = await inspectedConflict();
    await repository.saveDraft({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      path: "docs/intro.md",
      content: "Draft",
      expectedRevision: 0,
      baseCommitSha: "head-1",
    });
    await expect(
      repository.queueConflictMerge({ ...fixture, userId: fixture.operatorId }),
    ).rejects.toThrow("текущие изменения");
    expect(await repository.getActiveConflictMerge(fixture.projectId, "main")).toBeUndefined();
    expect((await repository.getBranchConflictBlockers(fixture.projectId, "main")).paths).toEqual([
      "docs/intro.md",
    ]);
  });

  it("keeps an uncertain prepared push reserved and retries the same job", async () => {
    const fixture = await inspectedConflict();
    const jobId = await repository.queueConflictMerge({ ...fixture, userId: fixture.operatorId });
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 1 })
      .where("id", "=", jobId)
      .execute();
    const prepared = {
      branch: "main",
      parentSha: "head-1",
      sourceSha: "target",
      sha: "merged",
      targetKey: "repository-identity",
    };
    await repository.savePreparedBranchMerge(jobId, 1, prepared);
    await repository.failJob(jobId, "Lost acknowledgment", false, 1);
    expect(
      (await repository.getBranchConflictBlockers(fixture.projectId, "main")).mergeFailed,
    ).toBe(true);
    expect(
      await repository.retryConflictMerge(
        fixture.projectId,
        jobId,
        fixture.operatorId,
        "renewed-grant",
      ),
    ).toBe(jobId);
    expect(
      (
        await database
          .selectFrom("jobs")
          .select("payload")
          .where("id", "=", jobId)
          .executeTakeFirstOrThrow()
      ).payload,
    ).toMatchObject({
      preparedMerge: prepared,
      userId: fixture.operatorId,
      oauthGrantId: "renewed-grant",
    });
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 2 })
      .where("id", "=", jobId)
      .execute();
    await repository.releaseBranchMergeReservation(jobId, 2);
    await repository.failJob(jobId, "Definite lease rejection", false, 2);
    expect(await repository.getActiveConflictMerge(fixture.projectId, "main")).toBeUndefined();
  });
});

describe("project and connection administration", () => {
  it("updates connection credentials without exposing the stored secret", async () => {
    const fixture = await projectFixture();
    await repository.updateConnection({
      baseUrl: "https://gitlab.changed.test",
      connectionId: fixture.connectionId,
      name: "GitLab updated",
      secretEncrypted: "replacement-secret",
    });
    expect(await repository.getConnection(fixture.connectionId)).toMatchObject({
      base_url: "https://gitlab.changed.test",
      name: "GitLab updated",
      secret_encrypted: "replacement-secret",
    });
    expect(await repository.listConnectionRepositories(fixture.connectionId)).toEqual(["42"]);
    expect(await repository.listConnectionProjects(fixture.connectionId)).toEqual([
      { default_branch: "main", id: fixture.projectId, name: "Product Docs" },
    ]);
    expect(await repository.countConnectionProjects(fixture.connectionId)).toBe(1);
  });

  it("updates repository clone URLs together with the connection address", async () => {
    const fixture = await projectFixture();
    const otherConnection = await repository.createConnection({
      baseUrl: "https://gitlab.example.test",
      kind: "gitlab",
      name: "Other GitLab",
      secretEncrypted: "other-secret",
    });
    const other = await repository.createProject({
      connectionId: otherConnection.id,
      defaultBranch: "main",
      name: "Other docs",
      operatorUserId: fixture.operatorId,
      repositoryFullName: "acme/docs",
      repositoryProviderId: "42",
      repositoryUrl: "https://gitlab.example.test/acme/docs.git",
      rootPath: ".",
      slug: "other-docs",
    });
    await repository.updateConnection({
      baseUrl: "http://gitlab.example.test",
      connectionId: fixture.connectionId,
      name: "GitLab",
      repositoryCloneUrls: [
        { repositoryId: "42", cloneUrl: "http://gitlab.example.test/acme/docs.git" },
      ],
    });
    expect(await repository.getProjectSyncTarget(fixture.projectId)).toMatchObject({
      base_url: "http://gitlab.example.test",
    });
    expect(await repository.getProjectSyncTarget(other.id)).toMatchObject({
      base_url: "https://gitlab.example.test",
    });
    expect(
      await database
        .selectFrom("repositories")
        .select("clone_url")
        .where("connection_id", "=", fixture.connectionId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ clone_url: "http://gitlab.example.test/acme/docs.git" });
    expect(
      await database
        .selectFrom("repositories")
        .select("clone_url")
        .where("connection_id", "=", otherConnection.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ clone_url: "https://gitlab.example.test/acme/docs.git" });
  });

  it("assigns and releases an isolated VPN slot", async () => {
    const connection = await repository.createConnection({
      baseUrl: "https://gitlab.internal.test",
      kind: "gitlab",
      name: "GitLab VPN",
      secretEncrypted: "token",
      vpnProfileEncrypted: "encrypted-profile",
    });
    await expect(repository.getConnection(connection.id)).resolves.toMatchObject({
      vpn_profile_encrypted: "encrypted-profile",
      vpn_slot: 1,
    });
    await repository.updateConnection({
      baseUrl: "https://gitlab.internal.test",
      connectionId: connection.id,
      name: "GitLab VPN",
      vpnProfileEncrypted: null,
    });
    await expect(repository.getConnection(connection.id)).resolves.toMatchObject({
      vpn_profile_encrypted: null,
      vpn_slot: null,
    });
  });

  it("updates editable project settings", async () => {
    const fixture = await projectFixture();
    await repository.updateProject({
      defaultBranch: "stable",
      name: "Renamed Docs",
      projectId: fixture.projectId,
      rootPath: "website",
      slug: "renamed-docs",
    });
    expect(await repository.getProjectSettings(fixture.projectId)).toMatchObject({
      default_branch: "stable",
      name: "Renamed Docs",
      provider_name: "GitLab",
      root_path: "website",
      slug: "renamed-docs",
    });
  });

  it("requires projects to be deleted before their connection", async () => {
    const fixture = await projectFixture();
    await expect(repository.deleteConnection(fixture.connectionId)).rejects.toThrow(
      "Сначала удалите проекты",
    );
    await repository.deleteProject(fixture.projectId);
    expect(await repository.getProjectSettings(fixture.projectId)).toBeUndefined();
    expect(await repository.countConnectionProjects(fixture.connectionId)).toBe(0);
    expect(await repository.listConnectionRepositories(fixture.connectionId)).toEqual([]);
    await expect(repository.deleteConnection(fixture.connectionId)).resolves.toBeUndefined();
    expect(await repository.getConnection(fixture.connectionId)).toBeUndefined();
  });
});

describe("editorial file operations", () => {
  it("lists file metadata first and loads only the selected or changed contents", async () => {
    const fixture = await synchronizedProject();
    await repository.replaceImportedDocuments(fixture.projectId, "main", "head-2", [
      {
        content: "# Intro\n",
        contentHash: "hash-intro",
        locale: "default",
        path: "docs/intro.md",
        title: "Intro",
        version: "current",
      },
      {
        content: "# Unchanged\n",
        contentHash: "hash-unchanged",
        locale: "default",
        path: "docs/unchanged.md",
        title: "Unchanged",
        version: "current",
      },
    ]);
    const saved = await repository.stageFiles({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      expectedRevision: 0,
      files: [{ path: "docs/intro.md", content: "# Changed\n" }],
    });
    expect(saved).toEqual({ changeSetId: expect.any(String), revision: 1 });

    const index = await repository.listWorkingFileIndex(fixture.projectId, "main");
    expect(index.files).toEqual([
      expect.objectContaining({
        path: "docs/intro.md",
        content: "",
        baseContent: "",
        loaded: false,
        status: "modify",
      }),
      expect.objectContaining({
        path: "docs/unchanged.md",
        content: "",
        baseContent: "",
        loaded: false,
        status: "clean",
      }),
    ]);
    await expect(
      repository.getWorkingFile(fixture.projectId, "main", "docs/intro.md"),
    ).resolves.toMatchObject({
      content: "# Changed\n",
      baseContent: "# Intro\n",
      loaded: true,
      status: "modify",
    });
    await expect(
      repository.listChangedWorkingFiles(fixture.projectId, "main"),
    ).resolves.toMatchObject({
      files: [
        {
          path: "docs/intro.md",
          content: "# Changed\n",
          baseContent: "# Intro\n",
          status: "modify",
        },
      ],
    });
  });

  it("refreshes branch protection without advancing the cached working tree", async () => {
    const fixture = await synchronizedProject();
    await repository.ensureBranches(fixture.projectId, [
      { name: "main", sha: "new-head", protected: true },
    ]);
    expect(await repository.listBranches(fixture.projectId)).toEqual([
      expect.objectContaining({ full_ref: "main", head_commit_sha: "head-1", is_protected: true }),
    ]);
    await repository.ensureBranches(fixture.projectId, [
      { name: "main", sha: "new-head", protected: false },
    ]);
    expect(await repository.listBranches(fixture.projectId)).toEqual([
      expect.objectContaining({ is_protected: false }),
    ]);
  });
  it("blocks submission while another participant uploads a file to the same branch", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      path: "docs/intro.md",
      content: "# Edit",
      expectedRevision: 0,
      baseCommitSha: "head-1",
    });
    const state = await repository.listWorkingFiles(fixture.projectId, "main");
    const lease = await repository.beginUpload({
      projectId: fixture.projectId,
      branch: "main",
      expectedRevision: state.changeSet?.revision ?? 0,
      userId: fixture.operatorId,
    });
    const submission = {
      projectId: fixture.projectId,
      changeSetId: draft.changeSetId,
      userId: fixture.operatorId,
      message: "Edit",
      createReview: false,
    };
    await expect(repository.queueChangeSetSubmission(submission)).rejects.toThrow("загрузка");
    await repository.finishUpload(lease.id, fixture.projectId);
    await repository.queueChangeSetSubmission(submission);
    expect((await repository.getChangeSetSubmission(draft.changeSetId))?.status).toBe("submitting");
  });
  it.each(["modify", "delete", "add"])(
    "reverts one %s operation without touching another draft",
    async (operation) => {
      const fixture = await synchronizedProject();
      const path = operation === "add" ? "docs/new.md" : "docs/intro.md";
      const input = { projectId: fixture.projectId, branch: "main", userId: fixture.operatorId };
      await repository.stageFiles({
        ...input,
        expectedRevision: 0,
        files: [
          { path, content: operation === "delete" ? null : "# Changed" },
          { path: "docs/keep.md", content: "# Keep this draft" },
        ],
      });
      await repository.stageFiles({
        ...input,
        expectedRevision: 1,
        files: [{ path, revert: true }],
      });
      const state = await repository.listWorkingFiles(fixture.projectId, "main");
      expect(state.files.find((file) => file.path === "docs/keep.md")?.content).toBe(
        "# Keep this draft",
      );
      expect(state.changeSet?.revision).toBe(2);
      if (operation === "add")
        expect(state.files.find((file) => file.path === path)).toBeUndefined();
      else
        expect(state.files.find((file) => file.path === path)).toMatchObject({
          content: "# Intro\n",
          status: "clean",
        });
      expect(
        (await repository.listDraftFiles(fixture.projectId, "main")).map((file) => file.path),
      ).toEqual(["docs/keep.md"]);
    },
  );
  it("reverts only the selected uploaded attachment", async () => {
    const fixture = await synchronizedProject();
    for (const name of ["revert", "keep"])
      await repository.recordAttachment({
        projectId: fixture.projectId,
        branch: "main",
        repositoryPath: `assets/${name}.png`,
        originalName: `${name}.png`,
        mediaType: "image/png",
        sizeBytes: 3,
        sha256: name,
        storageKey: `fixture/${name}`,
      });
    const { changeSet } = await repository.getBranchState(fixture.projectId, "main");
    await repository.stageFiles({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      expectedRevision: changeSet?.revision ?? 0,
      files: [{ path: "assets/revert.png", revert: true }],
    });
    expect(
      (await repository.listAttachments(fixture.projectId)).map((file) => file.repository_path),
    ).toEqual(["assets/keep.png"]);
  });
  it("removes a pending replacement when deleting a media file", async () => {
    const fixture = await synchronizedProject();
    await repository.recordAttachment({
      projectId: fixture.projectId,
      branch: "main",
      repositoryPath: "static/new.png",
      originalName: "new.png",
      mediaType: "image/png",
      sizeBytes: 3,
      sha256: "image",
      storageKey: "fixture/image",
    });
    const state = await repository.listWorkingFiles(fixture.projectId, "main");
    await repository.stageFiles({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      expectedRevision: state.changeSet?.revision ?? 0,
      files: [{ path: "static/new.png", content: null }],
    });
    expect(await repository.listAttachments(fixture.projectId)).toHaveLength(0);
  });
  it("records a prepared commit once so a retry cannot silently choose a different result", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      branch: "main",
      path: "docs/intro.md",
      content: "# Edit",
      expectedRevision: 0,
      baseCommitSha: "head-1",
    });
    const prepared = {
      branch: "main",
      parentSha: "a".repeat(40),
      sha: "b".repeat(40),
      operationId: "attempt-1",
      createdAt: "2026-09-08T00:00:00Z",
    };
    await expect(repository.savePreparedCommit(draft.changeSetId, prepared)).rejects.toBeInstanceOf(
      RevisionConflictError,
    );
    await expect(
      repository.withGitRefLock("fixture:ref", async () => "locked result"),
    ).resolves.toBe("locked result");
    await repository.queueChangeSetSubmission({
      changeSetId: draft.changeSetId,
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      createReview: false,
      message: "Edit",
    });
    await repository.savePreparedCommit(draft.changeSetId, prepared);
    await repository.savePreparedCommit(draft.changeSetId, prepared);
    expect((await repository.getChangeSetSubmission(draft.changeSetId))?.prepared_commit).toEqual(
      prepared,
    );
    await expect(
      repository.savePreparedCommit(draft.changeSetId, { ...prepared, sha: "c".repeat(40) }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    await repository.releaseChangeSetSubmission(
      draft.changeSetId,
      fixture.projectId,
      "Network outcome unknown",
    );
    expect((await repository.getChangeSetSubmission(draft.changeSetId))?.status).toBe("submitting");
    await expect(
      repository.retryChangeSetSubmission(draft.changeSetId, fixture.projectId, fixture.operatorId),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("kind", "=", "change-set.submit")
      .executeTakeFirstOrThrow();
    await repository.failJob(job.id, "Connection lost", false);
    expect(await repository.getSubmissionStatus(fixture.projectId, "main")).toMatchObject({
      status: "failed",
      last_error: "Connection lost",
    });
    await repository.retryChangeSetSubmission(
      draft.changeSetId,
      fixture.projectId,
      fixture.operatorId,
    );
    const retried = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", job.id)
      .executeTakeFirstOrThrow();
    expect(retried).toMatchObject({ status: "queued", attempts: 0, payload: job.payload });
    await repository.discardRejectedCommit(draft.changeSetId, fixture.projectId);
    await repository.releaseChangeSetSubmission(
      draft.changeSetId,
      fixture.projectId,
      "Lease rejected",
    );
    await expect(
      repository.retryChangeSetSubmission(draft.changeSetId, fixture.projectId, fixture.operatorId),
    ).rejects.toBeInstanceOf(RevisionConflictError);
  });
  it("limits concurrent uploads per project and rejects outdated upload revisions", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      branch: "main",
      expectedRevision: 0,
      userId: fixture.operatorId,
    };
    await expect(repository.beginUpload({ ...input, expectedRevision: 1 })).rejects.toBeInstanceOf(
      RevisionConflictError,
    );
    for (let index = 0; index < 4; index++) await repository.beginUpload(input);
    await expect(repository.beginUpload(input)).rejects.toThrow("четыре загрузки");
  });
  it("moves an existing article atomically and allows reverting the move", async () => {
    const { projectId, operatorId } = await synchronizedProject();
    await repository.stageFiles({
      projectId,
      userId: operatorId,
      branch: "main",
      expectedRevision: 0,
      files: [
        { path: "docs/intro.md", content: null },
        { path: "docs/guide.md", content: "# Intro\n" },
      ],
    });
    const files = await repository.listDraftFiles(projectId, "main");
    expect(files.map((file) => [file.path, file.operation]).sort()).toEqual([
      ["docs/guide.md", "add"],
      ["docs/intro.md", "delete"],
    ]);
    await repository.stageFiles({
      projectId,
      userId: operatorId,
      branch: "main",
      expectedRevision: 1,
      files: [
        { path: "docs/intro.md", revert: true },
        { path: "docs/guide.md", revert: true },
      ],
    });
    expect(await repository.listDraftFiles(projectId, "main")).toEqual([]);
  });

  it("rejects a stale file operation without overwriting another editor", async () => {
    const { projectId, operatorId } = await synchronizedProject();
    const input = {
      projectId,
      userId: operatorId,
      branch: "main",
      expectedRevision: 0,
      files: [{ path: "docs/intro.md", content: "# Changed" }],
    };
    await repository.stageFiles(input);
    await expect(
      repository.stageFiles({ ...input, files: [{ path: "docs/intro.md", content: null }] }),
    ).rejects.toThrow(RevisionConflictError);
    expect((await repository.getDocument(projectId, "main", "docs/intro.md"))?.draft_content).toBe(
      "# Changed",
    );
  });

  it("rejects unsafe paths before recording a change", async () => {
    const { projectId, operatorId } = await synchronizedProject();
    await expect(
      repository.stageFiles({
        projectId,
        userId: operatorId,
        branch: "main",
        expectedRevision: 0,
        files: [{ path: "../secret", content: "bad" }],
      }),
    ).rejects.toThrow();
    expect(await repository.listDraftFiles(projectId, "main")).toEqual([]);
  });
});

describe("database connection", () => {
  it("requires a connection string", () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    expect(() => createDatabase()).toThrow("DATABASE_URL is required");
    if (previous !== undefined) process.env.DATABASE_URL = previous;
  });

  it("passes the readiness query on a working database", async () => {
    await expect(checkDatabase(database)).resolves.toBeUndefined();
  });

  it("creates and closes the shared database lazily", async () => {
    await closeDatabase();
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://pushdocs:pushdocs@127.0.0.1:1/pushdocs";
    const first = getDatabase();
    expect(getDatabase()).toBe(first);
    await closeDatabase();
    const second = getDatabase();
    expect(second).not.toBe(first);
    await closeDatabase();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
});

describe("domain events", () => {
  it("assigns increasing sequences and default payloads", async () => {
    const user = await repository.createUser({
      displayName: "Recipient",
      email: "recipient@example.test",
      passwordHash: "hash",
    });
    await expect(
      appendEvent(database, {
        entityId: "one",
        recipientUserId: user.id,
        revision: 1,
        type: "test.one",
      }),
    ).resolves.toBe(1);
    await expect(
      appendEvent(database, {
        entityId: "two",
        payload: { value: 2 },
        recipientUserId: user.id,
        revision: 2,
        type: "test.two",
      }),
    ).resolves.toBe(2);
    await expect(
      database
        .selectFrom("domain_events")
        .select(["sequence", "payload"])
        .orderBy("sequence")
        .execute(),
    ).resolves.toEqual([
      { payload: {}, sequence: 1 },
      { payload: { value: 2 }, sequence: 2 },
    ]);
  });
});

describe("installation bootstrap", () => {
  it("allows one operator to bootstrap the installation", async () => {
    await expect(repository.isBootstrapped()).resolves.toBe(false);
    const operator = await repository.createOperator({
      displayName: "Admin",
      email: "admin@example.test",
      passwordHash: "hash",
    });
    expect(operator.id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(repository.isBootstrapped()).resolves.toBe(true);
    await expect(
      repository.createOperator({
        displayName: "Other",
        email: "other@example.test",
        passwordHash: "hash",
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
  });
});

describe("users and sessions", () => {
  it("creates active users and finds them by email", async () => {
    const user = await repository.createUser({
      displayName: "Reader",
      email: "reader@example.test",
      passwordHash: "password-hash",
    });
    await expect(repository.findUserByEmail("reader@example.test")).resolves.toMatchObject({
      display_name: "Reader",
      id: user.id,
      status: "active",
    });
    await expect(repository.findUserByEmail("missing@example.test")).resolves.toBeUndefined();
  });

  it("creates, resolves, expires, and deletes sessions", async () => {
    const user = await repository.createUser({
      displayName: "Editor",
      email: "editor@example.test",
      passwordHash: "hash",
    });
    await database
      .updateTable("users")
      .set({ totp_secret: "encrypted" })
      .where("id", "=", user.id)
      .execute();
    await repository.createSession(user.id, "valid", new Date(Date.now() + 60_000), "full", true);
    await repository.createSession(user.id, "expired", new Date(Date.now() - 60_000));
    await expect(repository.findUserBySessionHash("valid")).resolves.toMatchObject({
      display_name: "Editor",
      id: user.id,
    });
    await expect(repository.findUserBySessionHash("expired")).resolves.toBeUndefined();
    await repository.deleteSession("valid");
    await expect(repository.findUserBySessionHash("valid")).resolves.toBeUndefined();
  });

  it("does not return blocked users", async () => {
    const user = await repository.createUser({
      displayName: "Blocked",
      email: "blocked@example.test",
      passwordHash: "hash",
    });
    await database
      .updateTable("users")
      .set({ status: "blocked" })
      .where("id", "=", user.id)
      .execute();
    await expect(repository.findUserByEmail("blocked@example.test")).resolves.toBeUndefined();
  });
});

describe("two-factor security", () => {
  beforeEach(() => vi.stubEnv("PUSHDOCS_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64")));

  async function pendingUser() {
    const user = await repository.createUser({
      displayName: "New",
      email: "new@example.test",
      passwordHash: "hash",
    });
    await repository.beginTotpSetup(user.id);
    const record = await repository.getSecurityUser(user.id);
    const secret = decryptSecret(record?.totp_pending_secret ?? "", `${user.id}:totp:pending`);
    return { ...user, secret };
  }

  it("blocks incomplete and password-only sessions from application access", async () => {
    const user = await pendingUser();
    for (const purpose of ["setup", "mfa", "full"] as const) {
      await repository.createSession(user.id, purpose, new Date(Date.now() + 60_000), purpose);
      expect(await repository.findUserBySessionHash(purpose)).toBeUndefined();
    }
    expect(await repository.getAuthenticationSession("setup")).toMatchObject({ purpose: "setup" });
    expect(await repository.consumeTotp(user.id, totpCode(user.secret, Date.now()), true)).toBe(
      true,
    );
    expect(await repository.getAuthenticationSession("setup")).toBeUndefined();
    await repository.createSession(
      user.id,
      "verified",
      new Date(Date.now() + 60_000),
      "full",
      true,
    );
    expect(await repository.findUserBySessionHash("verified")).toMatchObject({ id: user.id });
  });

  it("enables only after a valid code and rejects replay across sessions and actions", async () => {
    const user = await pendingUser();
    expect(await repository.consumeTotp(user.id, "invalid", true)).toBe(false);
    expect((await repository.getSecurityUser(user.id))?.totp_secret).toBeNull();
    const code = totpCode(user.secret, Date.now());
    expect(await repository.consumeTotp(user.id, code, true)).toBe(true);
    expect(await repository.consumeTotp(user.id, code)).toBe(false);
    expect((await repository.getSecurityUser(user.id))?.totp_pending_secret).toBeNull();
  });

  it("persists an account-wide attempt budget and expires setup secrets", async () => {
    const user = await pendingUser();
    for (let i = 0; i < 10; i++)
      expect(await repository.consumeTotp(user.id, "invalid", true)).toBe(false);
    expect(await repository.consumeTotp(user.id, totpCode(user.secret, Date.now()), true)).toBe(
      false,
    );
    await database
      .updateTable("users")
      .set({
        auth_window_at: new Date(Date.now() - 16 * 60_000),
        totp_pending_expires_at: new Date(0),
      })
      .where("id", "=", user.id)
      .execute();
    expect(await repository.consumeTotp(user.id, totpCode(user.secret, Date.now()), true)).toBe(
      false,
    );
    await repository.beginTotpSetup(user.id);
    expect(
      decryptSecret(
        (await repository.getSecurityUser(user.id))?.totp_pending_secret ?? "",
        `${user.id}:totp:pending`,
      ),
    ).not.toBe(user.secret);
  });

  it("retains legacy owner login until enrollment and revokes every session on password change", async () => {
    const user = await pendingUser();
    await database
      .updateTable("users")
      .set({ is_instance_operator: true, legacy_password_login: true })
      .where("id", "=", user.id)
      .execute();
    await repository.createSession(user.id, "legacy", new Date(Date.now() + 60_000));
    expect(await repository.findUserBySessionHash("legacy")).toBeTruthy();
    expect(await repository.consumeTotp(user.id, totpCode(user.secret, Date.now()), true)).toBe(
      true,
    );
    expect((await repository.getSecurityUser(user.id))?.legacy_password_login).toBe(false);
    await repository.createSession(user.id, "new", new Date(Date.now() + 60_000), "full", true);
    expect(await repository.changePassword(user.id, "wrong", "new-hash")).toBe(false);
    expect(await repository.changePassword(user.id, "hash", "new-hash")).toBe(true);
    expect(await repository.findUserBySessionHash("new")).toBeUndefined();
  });
});

describe("connections and projects", () => {
  it("creates and lists provider connections", async () => {
    const connection = await repository.createConnection({
      baseUrl: "https://github.com",
      kind: "github",
      name: "GitHub",
      secretEncrypted: "secret",
    });
    await expect(repository.getConnection(connection.id)).resolves.toMatchObject({
      base_url: "https://github.com",
      kind: "github",
      secret_encrypted: "secret",
    });
    await expect(repository.listConnections()).resolves.toEqual([
      expect.objectContaining({ id: connection.id, name: "GitHub" }),
    ]);
    await expect(repository.getConnection(randomUUID())).resolves.toBeUndefined();
  });

  it("creates a project with its administrator, grant, sync job, and event", async () => {
    const fixture = await projectFixture();
    await expect(
      repository.requireProjectAccess(fixture.operatorId, fixture.projectId),
    ).resolves.toEqual({
      projectId: fixture.projectId,
      role: "admin",
    });
    await expect(repository.getProjectSyncTarget(fixture.projectId)).resolves.toMatchObject({
      default_branch: "main",
      kind: "gitlab",
      provider_repository_id: "42",
      root_path: ".",
    });
    await expect(repository.listActiveProjectIds()).resolves.toEqual([fixture.projectId]);

    const jobs = await database.selectFrom("jobs").select(["kind", "payload"]).execute();
    expect(jobs).toEqual([{ kind: "project.sync", payload: { projectId: fixture.projectId } }]);
    const events = await database
      .selectFrom("domain_events")
      .select(["type", "project_id"])
      .execute();
    expect(events).toContainEqual({ project_id: fixture.projectId, type: "project.created" });
  });

  it("lists project summaries with review counts and attention status", async () => {
    const fixture = await projectFixture();
    await repository.replaceChangeRequests(fixture.projectId, [
      {
        checks: [],
        externalId: "7",
        headSha: "head",
        sourceBranch: "docs/update",
        state: "open",
        targetBranch: "main",
        title: "Update",
        url: "https://gitlab.test/mr/7",
      },
    ]);
    await expect(repository.listProjects(fixture.operatorId)).resolves.toEqual([
      expect.objectContaining({
        id: fixture.projectId,
        openChangeRequests: 1,
        provider: "gitlab",
        providerLabel: "GitLab",
        role: "admin",
        syncStatus: "current",
      }),
    ]);
    await expect(
      repository.getProjectForUser(fixture.operatorId, fixture.projectId),
    ).resolves.toMatchObject({
      id: fixture.projectId,
      openChangeRequests: 1,
      provider: "gitlab",
      role: "admin",
    });
    await expect(
      repository.getProjectForUser(randomUUID(), fixture.projectId),
    ).resolves.toBeUndefined();
    await repository.markProjectAttention(fixture.projectId);
    await expect(repository.listProjects(fixture.operatorId)).resolves.toEqual([
      expect.objectContaining({ syncStatus: "attention" }),
    ]);
  });

  it("enforces membership permissions without disclosing missing projects", async () => {
    const fixture = await projectFixture();
    const reader = await repository.createUser({
      displayName: "Reader",
      email: "reader@example.test",
      passwordHash: "hash",
    });
    await database
      .insertInto("project_memberships")
      .values({ project_id: fixture.projectId, role: "reader", user_id: reader.id })
      .execute();
    await expect(
      repository.requireProjectAccess(reader.id, fixture.projectId, "comment:create"),
    ).resolves.toMatchObject({ role: "reader" });
    await expect(
      repository.requireProjectAccess(reader.id, fixture.projectId, "document:write"),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(repository.requireProjectAccess(reader.id, randomUUID())).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("branches and imported documents", () => {
  it("refreshes menu metadata without changing the imported snapshot or its freshness", async () => {
    const fixture = await synchronizedProject();
    const before = (await repository.getBranchState(fixture.projectId, "main")).branch;
    await repository.ensureBranches(fixture.projectId, [
      { name: "main", sha: "remote-head", lastCommitAt: "2026-11-15T12:00:00Z" },
    ]);
    const after = (await repository.getBranchState(fixture.projectId, "main")).branch;
    expect(after).toMatchObject({
      head_commit_sha: before.head_commit_sha,
      base_commit_sha: before.base_commit_sha,
      updated_at: before.updated_at,
      remote_head_sha: "remote-head",
      last_commit_at: new Date("2026-11-15T12:00:00Z"),
    });
    await repository.ensureBranches(fixture.projectId, [{ name: "main", sha: "undated-head" }]);
    expect((await repository.getBranchState(fixture.projectId, "main")).branch).toMatchObject({
      remote_head_sha: "undated-head",
      last_commit_at: null,
    });
  });

  it("summarizes local reviews with open priority and numeric review numbers", async () => {
    const fixture = await projectFixture();
    await repository.ensureBranches(fixture.projectId, [
      { name: "merged", sha: "head", lastCommitAt: "2026-11-15T12:00:00Z" },
      { name: "open", sha: "head" },
      { name: "closed", sha: "head" },
      { name: "fork", sha: "head" },
      { name: "unknown", sha: "head" },
    ]);
    const review = {
      checks: [],
      externalId: "1",
      headSha: "head",
      sourceBranch: "merged",
      sourceBranchIsLocal: true,
      state: "merged" as const,
      targetBranch: "main",
      title: "Docs",
      url: "https://gitlab.test/mr/1",
    };
    await repository.replaceChangeRequests(fixture.projectId, [
      review,
      { ...review, sourceBranch: "open", externalId: "2", state: "open" },
      { ...review, sourceBranch: "open", externalId: "3", state: "open" },
      { ...review, sourceBranch: "open", externalId: "4" },
      { ...review, sourceBranch: "closed", externalId: "9" },
      { ...review, sourceBranch: "closed", externalId: "10", state: "closed" },
      { ...review, sourceBranch: "fork", externalId: "11", sourceBranchIsLocal: false },
      { ...review, sourceBranch: "unknown", externalId: "12", sourceBranchIsLocal: null },
    ]);
    const summaries = await repository.listBranchSummaries(fixture.projectId);
    expect(summaries).toHaveLength(5);
    expect(summaries[0]).toMatchObject({
      full_ref: "merged",
      lastCommitAt: "2026-11-15T12:00:00.000Z",
      review: { externalId: "1", state: "merged" },
      isCompleted: true,
    });
    expect(summaries.find((branch) => branch.full_ref === "open")).toMatchObject({
      review: { externalId: "3", state: "open" },
      isCompleted: false,
    });
    expect(summaries.find((branch) => branch.full_ref === "closed")).toMatchObject({
      review: { externalId: "10", state: "closed" },
      isCompleted: true,
    });
    for (const name of ["fork", "unknown"]) {
      expect(summaries.find((branch) => branch.full_ref === name)).toMatchObject({
        review: null,
        isCompleted: false,
      });
    }
    expect(await repository.listBranchSummaries(randomUUID())).toEqual([]);
  });

  it("keeps local work and operations visible for merged and closed reviews", async () => {
    const fixture = await projectFixture();
    const names = [
      "clean",
      "new-head",
      "draft",
      "upload",
      "operation",
      "empty",
      "published",
      "old-import",
      "closed",
      "closed-draft",
      "closed-operation",
    ];
    await repository.ensureBranches(
      fixture.projectId,
      names.map((name) => ({ name, sha: "merged-head" })),
    );
    await repository.replaceChangeRequests(
      fixture.projectId,
      names.map((name, index) => ({
        checks: [],
        externalId: String(index + 1),
        headSha: name.startsWith("closed") ? null : "merged-head",
        sourceBranch: name,
        sourceBranchIsLocal: true,
        state: name.startsWith("closed") ? "closed" : "merged",
        targetBranch: "main",
        title: name,
        url: "url",
      })),
    );
    await repository.ensureBranches(fixture.projectId, [{ name: "new-head", sha: "new-head" }]);
    await repository.enqueueBranchSync(fixture.projectId, "operation");
    await repository.enqueueBranchSync(fixture.projectId, "closed-operation");
    for (const name of ["draft", "upload", "empty", "closed-draft"]) {
      const { branch } = await repository.getBranchState(fixture.projectId, name);
      const changeSet = await database
        .insertInto("change_sets")
        .values({
          project_id: fixture.projectId,
          branch_context_id: branch.id,
          base_commit_sha: "merged-head",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (name === "draft" || name === "closed-draft")
        await database
          .insertInto("draft_files")
          .values({
            change_set_id: changeSet.id,
            author_user_id: fixture.operatorId,
            path: "docs/a.md",
            operation: "add",
            content: "New work",
          })
          .execute();
      if (name === "upload")
        await repository.recordAttachment({
          projectId: fixture.projectId,
          branch: name,
          mediaType: "image/png",
          originalName: "a.png",
          repositoryPath: "static/a.png",
          sha256: "digest",
          sizeBytes: 100,
          storageKey: "key",
        });
    }
    const published = (await repository.getBranchState(fixture.projectId, "published")).branch;
    await database
      .updateTable("branch_contexts")
      .set({ head_commit_sha: "locally-published-head", remote_head_sha: "locally-published-head" })
      .where("id", "=", published.id)
      .execute();
    const oldImport = (await repository.getBranchState(fixture.projectId, "old-import")).branch;
    await database
      .updateTable("branch_contexts")
      .set({ head_commit_sha: "older-imported-head" })
      .where("id", "=", oldImport.id)
      .execute();
    const summaries = await repository.listBranchSummaries(fixture.projectId);
    for (const name of names) {
      expect(summaries.find((branch) => branch.full_ref === name)?.isCompleted, name).toBe(
        ["clean", "empty", "old-import", "closed"].includes(name),
      );
    }
  });

  it("replaces a branch snapshot and updates an existing branch", async () => {
    const fixture = await synchronizedProject();
    await expect(repository.listBranches(fixture.projectId)).resolves.toEqual([
      expect.objectContaining({ full_ref: "main", head_commit_sha: "head-1" }),
    ]);
    await expect(repository.listDocuments(fixture.projectId, "main")).resolves.toEqual([
      {
        locale: "default",
        path: "docs/intro.md",
        status: "clean",
        title: "Intro",
        version: "current",
      },
    ]);
    await expect(
      repository.getDocument(fixture.projectId, "main", "docs/intro.md"),
    ).resolves.toMatchObject({
      head_commit_sha: "head-1",
      source_content: "# Intro\n",
      title: "Intro",
    });

    await repository.replaceImportedDocuments(fixture.projectId, "main", "head-2", [
      {
        content: "# Updated\n",
        contentHash: "hash-2",
        locale: "ru",
        path: "docs/updated.md",
        title: "Updated",
        version: "2",
      },
    ]);
    await expect(repository.listDocuments(fixture.projectId, "main")).resolves.toEqual([
      expect.objectContaining({ path: "docs/updated.md", title: "Updated" }),
    ]);
    await expect(
      repository.getDocument(fixture.projectId, "main", "docs/intro.md"),
    ).resolves.toBeUndefined();
  });

  it("distinguishes an unimported branch from an imported empty repository", async () => {
    const fixture = await projectFixture();
    const branch = await repository.ensureBranch(fixture.projectId, "docs/empty", "sha");
    await expect(repository.hasImportedBranch(branch.id)).resolves.toBe(false);
    await repository.replaceImportedDocuments(fixture.projectId, "docs/empty", "sha", [], []);
    await expect(repository.hasImportedBranch(branch.id)).resolves.toBe(true);
    const other = await repository.ensureBranch(fixture.projectId, "docs/other", "sha");
    await expect(repository.hasImportedBranch(other.id)).resolves.toBe(false);
  });

  it("ensures branches idempotently and queues branch work", async () => {
    const fixture = await projectFixture();
    const first = await repository.ensureBranch(fixture.projectId, "docs/update", "one");
    const second = await repository.ensureBranch(fixture.projectId, "docs/update", "two");
    expect(second.id).toBe(first.id);
    expect(second.head_commit_sha).toBe("one");
    await repository.ensureBranches(fixture.projectId, []);
    await repository.ensureBranches(fixture.projectId, [
      { name: "main", sha: "main-sha" },
      { name: "release", sha: "release-sha" },
    ]);
    await repository.ensureBranches(fixture.projectId, [{ name: "main", sha: "ignored" }]);
    await expect(repository.listBranches(fixture.projectId)).resolves.toHaveLength(3);
    await repository.enqueueBranchSync(fixture.projectId, "release");
    const queued = await database
      .selectFrom("jobs")
      .select(["kind", "payload"])
      .where("kind", "=", "branch.sync")
      .executeTakeFirstOrThrow();
    expect(queued.payload).toEqual({ branch: "release", projectId: fixture.projectId });
    const mergeInput = {
      projectId: fixture.projectId,
      branch: "docs/update",
      sourceBranch: "main",
      userId: fixture.operatorId,
    };
    const mergeId = await repository.enqueueBranchMerge(mergeInput);
    const mergePayload = await database
      .selectFrom("jobs")
      .select(["kind", "payload"])
      .where("id", "=", mergeId)
      .executeTakeFirstOrThrow();
    expect(mergePayload.kind).toBe("branch.merge");
    expect(mergePayload.payload).toEqual(mergeInput);
    await repository.enqueueBranchCreation({
      projectId: fixture.projectId,
      sourceBranch: "main",
      sourceSha: "main-sha",
      branch: "docs/new",
      userId: fixture.operatorId,
    });
    const creation = await database
      .selectFrom("jobs")
      .select(["kind", "payload"])
      .where("kind", "=", "branch.create")
      .executeTakeFirstOrThrow();
    expect(creation.payload).toEqual({
      projectId: fixture.projectId,
      sourceBranch: "main",
      sourceSha: "main-sha",
      branch: "docs/new",
      userId: fixture.operatorId,
    });
  });

  it("keeps the prepared branch merge immutable and rejects an expired worker lease", async () => {
    const fixture = await synchronizedProject();
    const id = await repository.enqueueBranchMerge({
      projectId: fixture.projectId,
      branch: "docs/task",
      sourceBranch: "main",
      userId: fixture.operatorId,
    });
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 1 })
      .where("id", "=", id)
      .execute();
    const prepared = {
      branch: "docs/task",
      parentSha: "a".repeat(40),
      sourceSha: "b".repeat(40),
      sha: "c".repeat(40),
      targetKey: "fixture-target",
    };
    await repository.savePreparedBranchMerge(id, 1, prepared);
    await repository.savePreparedBranchMerge(id, 1, {
      targetKey: prepared.targetKey,
      sha: prepared.sha,
      sourceSha: prepared.sourceSha,
      parentSha: prepared.parentSha,
      branch: prepared.branch,
    });
    await expect(
      repository.savePreparedBranchMerge(id, 1, { ...prepared, sha: "d".repeat(40) }),
    ).rejects.toThrow("уже сохранён");
    await database.updateTable("jobs").set({ attempts: 2 }).where("id", "=", id).execute();
    await expect(repository.savePreparedBranchMerge(id, 1, prepared)).rejects.toThrow(
      "другому обработчику",
    );
    const job = await database
      .selectFrom("jobs")
      .select("payload")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(job.payload).toMatchObject({ preparedMerge: prepared });
  });

  it("reuses a fresh branch cache and deduplicates a stale background refresh", async () => {
    const fixture = await synchronizedProject();
    await expect(
      repository.enqueueBranchSyncIfStale(fixture.projectId, "main"),
    ).resolves.toBeNull();
    await database
      .updateTable("branch_contexts")
      .set({ updated_at: new Date("2020-01-01T00:00:00Z") })
      .where("project_id", "=", fixture.projectId)
      .where("full_ref", "=", "main")
      .execute();

    const first = await repository.enqueueBranchSyncIfStale(fixture.projectId, "main");
    const second = await repository.enqueueBranchSyncIfStale(fixture.projectId, "main");

    expect(first).toBeTruthy();
    expect(second).toBe(first);
    await expect(
      database
        .selectFrom("jobs")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("kind", "=", "branch.sync")
        .where(sql<string>`payload->>'projectId'`, "=", fixture.projectId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ count: 1 });
  });

  it.each(["queued", "running"] as const)(
    "resumes the %s initial branch import",
    async (status) => {
      const fixture = await projectFixture();
      const first = await repository.ensureBranchImport(fixture.projectId, " docs/new ");
      await database
        .updateTable("jobs")
        .set({ status })
        .where("id", "=", first as string)
        .execute();
      expect(await repository.ensureBranchImport(fixture.projectId, "docs/new")).toBe(first);
      expect(await repository.enqueueBranchSyncIfStale(fixture.projectId, "docs/new")).toBe(first);
      const other = await repository.ensureBranchImport(fixture.projectId, "docs/other");
      expect(other).not.toBe(first);
      const jobs = await database
        .selectFrom("jobs")
        .select("payload")
        .where("kind", "=", "branch.sync")
        .execute();
      expect(jobs).toHaveLength(2);
      expect(jobs[0]?.payload).toEqual({ projectId: fixture.projectId, branch: "docs/new" });
    },
  );

  it("does not reimport a completed empty branch when an old loading page reconnects", async () => {
    const fixture = await projectFixture();
    const jobId = await repository.ensureBranchImport(fixture.projectId, "docs/empty");
    await repository.replaceImportedDocuments(fixture.projectId, "docs/empty", "sha", [], []);
    await repository.completeJob(jobId as string);
    expect(await repository.ensureBranchImport(fixture.projectId, "docs/empty")).toBeNull();
    const manual = await repository.enqueueBranchSync(fixture.projectId, "docs/empty");
    expect(manual).not.toBe(jobId);
    expect(await repository.ensureBranchImport(fixture.projectId, "docs/empty")).toBe(manual);
  });

  it("can retry a failed initial import and preserves explicit refresh requests", async () => {
    const fixture = await projectFixture();
    const failed = await repository.ensureBranchImport(fixture.projectId, "docs/new");
    await database
      .updateTable("jobs")
      .set({ status: "failed" })
      .where("id", "=", failed as string)
      .execute();
    const retry = await repository.ensureBranchImport(fixture.projectId, "docs/new");
    expect(retry).not.toBe(failed);
    const manual = await repository.enqueueBranchSync(fixture.projectId, "docs/new");
    expect(manual).not.toBe(retry);
  });

  it("adopts the import performed by an active branch creation", async () => {
    const fixture = await projectFixture();
    const jobId = await repository.enqueueBranchCreation({
      projectId: fixture.projectId,
      branch: "docs/new",
      sourceBranch: "main",
      sourceSha: "sha",
      userId: fixture.operatorId,
    });
    expect(await repository.ensureBranchImport(fixture.projectId, "docs/new")).toBe(jobId);
    expect(await repository.enqueueBranchSyncIfStale(fixture.projectId, "docs/new")).toBe(jobId);
    const jobs = await database
      .selectFrom("jobs")
      .select("id")
      .where("kind", "=", "branch.sync")
      .execute();
    expect(jobs).toHaveLength(0);
  });

  it("detects components and lets administrators replace their definitions", async () => {
    const fixture = await projectFixture();
    await repository.ensureProjectComponents(fixture.projectId, []);
    await repository.ensureProjectComponents(fixture.projectId, ["Callout", "Tabs.Group"]);
    await repository.ensureProjectComponents(fixture.projectId, ["Callout"]);
    await expect(repository.listProjectComponents(fixture.projectId)).resolves.toEqual([
      expect.objectContaining({ label: "Callout", name: "Callout", source: "detected" }),
      expect.objectContaining({ name: "Tabs.Group" }),
    ]);
    const component = await repository.createProjectComponent({
      description: "A warning box",
      label: "Warning",
      name: "Callout",
      projectId: fixture.projectId,
      snippet: '<Callout tone="warning" />',
    });
    expect(component.id).toBeTruthy();
    await expect(repository.listProjectComponents(fixture.projectId)).resolves.toContainEqual(
      expect.objectContaining({ label: "Warning", source: "manual" }),
    );
  });
});

describe("drafts and comments", () => {
  it("creates a new document and derives its title", async () => {
    const fixture = await synchronizedProject();
    await repository.createDraftDocument({
      branch: "main",
      content: "# New page\n",
      path: "docs/new-page.mdx",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await expect(repository.listDocuments(fixture.projectId, "main")).resolves.toContainEqual({
      locale: "default",
      path: "docs/new-page.mdx",
      status: "added",
      title: "New page",
      version: "current",
    });
    await expect(
      repository.getDocument(fixture.projectId, "main", "docs/new-page.mdx"),
    ).resolves.toMatchObject({
      draft_content: "# New page\n",
      source_content: "",
      title: "New page",
    });
  });

  it("uses a filename title and rejects missing branches or existing documents", async () => {
    const fixture = await synchronizedProject();
    await expect(
      repository.createDraftDocument({
        branch: "missing",
        content: "text",
        path: "docs/new.md",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      repository.createDraftDocument({
        branch: "main",
        content: "text",
        path: "docs/intro.md",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    await repository.createDraftDocument({
      branch: "main",
      content: "No heading",
      path: "docs/file_name.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await expect(
      repository.getDocument(fixture.projectId, "main", "docs/file_name.md"),
    ).resolves.toMatchObject({
      title: "file name",
    });
  });

  it("saves drafts with optimistic revisions", async () => {
    const fixture = await synchronizedProject();
    const first = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# First draft",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    expect(first.revision).toBe(1);
    const second = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Second draft",
      expectedRevision: 1,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    expect(second).toEqual({ changeSetId: first.changeSetId, revision: 2 });
    await expect(
      repository.saveDraft({
        baseCommitSha: "head-1",
        branch: "main",
        content: "# Stale draft",
        expectedRevision: 1,
        path: "docs/intro.md",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    await expect(repository.listDocuments(fixture.projectId, "main")).resolves.toContainEqual(
      expect.objectContaining({ path: "docs/intro.md", status: "modified" }),
    );
    await expect(repository.listDraftFiles(fixture.projectId, "main")).resolves.toContainEqual(
      expect.objectContaining({ path: "docs/intro.md", revision: 2 }),
    );
  });

  it("rejects saving a draft on a missing branch", async () => {
    const fixture = await projectFixture();
    await expect(
      repository.saveDraft({
        baseCommitSha: "head",
        branch: "missing",
        content: "text",
        expectedRevision: 0,
        path: "docs/a.md",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("creates anchored and document comments", async () => {
    const fixture = await synchronizedProject();
    const created = await repository.createComment({
      anchorQuote: "Intro",
      body: "Please expand this section",
      branch: "main",
      documentPath: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    expect(created.discussionId).toBeTruthy();
    await expect(
      repository.listComments(fixture.projectId, "main", "docs/intro.md"),
    ).resolves.toEqual([
      expect.objectContaining({
        anchor_quote: "Intro",
        author_name: "Admin",
        body: "Please expand this section",
        discussion_id: created.discussionId,
      }),
    ]);
    await expect(
      repository.createComment({
        anchorQuote: null,
        body: "Missing",
        branch: "missing",
        documentPath: "docs/intro.md",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("reviews and checks", () => {
  it("preserves cached reviews when upgrading a database that requires a head SHA", async () => {
    const fixture = await projectFixture();
    const review = {
      checks: [],
      externalId: "7",
      headSha: "old-head",
      sourceBranch: "docs/old",
      state: "open" as const,
      targetBranch: "stable",
      title: "Old MR",
      url: "https://gitlab.test/group/docs/-/merge_requests/7",
    };
    await repository.replaceChangeRequests(fixture.projectId, [review]);
    const branch = await repository.ensureBranch(fixture.projectId, "docs/old", "old-head");
    await sql`alter table branch_contexts drop column last_commit_at, drop column remote_head_sha`.execute(
      database,
    );
    await sql`alter table change_requests drop column source_branch_is_local`.execute(database);
    await sql`alter table change_requests alter column head_sha set not null`.execute(database);
    await sql`delete from kysely_migration where name in ('021-nullable-review-head-sha', '022-branch-menu-metadata', '023-rebase-resolution')`.execute(
      database,
    );

    await migrateToLatest(database);

    expect((await repository.getBranchState(fixture.projectId, "docs/old")).branch).toMatchObject({
      id: branch.id,
      head_commit_sha: "old-head",
      remote_head_sha: "old-head",
      last_commit_at: null,
    });
    await repository.ensureBranches(fixture.projectId, [{ name: "main", sha: "main-head" }]);
    await repository.replaceChangeRequests(fixture.projectId, [
      { ...review, state: "merged", sourceBranchIsLocal: true },
    ]);
    expect(
      (await repository.listBranchSummaries(fixture.projectId)).find(
        (summary) => summary.full_ref === "docs/old",
      ),
    ).toMatchObject({ isCompleted: true });
    await repository.replaceChangeRequests(fixture.projectId, [review]);
    expect(await repository.listChangeRequests(fixture.projectId, "open")).toEqual([
      expect.objectContaining({ external_id: "7", head_sha: "old-head" }),
    ]);
    await repository.replaceChangeRequests(fixture.projectId, [
      { ...review, headSha: null, state: "closed" },
    ]);
    expect(await repository.listChangeRequests(fixture.projectId, "open")).toEqual([]);
    expect(await repository.listChangeRequests(fixture.projectId, "closed")).toEqual([
      expect.objectContaining({ external_id: "7", head_sha: null }),
    ]);
  });

  it.each(["closed", "merged"] as const)(
    "updates a cached open review to %s when GitLab no longer returns its SHA",
    async (state) => {
      const fixture = await projectFixture();
      const initial = {
        checks: [
          {
            conclusion: "success" as const,
            durationMs: 1000,
            id: "old-preview",
            name: "preview:deploy",
            required: false,
            url: "https://preview.test/7",
          },
        ],
        externalId: "7",
        headSha: "old-head",
        sourceBranch: "docs/old",
        state: "open" as const,
        targetBranch: "stable",
        title: "Old MR",
        url: "https://gitlab.test/group/docs/-/merge_requests/7",
      };
      await repository.replaceChangeRequests(fixture.projectId, [initial]);
      const cached = (await repository.listChangeRequests(fixture.projectId, "open"))[0];
      const snapshot = [
        { ...initial, checks: [], headSha: null, state },
        { ...initial, externalId: "11", checks: [], headSha: null, state },
        { ...initial, externalId: "20", checks: [], headSha: "current-head" },
      ];

      await repository.replaceChangeRequests(fixture.projectId, snapshot);
      await repository.replaceChangeRequests(fixture.projectId, snapshot);

      expect(await repository.listChangeRequests(fixture.projectId, "open")).toEqual([
        expect.objectContaining({ external_id: "20", head_sha: "current-head" }),
      ]);
      expect(await repository.listChangeRequests(fixture.projectId, state)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: cached?.id, external_id: "7", head_sha: null, state }),
          expect.objectContaining({ external_id: "11", head_sha: null, state }),
        ]),
      );
      expect(await repository.listChangeRequests(fixture.projectId)).toHaveLength(3);
      expect(await repository.listChecks(cached?.id ?? "")).toEqual([]);
    },
  );

  it("clears old checks when an open review loses its head SHA", async () => {
    const fixture = await projectFixture();
    const review = {
      checks: [
        {
          conclusion: "success" as const,
          durationMs: null,
          id: "old-preview",
          name: "preview:deploy",
          required: false,
          url: null,
        },
      ],
      externalId: "7",
      headSha: "old-head",
      sourceBranch: "docs/update",
      state: "open" as const,
      targetBranch: "stable",
      title: "Docs",
      url: "https://gitlab.test/group/docs/-/merge_requests/7",
    };
    await repository.replaceChangeRequests(fixture.projectId, [review]);
    await repository.replaceChangeRequests(fixture.projectId, [{ ...review, headSha: null }]);
    const stored = (await repository.listChangeRequests(fixture.projectId, "open"))[0];
    expect(stored).toMatchObject({ external_id: "7", head_sha: null });
    expect(await repository.listChecks(stored?.id ?? "")).toEqual([]);
  });

  it("invalidates checks only when a single review refresh changes its head SHA", async () => {
    const fixture = await projectFixture();
    const failedCheck = {
      conclusion: "failure" as const,
      durationMs: null,
      id: "failed-check",
      name: "checks",
      required: true,
      url: null,
    };
    const review = {
      checks: [
        failedCheck,
        {
          conclusion: "success" as const,
          durationMs: null,
          id: "old-preview",
          name: "preview:deploy",
          required: false,
          url: "https://preview.test/1",
        },
      ],
      details: {
        headSha: "head-1",
        readiness: { state: "ready" as const, reason: null },
        labels: [],
        approvals: null,
        comments: [],
        commentsComplete: true,
      },
      externalId: "1",
      headSha: "head-1",
      sourceBranch: "docs/update",
      state: "open" as const,
      targetBranch: "main",
      title: "Update",
      url: "https://git.test/review/1",
    };
    const otherReview = { ...review, externalId: "2", sourceBranch: "docs/other" };
    await repository.replaceChangeRequests(fixture.projectId, [review, otherReview]);
    const stored = await repository.findOpenChangeRequestByBranch(fixture.projectId, "docs/update");
    const other = await repository.findOpenChangeRequestByBranch(fixture.projectId, "docs/other");
    if (!stored || !other) throw new Error("Missing review fixtures");
    const initialChecks = await repository.listChecks(stored.id);
    const otherChecks = await repository.listChecks(other.id);

    expect(await repository.upsertOpenReview({ ...review, projectId: fixture.projectId })).toEqual({
      id: stored.id,
    });
    expect(await repository.listChecks(stored.id)).toEqual(initialChecks);
    expect((await repository.listFailedCheckChangeRequestIds(fixture.projectId)).sort()).toEqual(
      [stored.id, other.id].sort(),
    );

    const updated = {
      ...review,
      headSha: "head-2",
      details: { ...review.details, headSha: "head-2" },
      title: "Updated review",
    };
    expect(await repository.upsertOpenReview({ ...updated, projectId: fixture.projectId })).toEqual(
      { id: stored.id },
    );
    expect(
      await repository.findOpenChangeRequestByBranch(fixture.projectId, "docs/update"),
    ).toMatchObject({ id: stored.id, head_sha: "head-2", title: "Updated review" });
    expect(await repository.listChecks(stored.id)).toEqual([]);
    expect(await repository.listChecks(other.id)).toEqual(otherChecks);
    expect(await repository.listChangeRequests(fixture.projectId, "open")).toHaveLength(2);
    expect(await repository.listFailedCheckChangeRequestIds(fixture.projectId)).toEqual([other.id]);

    await repository.replaceChangeRequests(fixture.projectId, [
      { ...updated, checks: [{ ...failedCheck, id: "current-failed-check" }] },
      otherReview,
    ]);
    expect(await repository.listChecks(stored.id)).toEqual([
      expect.objectContaining({ external_id: "current-failed-check", conclusion: "failure" }),
    ]);
    expect((await repository.listFailedCheckChangeRequestIds(fixture.projectId)).sort()).toEqual(
      [stored.id, other.id].sort(),
    );
  });

  it("lists open project reviews with CI failures, including allowed failures, and clears resolved errors", async () => {
    const fixture = await projectFixture();
    const check = {
      conclusion: "failure" as const,
      durationMs: null,
      id: "failed",
      name: "checks",
      required: true,
      url: null,
    };
    const review = {
      checks: [check],
      externalId: "required",
      headSha: "head-1",
      sourceBranch: "docs/update",
      state: "open" as const,
      targetBranch: "main",
      title: "Update",
      url: "https://git.test/review/1",
    };
    const snapshot = [
      review,
      {
        ...review,
        externalId: "optional",
        checks: [
          { ...check, required: false },
          { ...check, id: "another-failure", required: false },
        ],
      },
      ...(["success", "running", "skipped", "neutral"] as const).map((conclusion) => ({
        ...review,
        externalId: conclusion,
        checks: [{ ...check, conclusion }],
      })),
      { ...review, externalId: "empty", checks: [] },
      { ...review, externalId: "closed", state: "closed" as const },
      { ...review, externalId: "merged", state: "merged" as const },
      { ...review, externalId: "no-head", headSha: null },
    ];
    await repository.replaceChangeRequests(fixture.projectId, snapshot);
    const otherProject = await repository.createProject({
      connectionId: fixture.connectionId,
      defaultBranch: "main",
      name: "Other Docs",
      operatorUserId: fixture.operatorId,
      repositoryFullName: "acme/other-docs",
      repositoryProviderId: "43",
      repositoryUrl: "https://gitlab.example.test/acme/other-docs.git",
      rootPath: ".",
      slug: "other-docs",
    });
    await repository.replaceChangeRequests(otherProject.id, [review]);

    const reviews = await repository.listChangeRequests(fixture.projectId);
    const expectedIds = reviews
      .filter((row) => ["required", "optional"].includes(row.external_id))
      .map((row) => row.id);
    expect((await repository.listFailedCheckChangeRequestIds(fixture.projectId)).sort()).toEqual(
      expectedIds.sort(),
    );

    await repository.replaceChangeRequests(
      fixture.projectId,
      snapshot.map((row) => ({
        ...row,
        checks: row.checks.map((item) => ({ ...item, conclusion: "success" as const })),
      })),
    );
    expect(await repository.listFailedCheckChangeRequestIds(fixture.projectId)).toEqual([]);
  });

  it("replaces provider reviews and their checks", async () => {
    const fixture = await projectFixture();
    await repository.replaceChangeRequests(fixture.projectId, [
      {
        checks: [
          {
            conclusion: "success",
            durationMs: 1200,
            id: "check-1",
            name: "test",
            required: true,
            url: "https://ci.test/1",
          },
        ],
        details: {
          headSha: "head-1",
          readiness: { state: "blocked", reason: "not_approved" },
          labels: [{ name: "docs", color: "#abcdef" }],
          approvals: {
            required: 2,
            remaining: 1,
            reviewers: [{ name: "Anna", state: "approved" }],
          },
          comments: [
            { id: "note", author: "Anna", body: "Please fix", createdAt: "2026-09-15T09:00:00Z" },
          ],
          commentsComplete: true,
        },
        externalId: "1",
        headSha: "head-1",
        sourceBranch: "docs/update",
        state: "open",
        targetBranch: "main",
        title: "Update",
        url: "https://git.test/review/1",
      },
    ]);
    const review = (await repository.listChangeRequests(fixture.projectId))[0];
    expect(review).toMatchObject({
      external_id: "1",
      state: "open",
      title: "Update",
      details: {
        readiness: { state: "blocked", reason: "not_approved" },
        labels: [{ name: "docs", color: "#abcdef" }],
        approvals: { remaining: 1 },
        comments: [{ body: "Please fix" }],
        commentsComplete: true,
      },
    });
    await expect(repository.listChangeRequests(fixture.projectId, "open")).resolves.toHaveLength(1);
    await expect(repository.listChecks(review?.id ?? "")).resolves.toEqual([
      expect.objectContaining({ conclusion: "success", external_id: "check-1", required: true }),
    ]);

    await repository.replaceChangeRequests(fixture.projectId, []);
    await expect(repository.listChangeRequests(fixture.projectId, "open")).resolves.toEqual([]);
    await expect(repository.listChangeRequests(fixture.projectId)).resolves.toEqual([
      expect.objectContaining({ external_id: "1", state: "closed" }),
    ]);
  });

  it("updates an existing review and removes old checks", async () => {
    const fixture = await projectFixture();
    const initial = {
      checks: [
        {
          conclusion: "running" as const,
          durationMs: null,
          id: "old",
          name: "old",
          required: true,
          url: null,
        },
      ],
      details: {
        headSha: "head-1",
        readiness: { state: "ready" as const, reason: null },
        labels: [],
        approvals: null,
        comments: [],
        commentsComplete: true,
      },
      externalId: "2",
      headSha: "head-1",
      sourceBranch: "docs",
      state: "open" as const,
      targetBranch: "main",
      title: "Old title",
      url: "old-url",
    };
    await repository.replaceChangeRequests(fixture.projectId, [initial]);
    await repository.replaceChangeRequests(fixture.projectId, [
      {
        ...initial,
        details: null,
        checks: [],
        headSha: "head-2",
        state: "merged",
        title: "New title",
      },
    ]);
    const review = (await repository.listChangeRequests(fixture.projectId))[0];
    expect(review).toMatchObject({
      details: null,
      head_sha: "head-2",
      state: "merged",
      title: "New title",
    });
    await expect(repository.listChecks(review?.id ?? "")).resolves.toEqual([]);
  });
});

describe("attachments and submissions", () => {
  it("records ready attachments in the branch change set", async () => {
    const fixture = await synchronizedProject();
    const attachment = await repository.recordAttachment({
      branch: "main",
      mediaType: "image/png",
      originalName: "diagram.png",
      projectId: fixture.projectId,
      repositoryPath: "static/img/diagram.png",
      sha256: "sha256",
      sizeBytes: 42,
      storageKey: `${fixture.projectId}/diagram.png`,
    });
    expect(attachment).toMatchObject({ original_name: "diagram.png", status: "ready" });
    await expect(repository.listAttachments(fixture.projectId)).resolves.toEqual([
      expect.objectContaining({
        branch: "main",
        repository_path: "static/img/diagram.png",
        size_bytes: 42,
      }),
    ]);
    await expect(
      repository.recordAttachment({
        branch: "missing",
        mediaType: "image/png",
        originalName: "bad.png",
        projectId: fixture.projectId,
        repositoryPath: "static/img/bad.png",
        sha256: "bad",
        sizeBytes: 1,
        storageKey: `${fixture.projectId}/bad.png`,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("keeps local draft content and its original base when receiving upstream files", async () => {
    const fixture = await synchronizedProject();
    await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# My draft",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.replaceImportedDocuments(
      fixture.projectId,
      "main",
      "head-2",
      [
        {
          path: "docs/intro.md",
          content: "# Remote change",
          contentHash: "hash",
          locale: "default",
          version: "current",
          title: "Remote",
        },
      ],
      ["docs/intro.md"],
    );
    const state = await repository.listWorkingFiles(fixture.projectId, "main");
    expect(state.files[0]?.content).toBe("# My draft");
    expect(state.branch.head_commit_sha).toBe("head-2");
    expect(state.changeSet?.base_commit_sha).toBe("head-1");
  });

  it("tracks pull and review jobs without exposing another project's jobs", async () => {
    const fixture = await projectFixture();
    const jobId = await repository.enqueueBranchSync(fixture.projectId, "main");
    expect(await repository.getProjectJob(fixture.projectId, jobId)).toMatchObject({
      status: "queued",
    });
    expect(await repository.getProjectJob(randomUUID(), jobId)).toBeUndefined();
    const reviewJob = await repository.enqueueReviewCreation(
      fixture.projectId,
      "docs/update",
      "Guide",
      fixture.operatorId,
    );
    expect(await repository.getProjectJob(fixture.projectId, reviewJob)).toMatchObject({
      status: "queued",
    });
  });

  it("moves drafts and attachments to a new review branch without modifying the original imported files", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Review draft",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.recordAttachment({
      branch: "main",
      mediaType: "image/png",
      originalName: "a.png",
      projectId: fixture.projectId,
      repositoryPath: "static/img/a.png",
      sha256: "hash",
      sizeBytes: 10,
      storageKey: "stored/a.png",
    });
    const before = await repository.listWorkingFiles(fixture.projectId, "main");
    await repository.queueChangeSetSubmission({
      changeSetId: draft.changeSetId,
      createReview: true,
      newBranch: "docs/review",
      message: "Review draft",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    const source = await repository.listWorkingFiles(fixture.projectId, "main");
    expect(source.changeSet).toBeUndefined();
    expect(source.files[0]?.content).toBe(before.files[0]?.baseContent);
    const target = await repository.getChangeSetSubmission(draft.changeSetId);
    expect(target).toMatchObject({
      branch: "docs/review",
      status: "submitting",
      attachments: [{ repository_path: "static/img/a.png", storage_key: "stored/a.png" }],
    });
    expect(target?.files[0]?.ours_content).toBe("# Review draft");
  });

  it("retries a new-branch submission after branch creation failed before preparing a commit", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Draft",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.queueChangeSetSubmission({
      changeSetId: draft.changeSetId,
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      createReview: true,
      newBranch: "docs/retry",
      message: "New review",
    });
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("kind", "=", "change-set.submit")
      .executeTakeFirstOrThrow();
    await repository.failJob(job.id, "Network unavailable", false);
    await repository.releaseChangeSetSubmission(
      draft.changeSetId,
      fixture.projectId,
      "Network unavailable",
    );
    await repository.retryChangeSetSubmission(
      draft.changeSetId,
      fixture.projectId,
      fixture.operatorId,
    );
    expect((await repository.getChangeSetSubmission(draft.changeSetId))?.status).toBe("submitting");
    const retried = await database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", job.id)
      .executeTakeFirstOrThrow();
    expect(retried).toMatchObject({ status: "queued", payload: job.payload });
  });

  it("rejects an existing destination branch without moving drafts", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Draft",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.ensureBranch(fixture.projectId, "docs/existing", "head-1");
    await expect(
      repository.queueChangeSetSubmission({
        changeSetId: draft.changeSetId,
        createReview: true,
        newBranch: "docs/existing",
        message: "Draft",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    expect((await repository.listWorkingFiles(fixture.projectId, "main")).changeSet?.status).toBe(
      "open",
    );
  });

  it("starts the next edit with the published content before the background import finishes", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Published",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.markChangeSetSubmitted({
      changeSetId: draft.changeSetId,
      projectId: fixture.projectId,
      commitSha: "head-2",
      commitUrl: "url",
    });
    const state = await repository.listWorkingFiles(fixture.projectId, "main");
    expect(state.branch).toMatchObject({ remote_head_sha: "head-2", last_commit_at: null });
    expect(state.files.find((file) => file.path === "docs/intro.md")).toMatchObject({
      content: "# Published",
      baseContent: "# Published",
      status: "clean",
    });
    await repository.stageFiles({
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      branch: "main",
      expectedRevision: 0,
      files: [{ path: "docs/intro.md", content: "# Next edit" }],
    });
    const next = await repository.listWorkingFiles(fixture.projectId, "main");
    expect(next.changeSet?.base_commit_sha).toBe("head-2");
    expect(next.files.find((file) => file.path === "docs/intro.md")?.baseContent).toBe(
      "# Published",
    );
  });

  it("queues an open change set and exposes the complete submission", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Changed",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.recordAttachment({
      branch: "main",
      mediaType: "image/png",
      originalName: "a.png",
      projectId: fixture.projectId,
      repositoryPath: "static/img/a.png",
      sha256: "image-hash",
      sizeBytes: 10,
      storageKey: "stored/a.png",
    });
    await repository.queueChangeSetSubmission({
      changeSetId: draft.changeSetId,
      createReview: true,
      message: "Update docs",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      attachments: [{ repository_path: "static/img/a.png", storage_key: "stored/a.png" }],
      branch: "main",
      files: [expect.objectContaining({ ours_content: "# Changed", path: "docs/intro.md" })],
      status: "submitting",
    });
    await expect(
      repository.queueChangeSetSubmission({
        changeSetId: draft.changeSetId,
        createReview: false,
        message: "Again",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    await expect(repository.getChangeSetSubmission(randomUUID())).resolves.toBeUndefined();
  });

  it("rejects a missing change set submission", async () => {
    const fixture = await projectFixture();
    await expect(
      repository.queueChangeSetSubmission({
        changeSetId: randomUUID(),
        createReview: false,
        message: "Missing",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("marks a submission complete and queues a fresh branch import", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Changed",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.markChangeSetSubmitted({
      changeSetId: draft.changeSetId,
      commitSha: "head-2",
      commitUrl: "https://git.test/commit/head-2",
      projectId: fixture.projectId,
    });
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      status: "submitted",
    });
    await expect(repository.listBranches(fixture.projectId)).resolves.toContainEqual(
      expect.objectContaining({ head_commit_sha: "head-2" }),
    );
    const job = await database
      .selectFrom("jobs")
      .select(["kind", "payload"])
      .where("kind", "=", "branch.sync")
      .executeTakeFirstOrThrow();
    expect(job.payload).toEqual({ branch: "main", projectId: fixture.projectId });
  });

  it("releases a failed submission once and records a bounded error", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Changed",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.queueChangeSetSubmission({
      changeSetId: draft.changeSetId,
      createReview: false,
      message: "Update",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.releaseChangeSetSubmission(
      draft.changeSetId,
      fixture.projectId,
      "x".repeat(800),
    );
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      status: "open",
    });
    await repository.releaseChangeSetSubmission(draft.changeSetId, fixture.projectId, "ignored");
    const failedEvents = await database
      .selectFrom("domain_events")
      .select(["payload"])
      .where("type", "=", "change-set.failed")
      .execute();
    expect(failedEvents).toHaveLength(1);
    const payload = failedEvents[0]?.payload as { error: string } | undefined;
    expect(payload?.error).toHaveLength(500);
  });
});

describe("conflict resolution", () => {
  it.each(["ours", "theirs"] as const)(
    "resolves binary conflicts with %s without converting bytes into text",
    async (resolution) => {
      const fixture = await synchronizedProject();
      await repository.recordAttachment({
        projectId: fixture.projectId,
        branch: "main",
        repositoryPath: "static/image.png",
        originalName: "image.png",
        mediaType: "image/png",
        sizeBytes: 3,
        sha256: "ours",
        storageKey: "fixture/image",
      });
      const attachment = (await repository.listAttachments(fixture.projectId))[0]!;
      await repository.markChangeSetConflicted(
        attachment.change_set_id,
        fixture.projectId,
        "head-2",
        [
          {
            kind: "binary",
            path: "static/image.png",
            baseContent: "base-hash",
            oursContent: "ours-hash",
            theirsContent: "theirs-hash",
          },
        ],
      );
      const conflict = (await repository.listConflicts(fixture.projectId, "main"))[0]!;
      await expect(
        repository.resolveConflict({
          conflictId: conflict.id,
          projectId: fixture.projectId,
          resolution: "manual",
          resolvedContent: "not bytes",
        }),
      ).rejects.toThrow();
      await repository.resolveConflict({
        conflictId: conflict.id,
        projectId: fixture.projectId,
        resolution,
        resolvedContent: "",
      });
      expect(await repository.listAttachments(fixture.projectId)).toHaveLength(
        resolution === "ours" ? 1 : 0,
      );
      const submission = await repository.getChangeSetSubmission(attachment.change_set_id);
      expect(submission).toMatchObject({ status: "open", base_commit_sha: "head-2", files: [] });
      await expect(
        repository.resolveConflict({
          conflictId: conflict.id,
          projectId: fixture.projectId,
          resolution,
          resolvedContent: "",
        }),
      ).rejects.toThrow();
    },
  );
  it("records a conflicted change set even when no file conflict remains", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Ours",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.markChangeSetConflicted(draft.changeSetId, fixture.projectId, "head-2", []);
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      status: "conflicted",
    });
  });

  it.each([
    ["ours", "# Ours", "modify"],
    ["theirs", "# Theirs", "modify"],
    ["manual", "# Combined", "modify"],
  ] as const)(
    "resolves a conflict with %s content",
    async (resolution, expectedContent, operation) => {
      const fixture = await synchronizedProject();
      const draft = await repository.saveDraft({
        baseCommitSha: "head-1",
        branch: "main",
        content: "# Ours",
        expectedRevision: 0,
        path: "docs/intro.md",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      });
      await repository.markChangeSetConflicted(draft.changeSetId, fixture.projectId, "head-2", [
        {
          baseContent: "# Intro\n",
          oursContent: "# Ours",
          path: "docs/intro.md",
          theirsContent: "# Theirs",
        },
      ]);
      const conflict = (await repository.listConflicts(fixture.projectId, "main"))[0];
      expect(conflict).toMatchObject({ ours_content: "# Ours", theirs_head_sha: "head-2" });
      await repository.resolveConflict({
        conflictId: conflict?.id ?? "",
        projectId: fixture.projectId,
        resolution,
        resolvedContent: "# Combined",
      });
      await expect(repository.listConflicts(fixture.projectId, "main")).resolves.toEqual([]);
      await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
        base_commit_sha: "head-2",
        files: [expect.objectContaining({ operation, ours_content: expectedContent })],
        status: "open",
      });
    },
  );

  it("turns a removed upstream file into an added draft and supports deletion", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Ours",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.markChangeSetConflicted(draft.changeSetId, fixture.projectId, "head-2", [
      { baseContent: null, oursContent: "# Ours", path: "docs/intro.md", theirsContent: null },
    ]);
    let conflict = (await repository.listConflicts(fixture.projectId, "main"))[0];
    await repository.resolveConflict({
      conflictId: conflict?.id ?? "",
      projectId: fixture.projectId,
      resolution: "ours",
      resolvedContent: "",
    });
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      files: [expect.objectContaining({ operation: "add" })],
    });

    await repository.markChangeSetConflicted(draft.changeSetId, fixture.projectId, "head-3", [
      { baseContent: "# Base", oursContent: "# Ours", path: "docs/intro.md", theirsContent: null },
    ]);
    conflict = (await repository.listConflicts(fixture.projectId, "main"))[0];
    await repository.resolveConflict({
      conflictId: conflict?.id ?? "",
      projectId: fixture.projectId,
      resolution: "theirs",
      resolvedContent: "",
    });
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      files: [expect.objectContaining({ operation: "delete", ours_content: null })],
    });
  });

  it("keeps the change set conflicted until every file is resolved", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Ours",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await database
      .insertInto("draft_files")
      .values({
        author_user_id: fixture.operatorId,
        change_set_id: draft.changeSetId,
        content: "# Other",
        operation: "modify",
        path: "docs/other.md",
      })
      .execute();
    await repository.markChangeSetConflicted(draft.changeSetId, fixture.projectId, "head-2", [
      { baseContent: "A", oursContent: "B", path: "docs/intro.md", theirsContent: "C" },
      { baseContent: "A", oursContent: "B", path: "docs/other.md", theirsContent: "C" },
    ]);
    const conflicts = await repository.listConflicts(fixture.projectId, "main");
    await repository.resolveConflict({
      conflictId: conflicts[0]?.id ?? "",
      projectId: fixture.projectId,
      resolution: "manual",
      resolvedContent: "D",
    });
    await expect(repository.listConflicts(fixture.projectId, "main")).resolves.toHaveLength(2);
    await expect(repository.getChangeSetSubmission(draft.changeSetId)).resolves.toMatchObject({
      status: "conflicted",
    });
  });

  it("rejects an unknown conflict", async () => {
    const fixture = await projectFixture();
    await expect(
      repository.resolveConflict({
        conflictId: randomUUID(),
        projectId: fixture.projectId,
        resolution: "manual",
        resolvedContent: "text",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("invitations and members", () => {
  it("accepts an invitation only for its matching user", async () => {
    const fixture = await projectFixture();
    const reader = await repository.createUser({
      displayName: "Reader",
      email: "reader@example.test",
      passwordHash: "hash",
    });
    const other = await repository.createUser({
      displayName: "Other",
      email: "other@example.test",
      passwordHash: "hash",
    });
    const created = await repository.createInvitation({
      email: "reader@example.test",
      invitedByUserId: fixture.operatorId,
      projectId: fixture.projectId,
      role: "reader",
      tokenHash: "invitation-hash",
    });
    expect(created.expires_at.getTime()).toBeGreaterThan(Date.now());
    await expect(repository.getInvitation("invitation-hash")).resolves.toMatchObject({
      email: "reader@example.test",
      project_name: "Product Docs",
      role: "reader",
    });
    await expect(repository.acceptInvitation("invitation-hash", other.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(repository.acceptInvitation("invitation-hash", reader.id)).resolves.toEqual({
      projectId: fixture.projectId,
    });
    await expect(repository.getInvitation("invitation-hash")).resolves.toBeUndefined();
    await expect(repository.listMembers(fixture.projectId)).resolves.toEqual([
      expect.objectContaining({ display_name: "Admin", role: "admin" }),
      expect.objectContaining({ display_name: "Reader", role: "reader" }),
    ]);
  });

  it("updates an existing membership when a new invitation is accepted", async () => {
    const fixture = await projectFixture();
    const member = await repository.createUser({
      displayName: "Member",
      email: "member@example.test",
      passwordHash: "hash",
    });
    await database
      .insertInto("project_memberships")
      .values({ project_id: fixture.projectId, role: "reader", user_id: member.id })
      .execute();
    await repository.createInvitation({
      email: "member@example.test",
      invitedByUserId: fixture.operatorId,
      projectId: fixture.projectId,
      role: "editor",
      tokenHash: "upgrade",
    });
    await repository.acceptInvitation("upgrade", member.id);
    await expect(
      repository.requireProjectAccess(member.id, fixture.projectId),
    ).resolves.toMatchObject({
      role: "editor",
    });
  });
});

describe("job lifecycle", () => {
  it("reports the retry budget of a continued rebase without exposing its payload", async () => {
    const fixture = await projectFixture();
    const job = await database
      .insertInto("jobs")
      .values({
        kind: "branch.update",
        attempts: 12,
        status: "running",
        payload: { projectId: fixture.projectId, retryBaseAttempt: 11, privateValue: "secret" },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await repository.getProjectJob(fixture.projectId, job.id)).toEqual({
      status: "running",
      last_error: null,
      attempt: 1,
      maxAttempts: 2,
      branchUpdateOperation: true,
      progress: null,
      progressCounts: null,
    });
    await repository.failJob(job.id, "Git fetch failed", true, 12);
    expect(await repository.getProjectJob(fixture.projectId, job.id)).toMatchObject({
      status: "queued",
      attempt: 1,
      maxAttempts: 2,
      last_error: "Git fetch failed",
    });
  });

  it("persists operation stages without exposing payloads or accepting stale worker updates", async () => {
    const fixture = await projectFixture();
    const jobId = await repository.enqueueBranchCreation({
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      sourceBranch: "main",
      sourceSha: "head",
      branch: "docs/new",
    });
    await repository.updateJobProgress(jobId, 0, "creating-branch");
    expect(await repository.getProjectJob(fixture.projectId, jobId)).toMatchObject({
      progress: null,
    });
    await database
      .updateTable("jobs")
      .set({ status: "running", attempts: 1 })
      .where("id", "=", jobId)
      .execute();
    await repository.updateJobProgress(jobId, 1, "checking-source");
    expect(await repository.getProjectJob(fixture.projectId, jobId)).toEqual({
      status: "running",
      last_error: null,
      attempt: 1,
      maxAttempts: 2,
      progress: "checking-source",
      progressCounts: null,
    });
    await repository.updateJobProgress(jobId, 0, "importing-documents");
    expect(await repository.getProjectJob(fixture.projectId, jobId)).toMatchObject({
      progress: "checking-source",
    });
    await repository.updateJobProgress(jobId, 1, "importing-documents", {
      completed: 12,
      total: 25,
    });
    expect(await repository.getProjectJob(fixture.projectId, jobId)).toMatchObject({
      progress: "importing-documents",
      progressCounts: { completed: 12, total: 25 },
    });
    expect(await repository.getProjectJob(randomUUID(), jobId)).toBeUndefined();
    const job = await database
      .selectFrom("jobs")
      .select("payload")
      .where("id", "=", jobId)
      .executeTakeFirstOrThrow();
    expect(job.payload).toMatchObject({
      branch: "docs/new",
      projectId: fixture.projectId,
      sourceSha: "head",
    });
  });

  it("recovers an expired lease and ignores acknowledgements from its old worker", async () => {
    await projectFixture();
    const first = (await repository.claimNextJob())!;
    await database
      .updateTable("jobs")
      .set({ locked_at: new Date(0) })
      .where("id", "=", first.id)
      .execute();
    const recovered = (await repository.claimNextJob())!;
    expect(recovered).toMatchObject({ id: first.id, attempts: 2 });
    await repository.completeJob(first.id, first.attempts);
    await repository.failJob(first.id, "stale", false, first.attempts);
    expect(await repository.heartbeatJob(first.id, first.attempts)).toBe(false);
    expect(await repository.heartbeatJob(recovered.id, recovered.attempts)).toBe(true);
    expect(
      (
        await database
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", first.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("running");
    await repository.completeJob(recovered.id, recovered.attempts);
    await expect(repository.claimNextJob()).resolves.toBeUndefined();
  });
  it("claims, completes, retries, and permanently fails jobs", async () => {
    const fixture = await projectFixture();
    const first = await repository.claimNextJob();
    expect(first).toMatchObject({ attempts: 1, kind: "project.sync", status: "running" });
    await repository.completeJob(first?.id ?? "");
    await expect(repository.claimNextJob()).resolves.toBeUndefined();

    await repository.enqueueBranchSync(fixture.projectId, "main");
    const retry = await repository.claimNextJob();
    await repository.failJob(retry?.id ?? "", "temporary", true);
    await expect(repository.claimNextJob()).resolves.toBeUndefined();
    await database
      .updateTable("jobs")
      .set({ available_at: new Date(Date.now() - 1000) })
      .where("id", "=", retry?.id ?? "")
      .execute();
    const secondAttempt = await repository.claimNextJob();
    expect(secondAttempt?.attempts).toBe(2);
    await repository.failJob(secondAttempt?.id ?? "", "x".repeat(5000), false);
    const failed = await database
      .selectFrom("jobs")
      .select(["last_error", "status"])
      .where("id", "=", secondAttempt?.id ?? "")
      .executeTakeFirstOrThrow();
    expect(failed.status).toBe("failed");
    expect(failed.last_error).toHaveLength(4000);
  });
});

describe("live preview lifecycle", () => {
  it("keeps a preview for one hour after leaving, cancels the timer on return and resets it on the next exit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-09T10:00:00Z"));
    try {
      const fixture = await synchronizedProject();
      const input = {
        projectId: fixture.projectId,
        branch: "main",
        userId: fixture.operatorId,
        clientId: randomUUID(),
        portFrom: 43000,
        portTo: 43001,
      };
      const session = await repository.acquirePreview(input);
      await repository.releasePreview(session.id, fixture.operatorId, input.clientId, 3_600_000);
      expect((await repository.listProjectPreviews(fixture.projectId))[0]?.idleStopAt).toEqual(
        new Date("2026-10-09T11:00:00Z"),
      );
      expect(
        await repository.heartbeatPreview(session.id, fixture.operatorId, input.clientId),
      ).toBe(false);
      vi.setSystemTime(new Date("2026-10-09T10:10:00Z"));
      await repository.releasePreview(session.id, fixture.operatorId, input.clientId, 3_600_000);
      expect((await repository.listProjectPreviews(fixture.projectId))[0]?.idleStopAt).toEqual(
        new Date("2026-10-09T11:00:00Z"),
      );
      vi.setSystemTime(new Date("2026-10-09T10:30:00Z"));
      const returned = { ...input, clientId: randomUUID() };
      expect(await repository.attachPreview(returned)).toMatchObject({
        id: session.id,
        desired_state: "running",
      });
      expect((await repository.listProjectPreviews(fixture.projectId))[0]?.idleStopAt).toBeNull();
      vi.setSystemTime(new Date("2026-10-09T10:45:00Z"));
      await repository.heartbeatPreview(session.id, fixture.operatorId, returned.clientId);
      await repository.releasePreview(session.id, fixture.operatorId, returned.clientId, 3_600_000);
      expect((await repository.listProjectPreviews(fixture.projectId))[0]?.idleStopAt).toEqual(
        new Date("2026-10-09T11:45:00Z"),
      );
      vi.setSystemTime(new Date("2026-10-09T11:44:59Z"));
      await repository.reconcilePreviewLeases();
      expect((await repository.getPreviewSession(fixture.projectId, "main"))?.desired_state).toBe(
        "running",
      );
      vi.setSystemTime(new Date("2026-10-09T11:45:01Z"));
      await repository.reconcilePreviewLeases();
      expect((await repository.getPreviewSession(fixture.projectId, "main"))?.desired_state).toBe(
        "stopped",
      );
      expect(await repository.attachPreview(returned)).toBeUndefined();
      expect(await repository.attachPreview({ ...returned, branch: "uncreated" })).toBeUndefined();
      await repository.acquirePreview(returned);
      await repository.stopPreview(fixture.projectId, "main");
      await repository.releasePreview(session.id, fixture.operatorId, returned.clientId, 3_600_000);
      expect((await repository.getPreviewSession(fixture.projectId, "main"))?.desired_state).toBe(
        "stopped",
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps active tabs alive and schedules an hour of grace after a lost browser heartbeat", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    };
    const session = await repository.acquirePreview(input);
    const second = randomUUID();
    await repository.acquirePreview({ ...input, clientId: second });
    await repository.releasePreview(session.id, fixture.operatorId, input.clientId, 3_600_000);
    expect((await repository.listProjectPreviews(fixture.projectId))[0]?.idleStopAt).toBeNull();
    const expired = new Date(Date.now() - 1000);
    await database
      .updateTable("preview_leases")
      .set({ expires_at: expired })
      .where("client_id", "=", second)
      .execute();
    await repository.reconcilePreviewLeases();
    expect((await repository.getPreviewSession(fixture.projectId, "main"))?.desired_state).toBe(
      "running",
    );
    const lease = await database
      .selectFrom("preview_leases")
      .selectAll()
      .where("client_id", "=", second)
      .executeTakeFirstOrThrow();
    expect(lease.released_at).toEqual(expired);
    expect(lease.expires_at.getTime() - expired.getTime()).toBe(3_600_000);
  });
  it("shares one session and stops it only after the last browser lease is released", async () => {
    const fixture = await synchronizedProject();
    const first = await repository.acquirePreview({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    });
    const secondClient = randomUUID();
    const second = await repository.acquirePreview({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      clientId: secondClient,
      portFrom: 43000,
      portTo: 43001,
    });
    expect(second).toMatchObject({ id: first.id, port: 43000, desired_state: "running" });

    const firstLease = await database
      .selectFrom("preview_leases")
      .select("client_id")
      .where("session_id", "=", first.id)
      .where("client_id", "!=", secondClient)
      .executeTakeFirstOrThrow();
    await repository.releasePreview(first.id, fixture.operatorId, firstLease.client_id);
    expect(await repository.getPreviewSession(fixture.projectId, "main")).toMatchObject({
      desired_state: "running",
    });
    await repository.releasePreview(first.id, fixture.operatorId, secondClient);
    expect(await repository.getPreviewSession(fixture.projectId, "main")).toMatchObject({
      desired_state: "stopped",
    });
  });

  it("expires abandoned leases and allows a failed session to be queued again", async () => {
    const fixture = await synchronizedProject();
    const clientId = randomUUID();
    const session = await repository.acquirePreview({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      clientId,
      portFrom: 43000,
      portTo: 43000,
    });
    await database
      .updateTable("preview_leases")
      .set({ expires_at: new Date(0) })
      .where("session_id", "=", session.id)
      .execute();
    await repository.reconcilePreviewLeases();
    expect(await repository.getPreviewSession(fixture.projectId, "main")).toMatchObject({
      desired_state: "stopped",
    });
    await repository.updatePreviewSession(session.id, { status: "failed" });
    const retried = await repository.acquirePreview({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43000,
    });
    expect(retried).toMatchObject({ desired_state: "running", status: "queued" });
  });
});

describe("working tree projection", () => {
  it("includes repository paths, draft additions, modifications and deletions", async () => {
    const fixture = await synchronizedProject();
    await repository.replaceImportedDocuments(
      fixture.projectId,
      "main",
      "head-1",
      [
        {
          path: "docs/intro.md",
          content: "# Intro\n",
          contentHash: "hash",
          title: "Intro",
          locale: "default",
          version: "current",
        },
      ],
      ["docs/intro.md", "static/img/a.png"],
    );
    const input = {
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      branch: "main",
      expectedRevision: 0,
    };
    expect(
      (await repository.listWorkingFiles(fixture.projectId, "main")).branch.repository_paths,
    ).toContain("static/img/a.png");
    await repository.stageFiles({
      ...input,
      files: [
        { path: "docs/intro.md", content: "# Changed" },
        { path: "docs/new.md", content: "# New" },
      ],
    });
    let tree = await repository.listWorkingFiles(fixture.projectId, "main");
    expect(tree.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "docs/intro.md",
          status: "modify",
          baseContent: "# Intro\n",
          content: "# Changed",
        }),
        expect.objectContaining({ path: "docs/new.md", status: "add", title: "New" }),
      ]),
    );
    await repository.stageFiles({
      ...input,
      expectedRevision: 1,
      files: [
        { path: "docs/intro.md", content: null },
        { path: "static/img/a.png", content: null },
      ],
    });
    tree = await repository.listWorkingFiles(fixture.projectId, "main");
    expect(tree.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "docs/intro.md", status: "delete", content: "" }),
        expect.objectContaining({ path: "static/img/a.png", status: "delete", content: "" }),
      ]),
    );
    await expect(repository.getBranchState(fixture.projectId, "missing")).rejects.toThrow(
      "Branch not found",
    );
  });
  it("rejects a replaced change set even when its revision matches", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      branch: "main",
      expectedRevision: 0,
      files: [{ path: "docs/intro.md", content: "# Changed" }],
    };
    const saved = await repository.stageFiles(input);
    await expect(
      repository.stageFiles({
        ...input,
        expectedRevision: saved.revision,
        expectedChangeSetId: "another-set",
        files: [{ path: "docs/intro.md", content: "# Restored" }],
      }),
    ).rejects.toThrow(RevisionConflictError);
    expect(
      (await repository.getWorkingFile(fixture.projectId, "main", "docs/intro.md"))?.content,
    ).toBe("# Changed");
    await repository.stageFiles({
      ...input,
      expectedRevision: saved.revision,
      expectedChangeSetId: saved.changeSetId,
      files: [{ path: "docs/intro.md", content: "# Restored" }],
    });
    expect(
      (await repository.getWorkingFile(fixture.projectId, "main", "docs/intro.md"))?.content,
    ).toBe("# Restored");
  });

  it("rejects malformed operations and collisions without partial application", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      branch: "main",
      expectedRevision: 0,
    };
    await expect(repository.stageFiles({ ...input, files: [] })).rejects.toThrow("Empty");
    await expect(
      repository.stageFiles({ ...input, files: [{ path: "docs/a" }, { path: "docs/a" }] }),
    ).rejects.toThrow("duplicate");
    await expect(repository.stageFiles({ ...input, files: [{ path: "docs/a" }] })).rejects.toThrow(
      "content required",
    );
    await expect(
      repository.stageFiles({
        ...input,
        files: [{ path: "docs/intro.md", content: "# overwrite", createOnly: true }],
      }),
    ).rejects.toThrow("уже существует");
    expect((await repository.listWorkingFiles(fixture.projectId, "main")).files[0]?.content).toBe(
      "# Intro\n",
    );
  });
  it("replaces a deleted repository image at the same path and clears its deletion atomically", async () => {
    const fixture = await synchronizedProject();
    const path = "static/img/a.png";
    await repository.replaceImportedDocuments(fixture.projectId, "main", "head-1", [], [path]);
    await repository.stageFiles({
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      branch: "main",
      expectedRevision: 0,
      files: [{ path, content: null }],
    });
    expect((await repository.listWorkingFiles(fixture.projectId, "main")).files).toEqual(
      expect.arrayContaining([expect.objectContaining({ path, status: "delete" })]),
    );
    await repository.recordAttachment({
      branch: "main",
      projectId: fixture.projectId,
      repositoryPath: path,
      originalName: "a.png",
      mediaType: "image/png",
      sizeBytes: 1,
      sha256: "a".repeat(64),
      storageKey: "replacement",
      expectedRevision: 1,
      createOnly: false,
    });
    expect(
      (await repository.listWorkingFiles(fixture.projectId, "main")).files.some(
        (file) => file.path === path && file.status === "delete",
      ),
    ).toBe(false);
    expect(await repository.listAttachmentsForBranch(fixture.projectId, "main")).toEqual([
      expect.objectContaining({ repository_path: path, sha256: "a".repeat(64) }),
    ]);
  });
  it("never overwrites existing uploads or file-directory collisions in create-only mode", async () => {
    const fixture = await synchronizedProject();
    const input = {
      branch: "main",
      projectId: fixture.projectId,
      mediaType: "image/png",
      originalName: "a.png",
      repositoryPath: "docs/images/a.png",
      sha256: "a".repeat(64),
      sizeBytes: 1,
      storageKey: "asset",
      expectedRevision: 0,
      createOnly: true,
    };
    await repository.recordAttachment(input);
    await expect(repository.recordAttachment({ ...input, expectedRevision: 1 })).rejects.toThrow(
      "Путь уже занят",
    );
    await expect(
      repository.recordAttachment({
        ...input,
        repositoryPath: "docs/intro.md/a.png",
        expectedRevision: 1,
      }),
    ).rejects.toThrow("Путь уже занят");
    await expect(
      repository.recordAttachment({ ...input, repositoryPath: "docs", expectedRevision: 1 }),
    ).rejects.toThrow("Путь уже занят");
    await expect(
      repository.stageFiles({
        projectId: fixture.projectId,
        userId: fixture.operatorId,
        branch: "main",
        expectedRevision: 1,
        files: [{ path: input.repositoryPath, content: "replace", createOnly: true }],
      }),
    ).rejects.toThrow("уже существует");
    expect(
      (await repository.listAttachments(fixture.projectId)).filter(
        (item) => item.repository_path === input.repositoryPath,
      ),
    ).toHaveLength(1);
  });
  it("rejects stale uploads and uploads to a submitting change set", async () => {
    const fixture = await synchronizedProject();
    const input = {
      branch: "main",
      projectId: fixture.projectId,
      mediaType: "image/png",
      originalName: "a.png",
      repositoryPath: "static/img/a.png",
      sha256: "a".repeat(64),
      sizeBytes: 1,
      storageKey: "asset",
      expectedRevision: 0,
    };
    await repository.recordAttachment(input);
    await expect(repository.recordAttachment(input)).rejects.toThrow("обновился");
    const state = await repository.getBranchState(fixture.projectId, "main");
    await database
      .updateTable("change_sets")
      .set({ status: "submitting" })
      .where("id", "=", state.changeSet?.id ?? "")
      .execute();
    await expect(repository.recordAttachment({ ...input, expectedRevision: 1 })).rejects.toThrow(
      "недоступен",
    );
  });
});

it("manages project access without allowing the last administrator to disappear", async () => {
  const fixture = await projectFixture();
  const editor = await database
    .insertInto("users")
    .values({
      display_name: "Editor",
      email: "editor@example.test",
      password_hash: "hash",
      is_instance_operator: false,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await database
    .insertInto("project_memberships")
    .values({ project_id: fixture.projectId, user_id: editor.id, role: "editor" })
    .execute();
  await expect(
    repository.manageMember({
      actorId: editor.id,
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      role: "reader",
    }),
  ).rejects.toThrow();
  await expect(
    repository.manageMember({
      actorId: fixture.operatorId,
      projectId: fixture.projectId,
      userId: fixture.operatorId,
      role: null,
    }),
  ).rejects.toThrow("последнего администратора");
  await repository.manageMember({
    actorId: fixture.operatorId,
    projectId: fixture.projectId,
    userId: editor.id,
    role: "admin",
  });
  await repository.manageMember({
    actorId: editor.id,
    projectId: fixture.projectId,
    userId: fixture.operatorId,
    role: null,
  });
  expect((await repository.listMembers(fixture.projectId)).map((member) => member.id)).toEqual([
    editor.id,
  ]);
});
it("revokes only invitations in the permitted project", async () => {
  const fixture = await projectFixture();
  const invitation = await repository.createInvitation({
    projectId: fixture.projectId,
    invitedByUserId: fixture.operatorId,
    email: "new@example.test",
    role: "reader",
    tokenHash: "invite-test-hash",
  });
  expect(await repository.listInvitations(fixture.projectId)).toHaveLength(1);
  await expect(
    repository.revokeInvitation(randomUUID(), fixture.projectId, invitation.id),
  ).rejects.toThrow();
  expect(await repository.listInvitations(fixture.projectId)).toHaveLength(1);
  await repository.revokeInvitation(fixture.operatorId, fixture.projectId, invitation.id);
  expect(await repository.listInvitations(fixture.projectId)).toHaveLength(0);
  expect(await repository.getInvitation("invite-test-hash")).toBeUndefined();
});

describe("repository edge projections", () => {
  it("covers optional administration defaults, shared repositories, and unlocked job updates", async () => {
    const fixture = await projectFixture();
    await database
      .updateTable("projects")
      .set({ status: "attention" })
      .where("id", "=", fixture.projectId)
      .execute();
    expect((await repository.listProjects(fixture.operatorId))[0]?.syncStatus).toBe("attention");
    expect(
      (await repository.getProjectForUser(fixture.operatorId, fixture.projectId))?.syncStatus,
    ).toBe("attention");
    const second = await repository.createProject({
      connectionId: fixture.connectionId,
      defaultBranch: "main",
      name: "Second",
      operatorUserId: fixture.operatorId,
      repositoryFullName: "acme/docs",
      repositoryProviderId: "42",
      repositoryUrl: "https://gitlab.example.test/acme/docs.git",
      rootPath: "",
      slug: "second",
    });
    await repository.updateProject({
      defaultBranch: "main",
      name: "Second",
      projectId: second.id,
      rootPath: "",
      slug: "second",
    });
    await repository.deleteProject(fixture.projectId);
    expect(await repository.getProjectSettings(second.id)).toBeTruthy();
    const completed = await repository.enqueueReviewsSync(second.id);
    await repository.completeJob(completed);
    const failed = await repository.enqueueReviewsSync(second.id);
    await repository.failJob(failed, "failed", false);
  });

  it("projects draft-only, deleted, localized, and imported working files", async () => {
    const fixture = await synchronizedProject();
    await repository.stageFiles({
      branch: "main",
      expectedRevision: 0,
      files: [
        { path: "docs/intro.md", content: null },
        { path: "i18n/fr/new.md", content: "Body without heading" },
      ],
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    const changed = await repository.listChangedWorkingFiles(fixture.projectId, "main");
    expect(changed.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "docs/intro.md", content: "" }),
        expect.objectContaining({ path: "i18n/fr/new.md", locale: "fr" }),
      ]),
    );
    await expect(
      repository.getWorkingFile(fixture.projectId, "main", "i18n/fr/new.md"),
    ).resolves.toMatchObject({
      baseContent: "",
      locale: "fr",
      status: "add",
      title: "new",
      version: "current",
    });
    await repository.stageFiles({
      branch: "main",
      expectedRevision: 1,
      files: [{ path: "i18n/fr/new.md", revert: true }],
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await expect(
      repository.getWorkingFile(fixture.projectId, "main", "docs/intro.md"),
    ).resolves.toMatchObject({ content: "", baseContent: "# Intro\n", status: "delete" });
  });

  it("allocates every VPN slot and rejects connections beyond the limit", async () => {
    const plain = await repository.createConnection({
      baseUrl: "https://plain.test",
      kind: "gitlab",
      name: "Plain",
      secretEncrypted: "secret",
    });
    await repository.updateConnection({
      baseUrl: "https://plain.test",
      connectionId: plain.id,
      name: "Plain",
      vpnProfileEncrypted: "profile",
    });
    for (let slot = 2; slot <= 4; slot++) {
      const connection = await repository.createConnection({
        baseUrl: `https://vpn-${slot}.test`,
        kind: "gitlab",
        name: `VPN ${slot}`,
        secretEncrypted: "secret",
        vpnProfileEncrypted: "profile",
      });
      expect((await repository.getConnection(connection.id))?.vpn_slot).toBe(slot);
    }
    await expect(
      repository.createConnection({
        baseUrl: "https://vpn-5.test",
        kind: "gitlab",
        name: "VPN 5",
        secretEncrypted: "secret",
        vpnProfileEncrypted: "profile",
      }),
    ).rejects.toThrow("VPN_CONNECTION_LIMIT");
    const another = await repository.createConnection({
      baseUrl: "https://another.test",
      kind: "gitlab",
      name: "Another",
      secretEncrypted: "secret",
    });
    await expect(
      repository.updateConnection({
        baseUrl: "https://another.test",
        connectionId: another.id,
        name: "Another",
        vpnProfileEncrypted: "profile",
      }),
    ).rejects.toThrow("VPN_CONNECTION_LIMIT");
  });

  it("reports missing administration targets", async () => {
    const missing = randomUUID();
    await expect(
      repository.updateConnection({
        baseUrl: "https://missing.test",
        connectionId: missing,
        name: "Missing",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(repository.deleteConnection(missing)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      repository.updateProject({
        defaultBranch: "main",
        name: "Missing",
        projectId: missing,
        rootPath: ".",
        slug: "missing",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(repository.deleteProject(missing)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("returns empty working projections and queues review synchronization", async () => {
    const fixture = await synchronizedProject();
    await expect(
      repository.listChangedWorkingFiles(fixture.projectId, "main"),
    ).resolves.toMatchObject({
      changeSet: undefined,
      files: [],
    });
    await expect(
      repository.getWorkingFile(fixture.projectId, "main", "docs/missing.md"),
    ).resolves.toBeUndefined();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Temporary",
      expectedRevision: 0,
      path: "docs/temporary.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.stageFiles({
      branch: "main",
      expectedRevision: 1,
      files: [{ path: "docs/temporary.md", revert: true }],
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await expect(
      repository.listChangedWorkingFiles(fixture.projectId, "main"),
    ).resolves.toMatchObject({
      changeSet: { id: draft.changeSetId },
      files: [],
    });
    await expect(repository.enqueueReviewsSync(fixture.projectId)).resolves.toEqual(
      expect.any(String),
    );
    await expect(
      repository.getSubmissionStatus(fixture.projectId, "missing"),
    ).resolves.toBeUndefined();
    await expect(
      repository.getSubmissionStatus(fixture.projectId, "main"),
    ).resolves.toBeUndefined();
  });

  it("finds open reviews and lists attachments by branch and change set", async () => {
    const fixture = await synchronizedProject();
    await repository.replaceChangeRequests(fixture.projectId, [
      {
        checks: [],
        externalId: "review-1",
        headSha: "head-2",
        sourceBranch: "docs/update",
        state: "open",
        targetBranch: "main",
        title: "Update",
        url: "https://git.test/review/1",
      },
    ]);
    await expect(
      repository.findOpenChangeRequestByBranch(fixture.projectId, "docs/update"),
    ).resolves.toMatchObject({ external_id: "review-1" });
    await repository.recordAttachment({
      branch: "main",
      mediaType: "image/png",
      originalName: "asset.png",
      projectId: fixture.projectId,
      repositoryPath: "static/asset.png",
      sha256: "hash",
      sizeBytes: 1,
      storageKey: "stored/asset",
    });
    await expect(
      repository.listAttachmentsForBranch(fixture.projectId, "main"),
    ).resolves.toHaveLength(1);
    await expect(
      repository.listAttachmentsForChangeSet(
        fixture.projectId,
        (await repository.getBranchState(fixture.projectId, "main")).changeSet?.id ?? "",
      ),
    ).resolves.toHaveLength(1);
  });

  it("validates submission branches, draft attachment collisions, and missing members", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# New",
      expectedRevision: 0,
      path: "docs/new.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.stageFiles({
      branch: "main",
      expectedRevision: 1,
      files: [{ path: "docs/another.md", content: "# Another", createOnly: true }],
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await expect(
      repository.recordAttachment({
        branch: "main",
        createOnly: true,
        expectedRevision: 2,
        mediaType: "image/png",
        originalName: "nested.png",
        projectId: fixture.projectId,
        repositoryPath: "docs/new.md/nested.png",
        sha256: "hash",
        sizeBytes: 1,
        storageKey: "stored/nested",
      }),
    ).rejects.toThrow("Путь уже занят");
    await expect(
      repository.queueChangeSetSubmission({
        changeSetId: randomUUID(),
        createReview: false,
        message: "Missing",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      repository.queueChangeSetSubmission({
        changeSetId: draft.changeSetId,
        createReview: false,
        message: "New branch",
        newBranch: "docs/no-review",
        projectId: fixture.projectId,
        userId: fixture.operatorId,
      }),
    ).rejects.toThrow("требует создания");
    await expect(
      repository.manageMember({
        actorId: randomUUID(),
        projectId: fixture.projectId,
        role: "reader",
        userId: fixture.operatorId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      repository.manageMember({
        actorId: fixture.operatorId,
        projectId: fixture.projectId,
        role: "reader",
        userId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("blocks submission retries during uploads and for completed change sets", async () => {
    const fixture = await synchronizedProject();
    const draft = await repository.saveDraft({
      baseCommitSha: "head-1",
      branch: "main",
      content: "# Edit",
      expectedRevision: 0,
      path: "docs/intro.md",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.queueChangeSetSubmission({
      changeSetId: draft.changeSetId,
      createReview: false,
      message: "Edit",
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    const job = await database
      .selectFrom("jobs")
      .selectAll()
      .where("kind", "=", "change-set.submit")
      .executeTakeFirstOrThrow();
    await repository.failJob(job.id, "failed", false);
    const { branch } = await repository.getBranchState(fixture.projectId, "main");
    await database
      .insertInto("upload_leases")
      .values({
        branch_context_id: branch.id,
        expires_at: new Date(Date.now() + 60_000),
        project_id: fixture.projectId,
      })
      .execute();
    await expect(
      repository.retryChangeSetSubmission(draft.changeSetId, fixture.projectId, fixture.operatorId),
    ).rejects.toThrow("загрузка");
    await database
      .deleteFrom("upload_leases")
      .where("project_id", "=", fixture.projectId)
      .execute();
    await database
      .updateTable("change_sets")
      .set({ status: "submitted" })
      .where("id", "=", draft.changeSetId)
      .execute();
    await expect(
      repository.retryChangeSetSubmission(draft.changeSetId, fixture.projectId, fixture.operatorId),
    ).rejects.toThrow("не ожидает повтора");
  });

  it("applies submitted deletions and ready attachment paths to the cached branch", async () => {
    const fixture = await synchronizedProject();
    const staged = await repository.stageFiles({
      branch: "main",
      expectedRevision: 0,
      files: [{ path: "docs/intro.md", content: null }],
      projectId: fixture.projectId,
      userId: fixture.operatorId,
    });
    await repository.recordAttachment({
      branch: "main",
      expectedRevision: 1,
      mediaType: "image/png",
      originalName: "asset.png",
      projectId: fixture.projectId,
      repositoryPath: "static/asset.png",
      sha256: "hash",
      sizeBytes: 1,
      storageKey: "stored/asset",
    });
    await repository.markChangeSetSubmitted({
      changeSetId: staged.changeSetId,
      commitSha: "head-2",
      commitUrl: "https://git.test/commit/head-2",
      projectId: fixture.projectId,
    });
    const { branch } = await repository.getBranchState(fixture.projectId, "main");
    expect(branch.repository_paths).not.toContain("docs/intro.md");
    expect(branch.repository_paths).toContain("static/asset.png");
  });
});

describe("collaborative documents", () => {
  it("merges concurrent operations and stages the converged text for Git", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      branch: "main",
      path: "docs/intro.md",
      userId: fixture.operatorId,
    };
    const opened = await repository.exchangeDocument(input);
    const alice = new Y.Doc();
    const bob = new Y.Doc();
    Y.applyUpdate(alice, Buffer.from(opened.update, "base64"));
    Y.applyUpdate(bob, Buffer.from(opened.update, "base64"));
    const vector = Y.encodeStateVector(alice);
    alice.getText("source").insert(0, "Alice\n");
    bob.getText("source").insert(bob.getText("source").length, "Bob\n");
    const first = await repository.exchangeDocument({
      ...input,
      epoch: opened.epoch,
      update: Buffer.from(Y.encodeStateAsUpdate(alice, vector)).toString("base64"),
    });
    const second = await repository.exchangeDocument({
      ...input,
      epoch: opened.epoch,
      update: Buffer.from(Y.encodeStateAsUpdate(bob, vector)).toString("base64"),
    });
    Y.applyUpdate(alice, Buffer.from(second.update, "base64"));
    Y.applyUpdate(bob, Buffer.from(second.update, "base64"));
    expect(alice.getText("source").toString()).toBe("Alice\n# Intro\nBob\n");
    expect(bob.getText("source").toString()).toBe("Alice\n# Intro\nBob\n");
    expect((await repository.listWorkingFiles(fixture.projectId, "main")).files[0]?.content).toBe(
      "Alice\n# Intro\nBob\n",
    );
    expect(second.revision).toBe(first.revision + 1);
    alice.destroy();
    bob.destroy();
  });
});

it("replays updates idempotently and ignores revisions changed by other files", async () => {
  const fixture = await synchronizedProject();
  const input = {
    projectId: fixture.projectId,
    branch: "main",
    path: "docs/intro.md",
    userId: fixture.operatorId,
  };
  const opened = await repository.exchangeDocument(input);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(opened.update, "base64"));
  const vector = Y.encodeStateVector(doc);
  doc.getText("source").insert(0, "Mine\n");
  await repository.stageFiles({
    ...input,
    expectedRevision: 0,
    files: [{ path: "docs/other.md", content: "Other" }],
  });
  const update = Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString("base64");
  const saved = await repository.exchangeDocument({ ...input, epoch: opened.epoch, update });
  const repeated = await repository.exchangeDocument({ ...input, epoch: opened.epoch, update });
  expect(repeated.content).toBe("Mine\n# Intro\n");
  expect(repeated.revision).toBe(saved.revision);
  const restarted = new PushDocsRepository(database);
  expect((await restarted.exchangeDocument(input)).content).toBe("Mine\n# Intro\n");
  doc.destroy();
});
it("rejects an old editing epoch after an external revert without resurrecting the draft", async () => {
  const fixture = await synchronizedProject();
  const input = {
    projectId: fixture.projectId,
    branch: "main",
    path: "docs/intro.md",
    userId: fixture.operatorId,
  };
  const opened = await repository.exchangeDocument(input);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(opened.update, "base64"));
  doc.getText("source").insert(0, "Mine\n");
  const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  const saved = await repository.exchangeDocument({ ...input, epoch: opened.epoch, update });
  await repository.stageFiles({
    ...input,
    expectedRevision: saved.revision,
    files: [{ path: input.path, revert: true }],
  });
  await expect(
    repository.exchangeDocument({ ...input, epoch: opened.epoch, update }),
  ).rejects.toThrow("вне совместного редактора");
  expect((await repository.listWorkingFiles(input.projectId, input.branch)).files[0]?.content).toBe(
    "# Intro\n",
  );
  const fresh = await repository.exchangeDocument(input);
  expect(fresh.epoch).not.toBe(opened.epoch);
  doc.destroy();
});
it("isolates branches and refuses operations from readers or unknown project users", async () => {
  const fixture = await synchronizedProject();
  await repository.replaceImportedDocuments(fixture.projectId, "docs/other", "head-2", [
    {
      content: "Other branch",
      contentHash: "h2",
      locale: "default",
      path: "docs/intro.md",
      title: "Intro",
      version: "current",
    },
  ]);
  const input = {
    projectId: fixture.projectId,
    branch: "main",
    path: "docs/intro.md",
    userId: fixture.operatorId,
  };
  const opened = await repository.exchangeDocument(input);
  const other = await repository.exchangeDocument({ ...input, branch: "docs/other" });
  expect(other.content).toBe("Other branch");
  expect(other.epoch).not.toBe(opened.epoch);
  await expect(
    repository.exchangeDocument({
      ...input,
      branch: "docs/other",
      epoch: opened.epoch,
      update: opened.update,
    }),
  ).rejects.toThrow("вне совместного редактора");
  await database
    .updateTable("project_memberships")
    .set({ role: "reader" })
    .where("project_id", "=", fixture.projectId)
    .where("user_id", "=", fixture.operatorId)
    .execute();
  expect((await repository.exchangeDocument(input)).content).toBe("# Intro\n");
  await expect(
    repository.exchangeDocument({ ...input, epoch: opened.epoch, update: opened.update }),
  ).rejects.toThrow("document:write");
  await expect(repository.exchangeDocument({ ...input, userId: randomUUID() })).rejects.toThrow(
    "Project not found",
  );
});
it("does not accept malformed operations, deleted documents or edits during submission", async () => {
  const fixture = await synchronizedProject();
  const input = {
    projectId: fixture.projectId,
    branch: "main",
    path: "docs/intro.md",
    userId: fixture.operatorId,
  };
  const opened = await repository.exchangeDocument(input);
  await expect(
    repository.exchangeDocument({ ...input, epoch: opened.epoch, update: "invalid!" }),
  ).rejects.toThrow("Некорректные");
  const staged = await repository.stageFiles({
    ...input,
    expectedRevision: 0,
    files: [{ path: input.path, content: null }],
  });
  await expect(
    repository.exchangeDocument({ ...input, epoch: opened.epoch, update: opened.update }),
  ).rejects.toThrow("удалён");
  await repository.stageFiles({
    ...input,
    expectedRevision: staged.revision,
    files: [{ path: input.path, revert: true }],
  });
  await database
    .updateTable("change_sets")
    .set({ status: "submitting" })
    .where("id", "=", staged.changeSetId)
    .execute();
  await expect(
    repository.exchangeDocument({ ...input, epoch: opened.epoch, update: opened.update }),
  ).rejects.toThrow("приостановлено");
});

describe("per-user unread comments", () => {
  it("excludes own messages, persists exact read receipts and keeps simultaneous new comments unread", async () => {
    const fixture = await synchronizedProject();
    const reader = await repository.createUser({
      displayName: "Reader",
      email: "reader@example.test",
      passwordHash: "hash",
    });
    await database
      .insertInto("project_memberships")
      .values({ project_id: fixture.projectId, user_id: reader.id, role: "reader" })
      .execute();
    const input = {
      projectId: fixture.projectId,
      branch: "main",
      documentPath: "docs/intro.md",
      anchorQuote: null,
    };
    const first = await repository.createComment({
      ...input,
      body: "First",
      userId: fixture.operatorId,
    });
    await repository.createComment({ ...input, body: "My message", userId: reader.id });
    const foreign = await repository.createComment({
      ...input,
      documentPath: "docs/other.md",
      body: "Other file",
      userId: fixture.operatorId,
    });
    expect(
      (
        await repository.listCommentReadState(reader.id, fixture.projectId, "main", "docs/intro.md")
      ).map((comment) => [comment.body, comment.unread]),
    ).toEqual([
      ["First", true],
      ["My message", false],
    ]);
    const arrived = await repository.createComment({
      ...input,
      body: "Arrived during read",
      userId: fixture.operatorId,
    });
    const readInput = {
      userId: reader.id,
      projectId: fixture.projectId,
      branch: "main",
      documentPath: "docs/intro.md",
      commentIds: [first.id, foreign.id],
    };
    expect(await repository.markCommentsRead(readInput)).toEqual([first.id]);
    expect(await repository.markCommentsRead(readInput)).toEqual([first.id]);
    const state = await new PushDocsRepository(database).listCommentReadState(
      reader.id,
      fixture.projectId,
      "main",
      "docs/intro.md",
    );
    expect(state.find((comment) => comment.id === first.id)?.unread).toBe(false);
    expect(state.find((comment) => comment.id === arrived.id)?.unread).toBe(true);
    expect(
      (
        await repository.listCommentReadState(reader.id, fixture.projectId, "main", "docs/other.md")
      )[0]?.unread,
    ).toBe(true);
    expect(
      (
        await repository.listCommentReadState(
          fixture.operatorId,
          fixture.projectId,
          "main",
          "docs/intro.md",
        )
      ).find((comment) => comment.body === "My message")?.unread,
    ).toBe(true);
    const events = await database
      .selectFrom("domain_events")
      .selectAll()
      .where("type", "=", "comments.read")
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      project_id: null,
      recipient_user_id: reader.id,
      payload: { projectId: fixture.projectId, branch: "main", documentPath: "docs/intro.md" },
    });
    expect(
      await repository.markCommentsRead({
        ...readInput,
        branch: "missing",
        commentIds: [arrived.id],
      }),
    ).toEqual([]);
    expect(await repository.markCommentsRead({ ...readInput, commentIds: [] })).toEqual([]);
  });

  it("rejects marking comments by a user without project access", async () => {
    const fixture = await synchronizedProject();
    const outsider = await repository.createUser({
      displayName: "Outsider",
      email: "outsider@example.test",
      passwordHash: "hash",
    });
    await expect(
      repository.markCommentsRead({
        userId: outsider.id,
        projectId: fixture.projectId,
        branch: "main",
        documentPath: "docs/intro.md",
        commentIds: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("preview inventory", () => {
  it("completes startup atomically and rejects late completion after stop or deletion", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      branch: "feature",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    };
    const session = await repository.acquirePreview(input);
    const completed = { headSha: "head-1", revision: 0, startupMs: 123_000 };
    expect(await repository.completePreviewStartup(session.id, completed)).toBe(false);
    await repository.updatePreviewSession(session.id, { status: "starting" });
    expect(await repository.completePreviewStartup(session.id, completed)).toBe(true);
    expect(await repository.getPreviewSession(fixture.projectId, "feature")).toMatchObject({
      status: "ready",
    });
    expect((await repository.listPreviewInventory(fixture.projectId))[0]).toMatchObject({
      preparation_status: "stopped",
      ready_at: expect.any(Date),
      startup_ms: 123_000,
    });
    await repository.updatePreviewSession(session.id, { revision: 1 });
    await repository.stopPreview(fixture.projectId, "feature");
    for (const status of ["starting", "ready", "failed", "queued"] as const) {
      await repository.updatePreviewSession(session.id, { status });
      expect((await repository.getPreviewSession(fixture.projectId, "feature"))?.status).toBe(
        "ready",
      );
    }
    await repository.updatePreviewSession(session.id, { revision: 2 });
    await repository.updatePreviewSession(session.id, { status: "stopped" });
    expect(
      await repository.completePreviewStartup(session.id, { ...completed, startupMs: 999 }),
    ).toBe(false);
    expect(await repository.getPreviewSession(fixture.projectId, "feature")).toMatchObject({
      status: "stopped",
      revision: 1,
    });
    expect((await repository.listPreviewInventory(fixture.projectId))[0]?.startup_ms).toBe(123_000);
    await repository.acquirePreview(input);
    expect(await repository.completePreviewStartup(session.id, completed)).toBe(false);
    await repository.updatePreviewSession(session.id, { status: "starting" });
    await repository.requestPreviewDeletion(fixture.projectId, "feature");
    expect(await repository.completePreviewStartup(session.id, completed)).toBe(false);
    expect((await repository.listPreviewInventory(fixture.projectId))[0]?.delete_requested).toBe(
      true,
    );
  });
  it("shows a completed workspace as deployed after its site has stopped", async () => {
    const fixture = await synchronizedProject();
    const session = await repository.acquirePreview({
      projectId: fixture.projectId,
      branch: "feature",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    });
    await repository.recordPreviewWorkspace(fixture.projectId, "feature", {
      preparation_status: "starting",
      ready_at: new Date(),
      startup_ms: 136_200,
      disk_bytes: 3_400_000_000,
    });
    await repository.stopPreview(fixture.projectId, "feature");
    await repository.updatePreviewSession(session.id, { status: "stopped" });
    expect(await repository.listProjectPreviews(fixture.projectId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: "feature", status: "deployed", startupMs: 136_200 }),
      ]),
    );
  });
  it("lists queued sessions and dormant cached branches with file counts and metrics", async () => {
    const fixture = await synchronizedProject();
    const now = new Date();
    await repository.recordPreviewWorkspace(fixture.projectId, "cached/branch", {
      ready_at: now,
      created_at: now,
      disk_bytes: 1024,
      startup_ms: 2400,
      expires_at: now,
    });
    await repository.recordPreviewWorkspace(fixture.projectId, "background", {
      preparation_status: "queued",
      disk_bytes: 0,
    });
    const session = await repository.acquirePreview({
      projectId: fixture.projectId,
      branch: "main",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    });
    await repository.saveDraft({
      projectId: fixture.projectId,
      branch: "main",
      path: "docs/intro.md",
      content: "# Updated",
      baseCommitSha: "head-1",
      userId: fixture.operatorId,
      expectedRevision: 0,
    });
    const previews = await repository.listProjectPreviews(fixture.projectId);
    expect(previews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: "main",
          status: "queued",
          changedFiles: 1,
          port: session.port,
          expiresAt: null,
        }),
        expect.objectContaining({
          branch: "cached/branch",
          status: "deployed",
          diskBytes: 1024,
          startupMs: 2400,
        }),
        expect.objectContaining({ branch: "background", status: "queued", port: null }),
      ]),
    );
  });

  it("revokes leases, blocks restart during deletion and lets an explicit request recreate a deleted preview", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      branch: "feature",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    };
    const session = await repository.acquirePreview(input);
    await repository.requestPreviewDeletion(fixture.projectId, "feature");
    expect(await repository.getPreviewSession(fixture.projectId, "feature")).toBeUndefined();
    expect(await repository.heartbeatPreview(session.id, fixture.operatorId, input.clientId)).toBe(
      false,
    );
    await expect(repository.acquirePreview(input)).rejects.toThrow("Предпросмотр удаляется");
    expect(await repository.listProjectPreviews(fixture.projectId)).toEqual(
      expect.arrayContaining([expect.objectContaining({ branch: "feature", status: "deleting" })]),
    );
    await repository.finishPreviewDeletion(fixture.projectId, "feature");
    expect(
      (await repository.listProjectPreviews(fixture.projectId)).map((row) => row.branch),
    ).toEqual(["main"]);
    expect(await repository.acquirePreview(input)).toMatchObject({ status: "queued" });
  });

  it("isolates project inventory and removes stopped sessions after automatic cache cleanup", async () => {
    const fixture = await synchronizedProject();
    const input = {
      projectId: fixture.projectId,
      branch: "feature",
      userId: fixture.operatorId,
      clientId: randomUUID(),
      portFrom: 43000,
      portTo: 43001,
    };
    const session = await repository.acquirePreview(input);
    await repository.recordPreviewWorkspace(fixture.projectId, "feature", { disk_bytes: 2048 });
    expect(await repository.listProjectPreviews(randomUUID())).toEqual([]);
    await repository.releasePreview(session.id, fixture.operatorId, input.clientId);
    await repository.finishPreviewDeletion(fixture.projectId, "feature");
    expect(
      (await repository.listProjectPreviews(fixture.projectId)).map((row) => row.branch),
    ).toEqual(["main"]);
  });
});

it("pins the default preview first and rejects deletion of its workspace", async () => {
  const fixture = await synchronizedProject();
  await repository.recordPreviewWorkspace(fixture.projectId, "aaa", {
    ready_at: new Date(),
    disk_bytes: 1,
  });
  await repository.recordPreviewWorkspace(fixture.projectId, "main", {
    ready_at: new Date(),
    expires_at: new Date(),
  });
  const previews = await repository.listProjectPreviews(fixture.projectId);
  expect(previews[0]).toMatchObject({
    branch: "main",
    isDefault: true,
    status: "deployed",
    expiresAt: null,
  });
  await expect(repository.requestPreviewDeletion(fixture.projectId, "main")).rejects.toThrow(
    "основной ветки нельзя удалить",
  );
  expect(
    (await repository.listPreviewInventory(fixture.projectId)).find((row) => row.branch === "main")
      ?.delete_requested,
  ).toBe(false);
});

it("stops all preview leases without deleting files and detects changes to the applied revision", async () => {
  const fixture = await synchronizedProject();
  const clientId = randomUUID();
  const session = await repository.acquirePreview({
    projectId: fixture.projectId,
    branch: "main",
    userId: fixture.operatorId,
    clientId,
    portFrom: 43000,
    portTo: 43001,
  });
  await repository.recordPreviewWorkspace(fixture.projectId, "main", {
    ready_at: new Date(),
    disk_bytes: 1_200_000_000,
  });
  await repository.updatePreviewSession(session.id, {
    head_sha: "head-1",
    revision: 0,
    status: "ready",
  });
  const current = await repository.getPreviewSession(fixture.projectId, "main");
  if (!current) throw new Error("Missing preview");
  expect(await repository.isPreviewCurrent(current)).toBe(true);
  await repository.saveDraft({
    projectId: fixture.projectId,
    branch: "main",
    path: "docs/intro.md",
    content: "# New saved version",
    baseCommitSha: "head-1",
    expectedRevision: 0,
    userId: fixture.operatorId,
  });
  expect(await repository.isPreviewCurrent(current)).toBe(false);
  expect((await repository.listProjectPreviews(fixture.projectId))[0]?.status).toBe("updating");
  await repository.stopPreview(fixture.projectId, "main");
  expect(await repository.heartbeatPreview(session.id, fixture.operatorId, clientId)).toBe(false);
  expect(await repository.getPreviewSession(fixture.projectId, "main")).toMatchObject({
    desired_state: "stopped",
    user_stopped: true,
  });
  expect((await repository.listPreviewInventory(fixture.projectId))[0]).toMatchObject({
    deleted: false,
    delete_requested: false,
    disk_bytes: 1_200_000_000,
  });
});

describe("invitation authority", () => {
  it.each(["reader", null] as const)(
    "revokes invitations when an administrator becomes %s",
    async (role) => {
      const fixture = await projectFixture();
      const inviter = await repository.createUser({
        displayName: "Inviter",
        email: "inviter@example.test",
        passwordHash: "hash",
      });
      const invited = await repository.createUser({
        displayName: "Invited",
        email: "invited@example.test",
        passwordHash: "hash",
      });
      await database
        .insertInto("project_memberships")
        .values({ project_id: fixture.projectId, user_id: inviter.id, role: "admin" })
        .execute();
      await repository.createInvitation({
        email: "invited@example.test",
        invitedByUserId: inviter.id,
        projectId: fixture.projectId,
        role: "admin",
        tokenHash: "revoked-inviter",
      });
      await repository.manageMember({
        actorId: fixture.operatorId,
        projectId: fixture.projectId,
        userId: inviter.id,
        role,
      });
      await expect(
        repository.acceptInvitation("revoked-inviter", invited.id),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(
        (await repository.listMembers(fixture.projectId)).some(
          (member) => member.id === invited.id,
        ),
      ).toBe(false);
    },
  );
});

it("rejects a legacy invitation whose sender no longer manages members", async () => {
  const fixture = await projectFixture();
  const inviter = await repository.createUser({
    displayName: "Old admin",
    email: "old-admin@example.test",
    passwordHash: "hash",
  });
  const invited = await repository.createUser({
    displayName: "Invited",
    email: "legacy-invited@example.test",
    passwordHash: "hash",
  });
  await database
    .insertInto("project_memberships")
    .values({ project_id: fixture.projectId, user_id: inviter.id, role: "admin" })
    .execute();
  await repository.createInvitation({
    email: "legacy-invited@example.test",
    invitedByUserId: inviter.id,
    projectId: fixture.projectId,
    role: "admin",
    tokenHash: "legacy-invitation",
  });
  await database
    .updateTable("project_memberships")
    .set({ role: "reader" })
    .where("user_id", "=", inviter.id)
    .execute();
  await expect(repository.acceptInvitation("legacy-invitation", invited.id)).rejects.toThrow();
  expect(
    (await repository.listMembers(fixture.projectId)).some((member) => member.id === invited.id),
  ).toBe(false);
});
