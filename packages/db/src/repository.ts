import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  BranchConflictResolution,
  BranchSummary,
  ChangeRequestDetails,
  DocumentSummary,
  GitTransferProgress,
  ProjectRole,
  ProjectSummary,
  ProviderKind,
} from "@pushdocs/contracts";
import {
  type BranchConflictSnapshot,
  type BranchUpdatePolicy,
  BranchUpdateStrategy,
  branchConflictCache,
  branchConflictResolutionSchema,
  branchUpdateJobKind,
  branchUpdateLimits,
  branchUpdateMessages,
  branchUpdateStrategy,
  branchUpdateWaitingStatus,
  conflictResolutionPolicyError,
  domainEvents,
  hasBranchConflicts,
  jobAttempt,
  jobRetryPolicy,
  mergeResolutionPolicyError,
  needsBranchUpdate,
  type PreparedBranchUpdate,
  type RebaseProgress,
  sameBranchUpdatePolicy,
} from "@pushdocs/contracts";
import {
  assertCan,
  browserPreviewIdleTtlMs,
  normalizeBranchRef,
  type ProjectAction,
  previewLifecycle,
} from "@pushdocs/domain";
import { type Kysely, sql, type Transaction } from "kysely";
import * as Y from "yjs";
import {
  type DocumentExchange,
  type DocumentExchangeResult,
  decodeDocumentUpdate,
  encodeDocumentUpdate,
  openSharedDocument,
} from "./collaboration";
import { appendEvent } from "./events";
import { canonicalJson, McpRepository } from "./mcp";
import type { Database, PreparedGitCommit } from "./schema";
import { SecurityRepository } from "./security";

export class RevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT";
}

export class NotFoundError extends Error {
  readonly code = "NOT_FOUND";
}

export interface ProjectAccess {
  projectId: string;
  role: ProjectRole;
}

function branchOperationRecovery(job: { kind: string; status: string; payload: unknown }) {
  const payload = job.payload as Record<string, unknown>;
  const reservedFailure = job.status === "failed" && !payload.reservationReleased;
  return {
    canResumeReviewBranchUpdate:
      reservedFailure &&
      job.kind === branchUpdateJobKind &&
      !!(payload.preparedUpdate || payload.rebaseProgress || payload.resolutionSnapshot),
    canResumeConflictResolution:
      reservedFailure &&
      job.kind === "branch.merge" &&
      !!payload.inspectionId &&
      !!payload.preparedMerge,
  };
}

function titleFromDraft(content: string | null, documentPath: string): string {
  const heading = content?.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading;
  return (
    documentPath
      .split("/")
      .at(-1)
      ?.replace(/\.(md|mdx)$/i, "")
      .replace(/[-_]/g, " ") ?? documentPath
  );
}

export class PushDocsRepository extends SecurityRepository {
  async isBootstrapped(): Promise<boolean> {
    const row = await this.database
      .selectFrom("users")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("is_instance_operator", "=", true)
      .executeTakeFirstOrThrow();
    return Number(row.count) > 0;
  }

  async createOperator(input: {
    displayName: string;
    email: string;
    passwordHash: string;
  }): Promise<{ id: string }> {
    return this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734921)`.execute(transaction);
      const existing = await transaction
        .selectFrom("users")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("is_instance_operator", "=", true)
        .executeTakeFirstOrThrow();
      if (Number(existing.count) > 0) throw new RevisionConflictError("Setup is complete");
      return transaction
        .insertInto("users")
        .values({
          display_name: input.displayName,
          email: input.email,
          is_instance_operator: true,
          password_hash: input.passwordHash,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    });
  }

  async findUserByEmail(email: string) {
    return this.database
      .selectFrom("users")
      .selectAll()
      .where("email", "=", email)
      .where("status", "=", "active")
      .executeTakeFirst();
  }

  async createUser(input: {
    displayName: string;
    email: string;
    passwordHash: string;
  }): Promise<{ id: string }> {
    return this.database
      .insertInto("users")
      .values({
        display_name: input.displayName,
        email: input.email,
        password_hash: input.passwordHash,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  }

  async findUserBySessionHash(tokenHash: string) {
    return this.database
      .selectFrom("sessions")
      .innerJoin("users", "users.id", "sessions.user_id")
      .select([
        "users.id",
        "users.display_name",
        "users.email",
        "users.is_instance_operator",
        "users.status",
        "sessions.expires_at",
      ])
      .where("sessions.token_hash", "=", tokenHash)
      .where("sessions.expires_at", ">", new Date())
      .where("sessions.purpose", "=", "full")
      .where((eb) =>
        eb.or([
          eb.and([eb("users.totp_secret", "is not", null), eb("sessions.mfa_verified", "=", true)]),
          eb.and([
            eb("users.totp_secret", "is", null),
            eb("users.legacy_password_login", "=", true),
          ]),
        ]),
      )
      .where("users.status", "=", "active")
      .executeTakeFirst();
  }

  async createSession(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
    purpose: "full" | "mfa" | "setup" = "full",
    mfaVerified = false,
  ): Promise<void> {
    await this.database
      .insertInto("sessions")
      .values({
        expires_at: expiresAt,
        token_hash: tokenHash,
        user_id: userId,
        purpose,
        mfa_verified: mfaVerified,
      })
      .execute();
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.database.deleteFrom("sessions").where("token_hash", "=", tokenHash).execute();
  }

  async requireProjectAccess(
    userId: string,
    projectId: string,
    action: ProjectAction = "project:read",
  ): Promise<ProjectAccess> {
    const membership = await this.database
      .selectFrom("project_memberships")
      .select(["project_id", "role"])
      .where("project_id", "=", projectId)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!membership) throw new NotFoundError("Project not found");
    assertCan(membership.role, action);
    return { projectId: membership.project_id, role: membership.role };
  }

  async listProjects(userId: string): Promise<ProjectSummary[]> {
    const rows = await this.database
      .selectFrom("projects")
      .innerJoin("project_memberships", "project_memberships.project_id", "projects.id")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .innerJoin("provider_connections", "provider_connections.id", "repositories.connection_id")
      .select([
        "projects.id",
        "projects.slug",
        "projects.name",
        "projects.default_branch",
        "projects.updated_at",
        "projects.status",
        "project_memberships.role",
        "provider_connections.kind",
        "provider_connections.name as provider_name",
      ])
      .where("project_memberships.user_id", "=", userId)
      .where("projects.status", "!=", "archived")
      .orderBy("projects.name")
      .execute();
    const counts = await this.database
      .selectFrom("change_requests")
      .select(["project_id"])
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("state", "=", "open")
      .groupBy("project_id")
      .execute();
    const openByProject = new Map(counts.map((row) => [row.project_id, Number(row.count)]));
    return rows.map((row) => ({
      defaultBranch: row.default_branch,
      id: row.id,
      name: row.name,
      openChangeRequests: openByProject.get(row.id) ?? 0,
      provider: row.kind as ProviderKind,
      providerLabel: row.provider_name,
      role: row.role,
      slug: row.slug,
      syncStatus: row.status === "attention" ? "attention" : "current",
      updatedAt: new Date(row.updated_at).toISOString(),
    }));
  }

  async getProjectForUser(userId: string, projectId: string): Promise<ProjectSummary | undefined> {
    const row = await this.database
      .selectFrom("projects")
      .innerJoin("project_memberships", "project_memberships.project_id", "projects.id")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .innerJoin("provider_connections", "provider_connections.id", "repositories.connection_id")
      .select([
        "projects.id",
        "projects.slug",
        "projects.name",
        "projects.default_branch",
        "projects.updated_at",
        "projects.status",
        "project_memberships.role",
        "provider_connections.kind",
        "provider_connections.name as provider_name",
      ])
      .where("projects.id", "=", projectId)
      .where("project_memberships.user_id", "=", userId)
      .where("projects.status", "!=", "archived")
      .executeTakeFirst();
    if (!row) return undefined;
    const open = await this.database
      .selectFrom("change_requests")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("project_id", "=", projectId)
      .where("state", "=", "open")
      .executeTakeFirstOrThrow();
    return {
      defaultBranch: row.default_branch,
      id: row.id,
      name: row.name,
      openChangeRequests: Number(open.count),
      provider: row.kind as ProviderKind,
      providerLabel: row.provider_name,
      role: row.role,
      slug: row.slug,
      syncStatus: row.status === "attention" ? "attention" : "current",
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  async listConnections() {
    return this.database
      .selectFrom("provider_connections")
      .select(["id", "name", "kind", "base_url", "updated_at", "vpn_slot"])
      .orderBy("name")
      .execute();
  }

  async countConnectionProjects(connectionId: string): Promise<number> {
    const row = await this.database
      .selectFrom("projects")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("repositories.connection_id", "=", connectionId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async listConnectionRepositories(connectionId: string): Promise<string[]> {
    const rows = await this.database
      .selectFrom("repositories")
      .select("provider_repository_id")
      .where("connection_id", "=", connectionId)
      .orderBy("provider_repository_id")
      .execute();
    return rows.map((row) => row.provider_repository_id);
  }

  async listConnectionProjects(connectionId: string) {
    return this.database
      .selectFrom("projects")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .select(["projects.id", "projects.name", "projects.default_branch"])
      .where("repositories.connection_id", "=", connectionId)
      .orderBy("projects.created_at")
      .execute();
  }

  async getConnection(connectionId: string) {
    return this.database
      .selectFrom("provider_connections")
      .select([
        "id",
        "name",
        "base_url",
        "kind",
        "secret_encrypted",
        "vpn_profile_encrypted",
        "vpn_slot",
      ])
      .where("id", "=", connectionId)
      .executeTakeFirst();
  }

  async createConnection(input: {
    baseUrl: string;
    kind: ProviderKind;
    name: string;
    secretEncrypted: string;
    vpnProfileEncrypted?: string;
  }) {
    return this.transaction(async (transaction) => {
      let vpnSlot: number | null = null;
      if (input.vpnProfileEncrypted) {
        const rows = await transaction
          .selectFrom("provider_connections")
          .select("vpn_slot")
          .where("vpn_slot", "is not", null)
          .execute();
        const used = new Set(rows.map((row) => row.vpn_slot));
        vpnSlot = [1, 2, 3, 4].find((slot) => !used.has(slot)) ?? null;
        if (!vpnSlot) throw new Error("VPN_CONNECTION_LIMIT");
      }
      return transaction
        .insertInto("provider_connections")
        .values({
          base_url: input.baseUrl,
          kind: input.kind,
          name: input.name,
          secret_encrypted: input.secretEncrypted,
          vpn_profile_encrypted: input.vpnProfileEncrypted ?? null,
          vpn_slot: vpnSlot,
        })
        .returning(["id", "name", "kind", "base_url"])
        .executeTakeFirstOrThrow();
    });
  }

  async updateConnection(input: {
    baseUrl: string;
    connectionId: string;
    name: string;
    secretEncrypted?: string;
    repositoryCloneUrls?: { repositoryId: string; cloneUrl: string }[];
    vpnProfileEncrypted?: string | null;
  }) {
    return this.transaction(async (transaction) => {
      const current = await transaction
        .selectFrom("provider_connections")
        .select(["vpn_profile_encrypted", "vpn_slot"])
        .where("id", "=", input.connectionId)
        .executeTakeFirst();
      if (!current) throw new NotFoundError("Connection not found");
      const profile =
        input.vpnProfileEncrypted === undefined
          ? current.vpn_profile_encrypted
          : input.vpnProfileEncrypted;
      let vpnSlot = profile ? current.vpn_slot : null;
      if (profile && !vpnSlot) {
        const rows = await transaction
          .selectFrom("provider_connections")
          .select("vpn_slot")
          .where("vpn_slot", "is not", null)
          .execute();
        const used = new Set(rows.map((row) => row.vpn_slot));
        vpnSlot = [1, 2, 3, 4].find((slot) => !used.has(slot)) ?? null;
        if (!vpnSlot) throw new Error("VPN_CONNECTION_LIMIT");
      }
      const connection = await transaction
        .updateTable("provider_connections")
        .set({
          base_url: input.baseUrl,
          name: input.name,
          updated_at: new Date(),
          ...(input.secretEncrypted ? { secret_encrypted: input.secretEncrypted } : {}),
          ...(input.vpnProfileEncrypted !== undefined
            ? { vpn_profile_encrypted: profile, vpn_slot: vpnSlot }
            : {}),
        })
        .where("id", "=", input.connectionId)
        .returning(["id", "name", "kind", "base_url", "vpn_slot"])
        .executeTakeFirst();
      /* v8 ignore next -- the row was locked and verified earlier in this transaction. */
      if (!connection) throw new NotFoundError("Connection not found");
      for (const remote of input.repositoryCloneUrls ?? []) {
        await transaction
          .updateTable("repositories")
          .set({ clone_url: remote.cloneUrl })
          .where("connection_id", "=", input.connectionId)
          .where("provider_repository_id", "=", remote.repositoryId)
          .execute();
      }
      return connection;
    });
  }

  async deleteConnection(connectionId: string): Promise<void> {
    await this.transaction(async (transaction) => {
      const usage = await transaction
        .selectFrom("projects")
        .innerJoin("repositories", "repositories.id", "projects.repository_id")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("repositories.connection_id", "=", connectionId)
        .executeTakeFirstOrThrow();
      if (Number(usage.count) > 0)
        throw new RevisionConflictError("Сначала удалите проекты этого подключения");
      await transaction
        .deleteFrom("repositories")
        .where("connection_id", "=", connectionId)
        .execute();
      const result = await transaction
        .deleteFrom("provider_connections")
        .where("id", "=", connectionId)
        .returning("id")
        .executeTakeFirst();
      if (!result) throw new NotFoundError("Connection not found");
    });
  }

  async createProject(input: {
    connectionId: string;
    defaultBranch: string;
    name: string;
    operatorUserId: string;
    repositoryFullName: string;
    repositoryProviderId: string;
    repositoryUrl: string;
    rootPath: string;
    slug: string;
  }) {
    return this.transaction(async (transaction) => {
      const repository = await transaction
        .insertInto("repositories")
        .values({
          clone_url: input.repositoryUrl,
          connection_id: input.connectionId,
          default_branch: normalizeBranchRef(input.defaultBranch),
          full_name: input.repositoryFullName,
          provider_repository_id: input.repositoryProviderId,
        })
        .onConflict((conflict) =>
          conflict.columns(["connection_id", "provider_repository_id"]).doUpdateSet({
            clone_url: input.repositoryUrl,
            default_branch: normalizeBranchRef(input.defaultBranch),
            full_name: input.repositoryFullName,
          }),
        )
        .returning("id")
        .executeTakeFirstOrThrow();
      const project = await transaction
        .insertInto("projects")
        .values({
          default_branch: normalizeBranchRef(input.defaultBranch),
          name: input.name,
          repository_id: repository.id,
          root_path: input.rootPath || ".",
          slug: input.slug,
        })
        .returning(["id", "slug", "name"])
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("project_memberships")
        .values({ project_id: project.id, role: "admin", user_id: input.operatorUserId })
        .execute();
      await transaction
        .insertInto("project_connection_grants")
        .values({
          connection_id: input.connectionId,
          project_id: project.id,
          repository_id: repository.id,
        })
        .execute();
      await transaction
        .insertInto("jobs")
        .values({ kind: "project.sync", payload: { projectId: project.id } })
        .execute();
      await appendEvent(transaction, {
        entityId: project.id,
        projectId: project.id,
        revision: 1,
        type: "project.created",
      });
      return project;
    });
  }

  async getProjectSettings(projectId: string) {
    return this.database
      .selectFrom("projects")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .innerJoin("provider_connections", "provider_connections.id", "repositories.connection_id")
      .select([
        "projects.id",
        "projects.name",
        "projects.slug",
        "projects.default_branch",
        "projects.root_path",
        "projects.repository_id",
        "provider_connections.name as provider_name",
        "provider_connections.base_url as provider_base_url",
        "provider_connections.vpn_slot as provider_vpn_slot",
      ])
      .where("projects.id", "=", projectId)
      .where("projects.status", "!=", "archived")
      .executeTakeFirst();
  }

  async updateProject(input: {
    defaultBranch: string;
    name: string;
    projectId: string;
    rootPath: string;
    slug: string;
  }) {
    const project = await this.database
      .updateTable("projects")
      .set({
        default_branch: normalizeBranchRef(input.defaultBranch),
        name: input.name,
        root_path: input.rootPath || ".",
        slug: input.slug,
        status: "active",
        updated_at: new Date(),
      })
      .where("id", "=", input.projectId)
      .where("status", "!=", "archived")
      .returning(["id", "name", "slug", "default_branch", "root_path"])
      .executeTakeFirst();
    if (!project) throw new NotFoundError("Project not found");
    return project;
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.transaction(async (transaction) => {
      const project = await transaction
        .selectFrom("projects")
        .select(["id", "repository_id"])
        .where("id", "=", projectId)
        .executeTakeFirst();
      if (!project) throw new NotFoundError("Project not found");
      await transaction
        .deleteFrom("jobs")
        .where(sql<string>`payload->>'projectId'`, "=", projectId)
        .execute();
      await transaction.deleteFrom("projects").where("id", "=", projectId).execute();
      const repositoryUsage = await transaction
        .selectFrom("projects")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("repository_id", "=", project.repository_id)
        .executeTakeFirstOrThrow();
      if (Number(repositoryUsage.count) === 0)
        await transaction
          .deleteFrom("repositories")
          .where("id", "=", project.repository_id)
          .execute();
    });
  }

  async getProjectSyncTarget(projectId: string) {
    return this.database
      .selectFrom("projects")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .innerJoin("provider_connections", "provider_connections.id", "repositories.connection_id")
      .innerJoin("project_connection_grants", (join) =>
        join
          .onRef("project_connection_grants.project_id", "=", "projects.id")
          .onRef("project_connection_grants.repository_id", "=", "repositories.id")
          .onRef("project_connection_grants.connection_id", "=", "provider_connections.id"),
      )
      .select([
        "projects.id as project_id",
        "projects.default_branch",
        "projects.root_path",
        "repositories.provider_repository_id",
        "repositories.clone_url",
        "provider_connections.base_url",
        "provider_connections.id as connection_id",
        "provider_connections.kind",
        "provider_connections.secret_encrypted",
        "provider_connections.vpn_profile_encrypted",
        "provider_connections.vpn_slot",
      ])
      .where("projects.id", "=", projectId)
      .where("projects.status", "!=", "archived")
      .executeTakeFirst();
  }

  async listActiveProjectIds(): Promise<string[]> {
    const rows = await this.database
      .selectFrom("projects")
      .select("id")
      .where("status", "!=", "archived")
      .orderBy("updated_at", "desc")
      .execute();
    return rows.map((row) => row.id);
  }

  async replaceImportedDocuments(
    projectId: string,
    branchName: string,
    headSha: string,
    documents: Array<{
      content: string;
      contentHash: string;
      locale: string;
      path: string;
      title: string;
      version: string;
    }>,
    repositoryPaths?: string[],
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      const fullRef = normalizeBranchRef(branchName);
      let branch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", projectId)
        .where("full_ref", "=", fullRef)
        .orderBy("generation", "desc")
        .executeTakeFirst();
      if (!branch) {
        branch = await transaction
          .insertInto("branch_contexts")
          .values({
            base_commit_sha: headSha,
            full_ref: fullRef,
            head_commit_sha: headSha,
            project_id: projectId,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      } else {
        branch = await transaction
          .updateTable("branch_contexts")
          .set({ head_commit_sha: headSha, updated_at: new Date() })
          .where("id", "=", branch.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      await transaction
        .deleteFrom("imported_documents")
        .where("branch_context_id", "=", branch.id)
        .execute();
      if (repositoryPaths)
        await transaction
          .updateTable("branch_contexts")
          .set({ repository_paths: JSON.stringify(repositoryPaths) })
          .where("id", "=", branch.id)
          .execute();
      for (let offset = 0; offset < documents.length; offset += 250) {
        const batch = documents.slice(offset, offset + 250);
        /* v8 ignore next -- the loop condition makes an empty batch impossible. */
        if (batch.length === 0) continue;
        await transaction
          .insertInto("imported_documents")
          .values(
            batch.map((document) => ({
              branch_context_id: branch.id,
              content: document.content,
              content_hash: document.contentHash,
              locale: document.locale,
              path: document.path,
              project_id: projectId,
              title: document.title,
              version: document.version,
            })),
          )
          .execute();
      }
      await transaction
        .updateTable("projects")
        .set({ status: "active", updated_at: new Date() })
        .where("id", "=", projectId)
        .execute();
      await appendEvent(transaction, {
        entityId: branch.id,
        payload: { branch: branchName, documentCount: documents.length, headSha },
        projectId,
        revision: 1,
        type: domainEvents.branchSynchronized,
      });
    });
  }

  async claimNextJob() {
    return this.transaction(async (transaction) => {
      const job = await transaction
        .selectFrom("jobs")
        .selectAll()
        .where((eb) =>
          eb.or([
            eb.and([eb("status", "=", "queued"), eb("available_at", "<=", new Date())]),
            eb.and([
              eb("status", "=", "running"),
              eb("locked_at", "<", new Date(Date.now() - 600_000)),
            ]),
          ]),
        )
        .orderBy("created_at")
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!job) return undefined;
      return transaction
        .updateTable("jobs")
        .set({
          attempts: job.attempts + 1,
          locked_at: new Date(),
          status: "running",
          updated_at: new Date(),
        })
        .where("id", "=", job.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  async heartbeatJob(jobId: string, attempt: number): Promise<boolean> {
    const result = await this.database
      .updateTable("jobs")
      .set({ locked_at: new Date(), updated_at: new Date() })
      .where("id", "=", jobId)
      .where("status", "=", "running")
      .where("attempts", "=", attempt)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async updateJobProgress(
    jobId: string,
    attempt: number,
    progress: string,
    counts?: { completed: number; total: number },
    transfer?: GitTransferProgress,
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      const job = await transaction
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirst();
      if (!job) return;
      await transaction
        .updateTable("jobs")
        .set({
          payload: {
            ...(job.payload as Record<string, unknown>),
            progress,
            progressCounts: counts ?? null,
            ...(transfer ? { transferProgress: transfer } : {}),
          },
          updated_at: new Date(),
        })
        .where("id", "=", jobId)
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .execute();
    });
  }

  async completeJob(jobId: string, attempt?: number): Promise<void> {
    await this.database
      .updateTable("jobs")
      .set({ locked_at: null, status: "done", updated_at: new Date() })
      .where("id", "=", jobId)
      .$if(attempt !== undefined, (query) =>
        query.where("attempts", "=", attempt ?? 0).where("status", "=", "running"),
      )
      .execute();
  }

  async failJob(jobId: string, error: string, retry: boolean, attempt?: number): Promise<void> {
    await this.database
      .updateTable("jobs")
      .set({
        available_at: new Date(Date.now() + jobRetryPolicy.delayMs),
        last_error: error.slice(0, 4000),
        locked_at: null,
        status: retry ? "queued" : "failed",
        updated_at: new Date(),
      })
      .where("id", "=", jobId)
      .$if(attempt !== undefined, (query) =>
        query.where("attempts", "=", attempt ?? 0).where("status", "=", "running"),
      )
      .execute();
  }

  async markProjectAttention(projectId: string): Promise<void> {
    await this.database
      .updateTable("projects")
      .set({ status: "attention", updated_at: new Date() })
      .where("id", "=", projectId)
      .execute();
  }

  async ensureBranch(projectId: string, branch: string, headSha: string) {
    const fullRef = normalizeBranchRef(branch);
    const existing = await this.database
      .selectFrom("branch_contexts")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("full_ref", "=", fullRef)
      .orderBy("generation", "desc")
      .executeTakeFirst();
    if (existing) return existing;
    return this.database
      .insertInto("branch_contexts")
      .values({
        base_commit_sha: headSha,
        full_ref: fullRef,
        head_commit_sha: headSha,
        project_id: projectId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async ensureBranches(
    projectId: string,
    branches: Array<{
      name: string;
      sha: string;
      protected?: boolean;
      lastCommitAt?: string | null;
    }>,
  ): Promise<void> {
    if (branches.length === 0) return;
    await this.database
      .insertInto("branch_contexts")
      .values(
        branches.map((branch) => ({
          is_protected: branch.protected ?? false,
          base_commit_sha: branch.sha,
          full_ref: normalizeBranchRef(branch.name),
          head_commit_sha: branch.sha,
          remote_head_sha: branch.sha,
          last_commit_at: branch.lastCommitAt ?? null,
          project_id: projectId,
        })),
      )
      .onConflict((conflict) =>
        conflict.columns(["project_id", "full_ref", "generation"]).doUpdateSet({
          is_protected: sql<boolean>`excluded.is_protected`,
          remote_head_sha: sql<string>`excluded.remote_head_sha`,
          last_commit_at: sql<Date | null>`excluded.last_commit_at`,
        }),
      )
      .execute();
  }

  async enqueueReviewsSync(projectId: string): Promise<string> {
    const job = await this.database
      .insertInto("jobs")
      .values({ kind: "reviews.sync", payload: { projectId } })
      .returning("id")
      .executeTakeFirstOrThrow();
    return job.id;
  }

  async enqueueBranchSync(projectId: string, branch: string): Promise<string> {
    const job = await this.database
      .insertInto("jobs")
      .values({ kind: "branch.sync", payload: { branch, projectId } })
      .returning("id")
      .executeTakeFirstOrThrow();
    return job.id;
  }

  private async getActiveBranchImport(projectId: string, branch: string) {
    return this.database
      .selectFrom("jobs")
      .select("id")
      .where("kind", "in", ["branch.sync", "branch.create"])
      .where("status", "in", ["queued", "running"])
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .where(sql<string>`payload->>'branch'`, "=", branch)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
  }

  async ensureBranchImport(projectId: string, branch: string): Promise<string | null> {
    const fullRef = normalizeBranchRef(branch);
    return this.transaction(async (tx) => {
      await tx
        .selectFrom("projects")
        .select("id")
        .where("id", "=", projectId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const store = new PushDocsRepository(tx);
      const active = await store.getActiveBranchImport(projectId, fullRef);
      if (active) return active.id;
      const context = await tx
        .selectFrom("branch_contexts")
        .select("id")
        .where("project_id", "=", projectId)
        .where("full_ref", "=", fullRef)
        .orderBy("generation", "desc")
        .executeTakeFirst();
      if (context && (await store.hasImportedBranch(context.id))) return null;
      return store.enqueueBranchSync(projectId, fullRef);
    });
  }

  async enqueueBranchMerge(input: {
    projectId: string;
    branch: string;
    sourceBranch: string;
    userId: string;
  }): Promise<string> {
    const job = await this.database
      .insertInto("jobs")
      .values({
        kind: "branch.merge",
        payload: {
          ...input,
          branch: normalizeBranchRef(input.branch),
          sourceBranch: normalizeBranchRef(input.sourceBranch),
        },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return job.id;
  }

  async getActiveConflictMerge(projectId: string, branch: string) {
    const jobs = await this.database
      .selectFrom("jobs")
      .selectAll()
      .where("kind", "in", ["branch.merge", branchUpdateJobKind])
      .where("status", "in", ["queued", "running", "failed", branchUpdateWaitingStatus])
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .where(sql<string>`payload->>'branch'`, "=", normalizeBranchRef(branch))
      .orderBy("created_at", "desc")
      .execute();
    return jobs.find((job) => {
      const payload = job.payload as Record<string, unknown>;
      return (
        (payload.inspectionId || job.kind === branchUpdateJobKind) &&
        !payload.reservationReleased &&
        (job.status !== "failed" ||
          payload.preparedMerge ||
          payload.preparedUpdate ||
          payload.rebaseProgress ||
          payload.resolutionSnapshot)
      );
    });
  }

  async getActiveReviewBranchUpdate(projectId: string, branch: string) {
    const job = await this.getActiveConflictMerge(projectId, branch);
    return job?.kind === branchUpdateJobKind ? job : undefined;
  }

  async getBranchUpdateOperation(projectId: string, operationId: string) {
    if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(operationId))
      return undefined;
    const job = await this.database
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", operationId)
      .where("kind", "=", branchUpdateJobKind)
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .executeTakeFirst();
    return job && !(job.payload as Record<string, unknown>).reservationReleased ? job : undefined;
  }

  async queueBranchUpdate(input: {
    projectId: string;
    branch: string;
    sourceBranch: string;
    expectedHeadSha: string;
    updatePolicy: BranchUpdatePolicy;
    repositoryKey: string;
    userId: string;
  }) {
    await this.requireProjectAccess(input.userId, input.projectId, "branch:push");
    if (!input.updatePolicy.strategy || input.updatePolicy.error)
      throw new RevisionConflictError(input.updatePolicy.error ?? branchUpdateMessages.unavailable);
    const branch = normalizeBranchRef(input.branch);
    const sourceBranch = normalizeBranchRef(input.sourceBranch);
    return this.transaction(async (tx) => {
      const project = await tx
        .selectFrom("projects")
        .select("default_branch")
        .where("id", "=", input.projectId)
        .executeTakeFirstOrThrow();
      const context = await tx
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", branch)
        .forUpdate()
        .executeTakeFirst();
      if (
        !context ||
        context.is_protected ||
        branch === project.default_branch ||
        sourceBranch !== project.default_branch
      )
        throw new RevisionConflictError(branchUpdateMessages.unavailableBranches);
      const store = new PushDocsRepository(tx);
      const active = await store.getActiveConflictMerge(input.projectId, branch);
      if (active) {
        const payload = active.payload as Record<string, unknown>;
        if (
          active.kind === branchUpdateJobKind &&
          !payload.reviewId &&
          payload.sourceBranch === sourceBranch &&
          payload.expectedHeadSha === input.expectedHeadSha &&
          payload.repositoryKey === input.repositoryKey &&
          sameBranchUpdatePolicy(payload.updatePolicy as BranchUpdatePolicy, input.updatePolicy)
        )
          return active.id;
        throw new RevisionConflictError(branchUpdateMessages.busy);
      }
      const blockers = await store.getBranchConflictBlockers(input.projectId, branch);
      const merging = await tx
        .selectFrom("jobs")
        .select("id")
        .where("kind", "=", "branch.merge")
        .where("status", "in", ["queued", "running"])
        .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
        .where(sql<string>`payload->>'branch'`, "=", branch)
        .executeTakeFirst();
      if (blockers.paths.length || blockers.busy || merging)
        throw new RevisionConflictError(branchUpdateMessages.pendingChanges);
      const job = await tx
        .insertInto("jobs")
        .values({
          kind: branchUpdateJobKind,
          payload: {
            ...input,
            branch,
            sourceBranch,
            strategy: input.updatePolicy.strategy,
            branchOnly: true,
          },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return job.id;
    });
  }

  async getMcpBranchOperation(projectId: string, branch: string) {
    const job = await this.getActiveConflictMerge(projectId, branch);
    return job
      ? {
          operationId: job.id,
          kind: job.kind,
          status: job.status,
          ...branchOperationRecovery(job),
        }
      : null;
  }

  async retryReviewBranchUpdate(
    projectId: string,
    jobId: string,
    userId: string,
    oauthGrantId?: string,
  ) {
    await this.requireProjectAccess(userId, projectId, "branch:push");
    return this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", jobId)
        .where("kind", "=", branchUpdateJobKind)
        .where(sql<string>`payload->>'projectId'`, "=", projectId)
        .forUpdate()
        .executeTakeFirst();
      const unavailable = "Подготовленное обновление недоступно для восстановления.";
      if (!job) throw new RevisionConflictError(unavailable);
      const payload = job.payload as Record<string, unknown>;
      if (
        !(payload.preparedUpdate || payload.rebaseProgress || payload.resolutionSnapshot) ||
        payload.reservationReleased
      )
        throw new RevisionConflictError(unavailable);
      // Concurrent resumes observe the same job without changing its running authorization.
      if (job.status === "queued" || job.status === "running") return job.id;
      if (!branchOperationRecovery(job).canResumeReviewBranchUpdate)
        throw new RevisionConflictError(unavailable);
      await tx
        .updateTable("jobs")
        .set({
          status: "queued",
          available_at: new Date(),
          last_error: null,
          updated_at: new Date(),
          payload: {
            ...payload,
            userId,
            oauthGrantId,
            ...(payload.rebaseProgress || payload.resolutionSnapshot
              ? { retryBaseAttempt: job.attempts }
              : {}),
          },
        })
        .where("id", "=", job.id)
        .execute();
      return job.id;
    });
  }

  async queueReviewBranchUpdate(input: {
    projectId: string;
    reviewId: string;
    expectedHeadSha: string;
    expectedStrategy?: BranchUpdateStrategy;
    userId: string;
    oauthGrantId?: string;
    refreshFromTarget?: boolean;
  }) {
    await this.requireProjectAccess(input.userId, input.projectId, "branch:push");
    return this.transaction(async (tx) => {
      const store = new PushDocsRepository(tx);
      const review = await tx
        .selectFrom("change_requests")
        .selectAll()
        .where("id", "=", input.reviewId)
        .where("project_id", "=", input.projectId)
        .executeTakeFirst();
      if (!review)
        throw new RevisionConflictError("Исходная ветка PR / MR недоступна для обновления.");
      if (review.state === "open" && review.head_sha && review.details?.source?.isFork === false)
        await tx
          .insertInto("branch_contexts")
          .values({
            project_id: input.projectId,
            full_ref: review.source_branch,
            head_commit_sha: review.head_sha,
            base_commit_sha: review.head_sha,
          })
          .onConflict((conflict) =>
            conflict.columns(["project_id", "full_ref", "generation"]).doNothing(),
          )
          .execute();
      const branch = await tx
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", review.source_branch)
        .forUpdate()
        .executeTakeFirst();
      const active = await store.getActiveReviewBranchUpdate(input.projectId, review.source_branch);
      if (active && (active.payload as Record<string, unknown>).reviewId === review.id) {
        if (active.status === "failed")
          await store.retryReviewBranchUpdate(
            input.projectId,
            active.id,
            input.userId,
            input.oauthGrantId,
          );
        return active.id;
      }
      if (
        !branch ||
        review.state !== "open" ||
        !review.head_sha ||
        review.details?.source?.isFork !== false
      )
        throw new RevisionConflictError("Исходная ветка PR / MR недоступна для обновления.");
      const project = await tx
        .selectFrom("projects")
        .select("default_branch")
        .where("id", "=", input.projectId)
        .executeTakeFirstOrThrow();
      const strategy = branchUpdateStrategy(review.details);
      if (!strategy)
        throw new RevisionConflictError(
          review.details?.branchUpdatePolicy?.error ?? branchUpdateMessages.unavailable,
        );
      if (input.expectedStrategy !== strategy)
        throw new RevisionConflictError(branchUpdateMessages.changed);
      if (
        (!needsBranchUpdate(review.details) && !input.refreshFromTarget) ||
        review.head_sha !== input.expectedHeadSha
      )
        throw new RevisionConflictError("Состояние PR / MR изменилось. Обновите данные из Git.");
      if (branch.is_protected || branch.full_ref === project.default_branch)
        throw new RevisionConflictError("Защищённую ветку нельзя обновить из PushDocs.");
      const blockers = await store.getBranchConflictBlockers(input.projectId, branch.full_ref);
      const queuedMerge = await tx
        .selectFrom("jobs")
        .select("id")
        .where("kind", "=", "branch.merge")
        .where("status", "in", ["queued", "running"])
        .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
        .where(sql<string>`payload->>'branch'`, "=", branch.full_ref)
        .executeTakeFirst();
      if (blockers.paths.length || blockers.busy || queuedMerge)
        throw new RevisionConflictError(branchUpdateMessages.pendingChanges);
      const job = await tx
        .insertInto("jobs")
        .values({
          kind: branchUpdateJobKind,
          payload: {
            projectId: input.projectId,
            userId: input.userId,
            reviewId: review.id,
            externalReviewId: review.external_id,
            branch: review.source_branch,
            sourceBranch: review.target_branch,
            expectedHeadSha: input.expectedHeadSha,
            strategy,
            updatePolicy: review.details?.branchUpdatePolicy,
            oauthGrantId: input.oauthGrantId,
            refreshFromTarget: input.refreshFromTarget,
          },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return job.id;
    });
  }

  async pauseRebaseUpdate(
    jobId: string,
    attempt: number,
    progress: RebaseProgress,
    snapshot: BranchConflictSnapshot,
    targetKey: string,
  ) {
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("kind", "=", branchUpdateJobKind)
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirst();
      if (!job) throw new RevisionConflictError("Rebase уже передан другому обработчику.");
      const payload = job.payload as Record<string, unknown>;
      const policy = payload.updatePolicy as BranchUpdatePolicy | undefined;
      if (
        progress.parentSha !== payload.expectedHeadSha ||
        progress.sourceSha !== policy?.targetSha ||
        progress.branch !== payload.branch ||
        progress.sourceBranch !== payload.sourceBranch ||
        snapshot.parentSha !== progress.parentSha ||
        snapshot.sourceSha !== progress.sourceSha ||
        snapshot.rebase?.operationId !== jobId ||
        snapshot.rebase.commitSha !== progress.originals[snapshot.rebase.index - 1]
      )
        throw new RevisionConflictError(
          "Промежуточное состояние rebase не соответствует операции.",
        );
      await tx
        .updateTable("jobs")
        .set({
          status: branchUpdateWaitingStatus,
          locked_at: null,
          last_error: null,
          updated_at: new Date(),
          payload: {
            ...payload,
            rebaseProgress: progress,
            conflictSnapshot: snapshot,
            targetKey,
            retryBaseAttempt: attempt,
          },
        })
        .where("id", "=", jobId)
        .execute();
    });
  }

  async pauseMergeUpdate(
    jobId: string,
    attempt: number,
    snapshot: BranchConflictSnapshot,
    targetKey: string,
  ) {
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("kind", "=", branchUpdateJobKind)
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const payload = job.payload as Record<string, unknown>;
      if (
        payload.strategy !== BranchUpdateStrategy.Merge ||
        snapshot.merge?.operationId !== jobId ||
        snapshot.parentSha !== payload.expectedHeadSha ||
        snapshot.branch !== payload.branch ||
        snapshot.sourceBranch !== payload.sourceBranch ||
        !sameBranchUpdatePolicy(payload.updatePolicy as BranchUpdatePolicy, snapshot.updatePolicy)
      )
        throw new RevisionConflictError("Состояние слияния не соответствует операции.");
      await tx
        .updateTable("jobs")
        .set({
          status: branchUpdateWaitingStatus,
          locked_at: null,
          last_error: null,
          updated_at: new Date(),
          payload: { ...payload, conflictSnapshot: snapshot, targetKey, retryBaseAttempt: attempt },
        })
        .where("id", "=", jobId)
        .execute();
    });
  }

  async continueMergeUpdate(input: {
    projectId: string;
    operationId: string;
    conflictId: string;
    files: BranchConflictResolution;
    userId: string;
    oauthGrantId?: string;
  }) {
    await this.requireProjectAccess(input.userId, input.projectId, "branch:push");
    const files = branchConflictResolutionSchema
      .parse(input.files)
      .sort((a, b) => a.path.localeCompare(b.path));
    return this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", input.operationId)
        .where("kind", "=", branchUpdateJobKind)
        .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const payload = job.payload as Record<string, unknown>;
      const accepted = payload.resolutionSnapshot as BranchConflictSnapshot | undefined;
      if (accepted?.merge?.conflictId === input.conflictId && !payload.reservationReleased) {
        if (canonicalJson(payload.resolutionFiles) !== canonicalJson(files))
          throw new RevisionConflictError("Для этого слияния уже принято другое решение.");
        return job.id;
      }
      const snapshot = payload.conflictSnapshot as BranchConflictSnapshot | undefined;
      if (
        job.status !== branchUpdateWaitingStatus ||
        payload.reservationReleased ||
        snapshot?.merge?.conflictId !== input.conflictId ||
        snapshot.merge.operationId !== job.id
      )
        throw new RevisionConflictError("Конфликт слияния изменился. Обновите данные операции.");
      const policyError = mergeResolutionPolicyError(snapshot.updatePolicy);
      if (policyError) throw new RevisionConflictError(policyError);
      if (
        !snapshot.files.length ||
        snapshot.unsupportedReason ||
        snapshot.files.some((file) => file.kind === "unsupported") ||
        files.length !== snapshot.files.length ||
        new Set(files.map((file) => file.path)).size !== files.length ||
        files.some((file) => !snapshot.files.some((item) => item.path === file.path))
      )
        throw new RevisionConflictError("Выберите решение для каждого поддерживаемого файла.");
      await tx
        .selectFrom("branch_contexts")
        .select("id")
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", snapshot.branch)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const blockers = await new PushDocsRepository(tx).getBranchConflictBlockers(
        input.projectId,
        snapshot.branch,
        job.id,
      );
      if (blockers.paths.length || blockers.busy)
        throw new RevisionConflictError(branchUpdateMessages.pendingChanges);
      await tx
        .updateTable("jobs")
        .set({
          status: "queued",
          available_at: new Date(),
          locked_at: null,
          last_error: null,
          updated_at: new Date(),
          payload: {
            ...payload,
            userId: input.userId,
            oauthGrantId: input.oauthGrantId,
            resolutionSnapshot: snapshot,
            resolutionFiles: files,
            conflictSnapshot: undefined,
            retryBaseAttempt: job.attempts,
          },
        })
        .where("id", "=", job.id)
        .execute();
      return job.id;
    });
  }

  async continueRebaseUpdate(input: {
    projectId: string;
    operationId: string;
    conflictId: string;
    files: BranchConflictResolution;
    userId: string;
    oauthGrantId?: string;
  }) {
    await this.requireProjectAccess(input.userId, input.projectId, "branch:push");
    const files = branchConflictResolutionSchema
      .parse(input.files)
      .sort((a, b) => a.path.localeCompare(b.path));
    return this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", input.operationId)
        .where("kind", "=", branchUpdateJobKind)
        .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const payload = job.payload as Record<string, unknown>;
      const progress = payload.rebaseProgress as RebaseProgress | undefined;
      const accepted = progress?.resolutions.find((item) => item.conflictId === input.conflictId);
      if (accepted) {
        if (canonicalJson(accepted.files) !== canonicalJson(files))
          throw new RevisionConflictError("Для этого коммита уже принято другое решение.");
        return job.id;
      }
      const snapshot = payload.conflictSnapshot as BranchConflictSnapshot | undefined;
      if (
        job.status !== branchUpdateWaitingStatus ||
        payload.reservationReleased ||
        !progress ||
        !snapshot?.rebase ||
        snapshot.rebase.conflictId !== input.conflictId
      )
        throw new RevisionConflictError("Конфликтный коммит изменился. Обновите данные операции.");
      const policyError = conflictResolutionPolicyError(snapshot);
      if (policyError) throw new RevisionConflictError(policyError);
      if (
        snapshot.unsupportedReason ||
        snapshot.files.some((file) => file.kind === "unsupported") ||
        files.length !== snapshot.files.length ||
        new Set(files.map((file) => file.path)).size !== files.length ||
        files.some((file) => !snapshot.files.some((item) => item.path === file.path))
      )
        throw new RevisionConflictError("Выберите решение для каждого поддерживаемого файла.");
      const resolutions = [
        ...progress.resolutions,
        { conflictId: input.conflictId, commitSha: snapshot.rebase.commitSha, files },
      ];
      if (Buffer.byteLength(JSON.stringify(resolutions)) > branchUpdateLimits.resolutionBytes)
        throw new RevisionConflictError(
          "Сохранённые решения rebase превышают допустимый размер. Завершите обновление через Git.",
        );
      await tx
        .updateTable("jobs")
        .set({
          status: "queued",
          available_at: new Date(),
          locked_at: null,
          last_error: null,
          updated_at: new Date(),
          payload: {
            ...payload,
            rebaseProgress: { ...progress, resolutions },
            conflictSnapshot: undefined,
            retryBaseAttempt: job.attempts,
            userId: input.userId,
            oauthGrantId: input.oauthGrantId,
          },
        })
        .where("id", "=", job.id)
        .execute();
      return job.id;
    });
  }

  async cancelRebaseUpdate(
    projectId: string,
    operationId: string,
    conflictId: string,
    userId: string,
  ) {
    await this.requireProjectAccess(userId, projectId, "branch:push");
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", operationId)
        .where("kind", "=", branchUpdateJobKind)
        .where(sql<string>`payload->>'projectId'`, "=", projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const payload = job.payload as Record<string, unknown>;
      if (payload.cancelledConflictId === conflictId) return;
      const snapshot = payload.conflictSnapshot as BranchConflictSnapshot | undefined;
      if (
        job.status !== branchUpdateWaitingStatus ||
        (snapshot?.rebase?.conflictId ?? snapshot?.merge?.conflictId) !== conflictId ||
        payload.preparedUpdate
      )
        throw new RevisionConflictError(
          "Отменить обновление можно во время ожидания текущего конфликта.",
        );
      await tx
        .updateTable("jobs")
        .set({
          status: "failed",
          locked_at: null,
          updated_at: new Date(),
          last_error: snapshot?.rebase
            ? "Rebase отменён пользователем. Удалённая ветка не изменена."
            : "Обновление отменено пользователем. Удалённая ветка не изменена.",
          payload: { ...payload, reservationReleased: true, cancelledConflictId: conflictId },
        })
        .where("id", "=", job.id)
        .execute();
    });
  }

  async savePreparedBranchUpdate(
    jobId: string,
    attempt: number,
    preparedUpdate: PreparedBranchUpdate & { targetKey: string },
  ) {
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("kind", "=", branchUpdateJobKind)
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirst();
      if (!job) throw new RevisionConflictError("Обновление уже передано другому обработчику.");
      const payload = job.payload as Record<string, unknown>;
      const existing = payload.preparedUpdate as typeof preparedUpdate | undefined;
      if (
        existing &&
        (existing.version !== preparedUpdate.version ||
          existing.strategy !== preparedUpdate.strategy ||
          existing.branch !== preparedUpdate.branch ||
          existing.sourceBranch !== preparedUpdate.sourceBranch ||
          existing.parentSha !== preparedUpdate.parentSha ||
          existing.sourceSha !== preparedUpdate.sourceSha ||
          existing.sha !== preparedUpdate.sha ||
          existing.targetKey !== preparedUpdate.targetKey ||
          JSON.stringify(existing.commits) !== JSON.stringify(preparedUpdate.commits))
      )
        throw new RevisionConflictError("Результат обновления уже сохранён.");
      await tx
        .updateTable("jobs")
        .set({ payload: { ...payload, preparedUpdate }, updated_at: new Date() })
        .where("id", "=", jobId)
        .execute();
    });
  }

  async listBranchesNeedingAttention(projectId: string) {
    const [reviews, updates] = await Promise.all([
      this.database
        .selectFrom("change_requests")
        .select(["source_branch", "details"])
        .where("project_id", "=", projectId)
        .where("state", "=", "open")
        .execute(),
      this.database
        .selectFrom("jobs")
        .select(["payload", "status"])
        .where("kind", "=", branchUpdateJobKind)
        .where("status", "in", ["queued", "running", "failed", branchUpdateWaitingStatus])
        .where(sql<string>`payload->>'projectId'`, "=", projectId)
        .execute(),
    ]);
    return [
      ...new Set([
        ...reviews
          .filter(
            ({ details }) =>
              details?.source?.isFork === false && hasBranchConflicts(details.readiness.reason),
          )
          .map((review) => review.source_branch),
        ...updates.flatMap((job) => {
          const payload = job.payload as Record<string, unknown>;
          return !payload.reservationReleased &&
            (job.status === branchUpdateWaitingStatus ||
              (!payload.preparedUpdate && payload.conflictSnapshot)) &&
            typeof payload.branch === "string"
            ? [payload.branch]
            : [];
        }),
      ]),
    ];
  }

  private async assertBranchNotResolving(
    tx: Kysely<Database> | Transaction<Database>,
    projectId: string,
    branch: string,
  ) {
    if (await new PushDocsRepository(tx).getActiveConflictMerge(projectId, branch))
      throw new RevisionConflictError(
        "Ветка обновляется или в неё отправляется решение конфликтов. Дождитесь завершения или повторите остановленную отправку.",
      );
  }

  async getBranchConflictBlockers(projectId: string, branch: string, excludedOperationId?: string) {
    const [drafts, attachments, merge, context] = await Promise.all([
      this.listDraftFiles(projectId, branch),
      this.listAttachmentsForBranch(projectId, branch),
      this.getActiveConflictMerge(projectId, branch),
      this.database
        .selectFrom("branch_contexts")
        .select("id")
        .where("project_id", "=", projectId)
        .where("full_ref", "=", normalizeBranchRef(branch))
        .executeTakeFirst(),
    ]);
    const changes = context
      ? await this.database
          .selectFrom("change_sets")
          .select("status")
          .where("branch_context_id", "=", context.id)
          .where("status", "in", ["submitting", "conflicted"])
          .execute()
      : [];
    const upload = context
      ? await this.database
          .selectFrom("upload_leases")
          .select("id")
          .where("branch_context_id", "=", context.id)
          .where("expires_at", ">", new Date())
          .executeTakeFirst()
      : undefined;
    return {
      branch,
      paths: [
        ...new Set([
          ...drafts.map((file) => file.path),
          ...attachments.map((file) => file.repository_path),
        ]),
      ],
      busy: Boolean(changes.length || upload || (merge && merge.id !== excludedOperationId)),
      mergeJobId: merge?.id,
      mergeFailed: merge?.status === "failed",
    };
  }

  async enqueueConflictInspection(
    input: {
      projectId: string;
      reviewId: string;
      externalReviewId: string;
      branch: string;
      sourceBranch: string;
      userId: string;
      refresh?: boolean;
      oauthGrantId?: string;
    },
    cache?: {
      parentSha: string;
      sourceSha: string;
      repositoryKey: string;
      updatePolicy?: BranchUpdatePolicy;
    },
  ) {
    return this.transaction(async (tx) => {
      await tx
        .selectFrom("projects")
        .select("id")
        .where("id", "=", input.projectId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      if (cache) {
        const completed = await new PushDocsRepository(tx).findConflictInspection({
          ...input,
          ...cache,
        });
        if (completed) return completed.id;
      }
      const active = await tx
        .selectFrom("jobs")
        .select("id")
        .where("kind", "=", "branch.conflicts")
        .where("status", "in", ["queued", "running"])
        .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
        .where(sql<string>`payload->>'reviewId'`, "=", input.reviewId)
        .where(sql<string>`payload->>'branch'`, "=", input.branch)
        .where(sql<string>`payload->>'sourceBranch'`, "=", input.sourceBranch)
        .executeTakeFirst();
      if (active) return active.id;
      const job = await tx
        .insertInto("jobs")
        .values({ kind: "branch.conflicts", payload: input })
        .returning("id")
        .executeTakeFirstOrThrow();
      return job.id;
    });
  }

  async findConflictInspection(input: {
    projectId: string;
    reviewId: string;
    branch: string;
    sourceBranch: string;
    parentSha: string;
    sourceSha: string;
    repositoryKey: string;
    updatePolicy?: BranchUpdatePolicy;
  }) {
    const jobs = await this.database
      .selectFrom("jobs")
      .select(["id", "payload"])
      .where("kind", "=", "branch.conflicts")
      .where("status", "=", "done")
      .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
      .where(sql<string>`payload->>'reviewId'`, "=", input.reviewId)
      .where(sql<string>`payload->>'branch'`, "=", input.branch)
      .where(sql<string>`payload->>'sourceBranch'`, "=", input.sourceBranch)
      .orderBy("updated_at", "desc")
      .limit(branchConflictCache.entries)
      .execute();
    for (const job of jobs) {
      const payload = job.payload as {
        targetKey?: string;
        conflictSnapshot?: BranchConflictSnapshot;
      };
      const snapshot = payload.conflictSnapshot;
      if (
        payload.targetKey === input.repositoryKey &&
        snapshot?.inspectionVersion === branchConflictCache.version &&
        (!input.updatePolicy ||
          sameBranchUpdatePolicy(input.updatePolicy, snapshot.updatePolicy)) &&
        snapshot.parentSha === input.parentSha &&
        snapshot.sourceSha === input.sourceSha
      )
        return { id: job.id, snapshot };
    }
    return undefined;
  }

  async saveConflictInspection(
    jobId: string,
    attempt: number,
    snapshot: BranchConflictSnapshot,
    targetKey: string,
  ) {
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("kind", "=", "branch.conflicts")
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await tx
        .updateTable("jobs")
        .set({
          payload: { ...(job.payload as object), conflictSnapshot: snapshot, targetKey },
          updated_at: new Date(),
        })
        .where("id", "=", jobId)
        .execute();
    });
  }

  async queueConflictMerge(input: {
    projectId: string;
    inspectionId: string;
    files: BranchConflictResolution;
    userId: string;
    oauthGrantId?: string;
  }) {
    await this.requireProjectAccess(input.userId, input.projectId, "branch:push");
    return this.transaction(async (tx) => {
      const inspection = await tx
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", input.inspectionId)
        .where("kind", "=", "branch.conflicts")
        .where("status", "=", "done")
        .where(sql<string>`payload->>'projectId'`, "=", input.projectId)
        .executeTakeFirstOrThrow();
      const payload = inspection.payload as {
        conflictSnapshot: BranchConflictSnapshot;
        reviewId: string;
        externalReviewId: string;
        targetKey: string;
      };
      const snapshot = payload.conflictSnapshot;
      if (
        !snapshot?.files.length ||
        snapshot.unsupportedReason ||
        snapshot.files.some((file) => file.kind === "unsupported")
      )
        throw new RevisionConflictError("Этот конфликт нужно разрешить в Git-провайдере.");
      const policyError = mergeResolutionPolicyError(snapshot.updatePolicy);
      if (policyError) throw new RevisionConflictError(policyError);
      if (
        input.files.length !== snapshot.files.length ||
        new Set(input.files.map((file) => file.path)).size !== input.files.length ||
        input.files.some((file) => !snapshot.files.some((item) => item.path === file.path))
      )
        throw new RevisionConflictError("Выберите решение для каждого файла.");
      await tx
        .selectFrom("branch_contexts")
        .select("id")
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", snapshot.branch)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const blockers = await new PushDocsRepository(tx).getBranchConflictBlockers(
        input.projectId,
        snapshot.branch,
      );
      if (blockers.busy || blockers.paths.length)
        throw new RevisionConflictError(branchUpdateMessages.pendingChanges);
      const job = await tx
        .insertInto("jobs")
        .values({
          kind: "branch.merge",
          payload: {
            projectId: input.projectId,
            userId: input.userId,
            inspectionId: input.inspectionId,
            reviewId: payload.reviewId,
            externalReviewId: payload.externalReviewId,
            targetKey: payload.targetKey,
            branch: snapshot.branch,
            sourceBranch: snapshot.sourceBranch,
            resolutionSnapshot: snapshot,
            resolutionFiles: input.files,
            oauthGrantId: input.oauthGrantId,
          },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return job.id;
    });
  }

  async releaseBranchMergeReservation(jobId: string, attempt: number) {
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await tx
        .updateTable("jobs")
        .set({ payload: { ...(job.payload as object), reservationReleased: true } })
        .where("id", "=", jobId)
        .execute();
    });
  }

  async retryConflictMerge(
    projectId: string,
    jobId: string,
    userId: string,
    oauthGrantId?: string,
  ) {
    await this.requireProjectAccess(userId, projectId, "branch:push");
    await this.transaction(async (tx) => {
      const job = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", jobId)
        .where("kind", "=", "branch.merge")
        .where("status", "=", "failed")
        .where(sql<string>`payload->>'projectId'`, "=", projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const payload = job.payload as Record<string, unknown>;
      if (!payload.inspectionId || !payload.preparedMerge || payload.reservationReleased)
        throw new RevisionConflictError("Заново получите список конфликтов.");
      await tx
        .updateTable("jobs")
        .set({
          status: "queued",
          available_at: new Date(),
          last_error: null,
          payload: { ...payload, userId, oauthGrantId },
        })
        .where("id", "=", jobId)
        .execute();
    });
    return jobId;
  }

  async savePreparedBranchMerge(
    jobId: string,
    attempt: number,
    preparedMerge: {
      branch: string;
      parentSha: string;
      sourceSha: string;
      sha: string;
      targetKey: string;
      updatePolicy?: BranchUpdatePolicy;
    },
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      const job = await transaction
        .selectFrom("jobs")
        .select("payload")
        .where("id", "=", jobId)
        .where("kind", "=", "branch.merge")
        .where("status", "=", "running")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirst();
      if (!job)
        throw new RevisionConflictError("Операция слияния уже передана другому обработчику");
      const payload = job.payload as Record<string, unknown>;
      const existing = payload.preparedMerge as typeof preparedMerge | undefined;
      if (
        existing &&
        (existing.branch !== preparedMerge.branch ||
          existing.parentSha !== preparedMerge.parentSha ||
          existing.sourceSha !== preparedMerge.sourceSha ||
          existing.sha !== preparedMerge.sha ||
          existing.targetKey !== preparedMerge.targetKey ||
          ((existing.updatePolicy || preparedMerge.updatePolicy) &&
            !sameBranchUpdatePolicy(existing.updatePolicy, preparedMerge.updatePolicy)))
      )
        throw new RevisionConflictError("Результат слияния уже сохранён");
      await transaction
        .updateTable("jobs")
        .set({
          payload: { ...payload, preparedMerge },
          updated_at: new Date(),
        })
        .where("id", "=", jobId)
        .execute();
    });
  }

  async enqueueBranchSyncIfStale(
    projectId: string,
    branch: string,
    maxAgeMs = 120_000,
  ): Promise<string | null> {
    const fullRef = normalizeBranchRef(branch);
    return this.transaction(async (tx) => {
      await tx
        .selectFrom("projects")
        .select("id")
        .where("id", "=", projectId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const store = new PushDocsRepository(tx);
      const active = await store.getActiveBranchImport(projectId, fullRef);
      if (active) return active.id;
      const cached = await tx
        .selectFrom("branch_contexts")
        .select("updated_at")
        .where("project_id", "=", projectId)
        .where("full_ref", "=", fullRef)
        .orderBy("generation", "desc")
        .executeTakeFirst();
      if (cached && new Date(cached.updated_at).getTime() >= Date.now() - maxAgeMs) return null;
      return store.enqueueBranchSync(projectId, fullRef);
    });
  }

  async enqueueBranchCreation(input: {
    oauthGrantId?: string;
    projectId: string;
    sourceBranch: string;
    sourceSha: string;
    branch: string;
    userId: string;
  }): Promise<string> {
    const job = await this.database
      .insertInto("jobs")
      .values({
        kind: "branch.create",
        payload: {
          projectId: input.projectId,
          oauthGrantId: input.oauthGrantId,
          sourceBranch: normalizeBranchRef(input.sourceBranch),
          sourceSha: input.sourceSha,
          branch: normalizeBranchRef(input.branch),
          userId: input.userId,
        },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return job.id;
  }

  async enqueueReviewCreation(
    projectId: string,
    branch: string,
    title: string,
    userId: string,
    options?: { targetBranch?: string; description?: string; oauthGrantId?: string },
  ) {
    const job = await this.database
      .insertInto("jobs")
      .values({
        kind: "review.create",
        payload: { projectId, branch: normalizeBranchRef(branch), title, userId, ...options },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return job.id;
  }

  async requireMcpGrant(grantId: string, userId: string, projectId: string, scope: string) {
    await new McpRepository(this.database).requireGrant(grantId, userId, projectId, scope);
  }

  /** Refresh one live review, invalidating its checks when the head SHA changes. */
  async upsertOpenReview(input: {
    projectId: string;
    externalId: string;
    headSha: string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    url: string;
    details: ChangeRequestDetails;
  }) {
    const values = {
      project_id: input.projectId,
      external_id: input.externalId,
      source_branch: input.sourceBranch,
      source_branch_is_local: input.details.source ? !input.details.source.isFork : null,
      target_branch: input.targetBranch,
      title: input.title,
      provider_url: input.url,
      details: JSON.stringify(input.details),
      state: "open" as const,
      updated_at: new Date(),
    };
    return this.transaction(async (transaction) => {
      // Keep the stored SHA during the upsert so its row lock protects the comparison below.
      const stored = await transaction
        .insertInto("change_requests")
        .values({ ...values, head_sha: input.headSha })
        .onConflict((conflict) =>
          conflict.columns(["project_id", "external_id"]).doUpdateSet(values),
        )
        .returning(["id", "head_sha"])
        .executeTakeFirstOrThrow();
      if (stored.head_sha !== input.headSha) {
        await transaction
          .deleteFrom("check_runs")
          .where("change_request_id", "=", stored.id)
          .execute();
        await transaction
          .updateTable("change_requests")
          .set({ head_sha: input.headSha })
          .where("id", "=", stored.id)
          .execute();
      }
      return { id: stored.id };
    });
  }

  async getMcpConflictInspection(projectId: string, inspectionId: string) {
    const job = await this.database
      .selectFrom("jobs")
      .select(["payload", "status", "kind"])
      .where("id", "=", inspectionId)
      .where("kind", "in", ["branch.conflicts", branchUpdateJobKind])
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .executeTakeFirst();
    if (!job) return undefined;
    const payload = job.payload as Record<string, unknown>;
    return {
      status: job.status,
      branchOnly:
        job.kind === branchUpdateJobKind &&
        payload.branchOnly === true &&
        !payload.reviewId &&
        !payload.externalReviewId,
      branch: payload.branch,
      sourceBranch: payload.sourceBranch,
      repositoryKey: payload.repositoryKey,
      externalReviewId:
        typeof payload.externalReviewId === "string" ? payload.externalReviewId : undefined,
      targetKey: payload.targetKey,
      snapshot: payload.conflictSnapshot as BranchConflictSnapshot | undefined,
    };
  }

  async getMcpOperation(projectId: string, operationId: string) {
    const job = await this.database
      .selectFrom("jobs")
      .select(["status", "last_error", "payload", "kind"])
      .where("id", "=", operationId)
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .executeTakeFirst();
    if (!job) return undefined;
    const payload = job.payload as Record<string, unknown>;
    const branch = typeof payload.branch === "string" ? payload.branch : "";
    let reviewQuery = this.database
      .selectFrom("change_requests")
      .select(["id", "external_id", "provider_url", "head_sha"])
      .where("project_id", "=", projectId)
      .where("source_branch", "=", branch)
      .where("state", "=", "open");
    if (typeof payload.targetBranch === "string")
      reviewQuery = reviewQuery.where("target_branch", "=", payload.targetBranch);
    const review = await reviewQuery.orderBy("updated_at", "desc").executeTakeFirst();
    const submitted =
      typeof payload.changeSetId === "string"
        ? await this.database
            .selectFrom("domain_events")
            .select("payload")
            .where("project_id", "=", projectId)
            .where("entity_id", "=", payload.changeSetId)
            .where("type", "=", "change-set.submitted")
            .orderBy("sequence", "desc")
            .executeTakeFirst()
        : undefined;
    const commit = submitted?.payload as { commitSha?: string; commitUrl?: string } | undefined;
    const state = await this.database
      .selectFrom("branch_contexts")
      .select("head_commit_sha")
      .where("project_id", "=", projectId)
      .where("full_ref", "=", branch)
      .orderBy("generation", "desc")
      .executeTakeFirst();
    const checks = review ? await this.listChecks(review.id) : [];
    const preview = checks.find((check) => check.name === "preview:deploy");
    return {
      status: job.status,
      stage: typeof payload.progress === "string" ? payload.progress : null,
      error: job.last_error
        ? { code: "OPERATION_FAILED", message: "Operation failed. Inspect PushDocs for details." }
        : null,
      result: {
        branch,
        ...(job.status === branchUpdateWaitingStatus && payload.conflictSnapshot
          ? {
              needsConflictResolution: true,
              inspectionId: operationId,
              comparisonKind: (payload.conflictSnapshot as BranchConflictSnapshot).rebase
                ? "rebase"
                : "merge",
              rebase: (payload.conflictSnapshot as BranchConflictSnapshot).rebase,
            }
          : {}),
        ...branchOperationRecovery(job),
        ...(job.status === "done" && payload.preparedUpdate
          ? {
              updateOutcome:
                (payload.preparedUpdate as PreparedBranchUpdate).sha ===
                (payload.preparedUpdate as PreparedBranchUpdate).parentSha
                  ? "already_current"
                  : "updated",
              strategy: (payload.preparedUpdate as PreparedBranchUpdate).strategy,
            }
          : {}),
        ...(job.last_error && /[Кк]онфликт|[Cc]onflict|Rebase остановлен/.test(job.last_error)
          ? { needsConflictAnalysis: true }
          : {}),
        commitSha: commit?.commitSha ?? (payload.changeSetId ? undefined : state?.head_commit_sha),
        commitUrl: commit?.commitUrl,
        currentBranchSha: state?.head_commit_sha,
        reviewMatchesCommit: Boolean(commit?.commitSha && review?.head_sha === commit.commitSha),
        reviewUrl: review?.provider_url,
        reviewNumber: review?.external_id,
        ciPreviewStatus:
          !commit?.commitSha || review?.head_sha !== commit.commitSha
            ? "pending"
            : (preview?.conclusion ?? "unavailable"),
        reviewStatus: review ? "ready" : payload.createReview ? "pending" : "not_requested",
      },
    };
  }

  async getProjectJob(projectId: string, jobId: string) {
    const job = await this.database
      .selectFrom("jobs")
      .select(["status", "last_error", "payload", "attempts", "kind"])
      .where("id", "=", jobId)
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .executeTakeFirst();
    if (!job) return undefined;
    const payload = job.payload as Record<string, unknown>;
    const progress = payload.progress;
    const transfer = payload.transferProgress as Partial<GitTransferProgress> | undefined;
    const transferProgress =
      transfer &&
      typeof transfer.receivedBytes === "number" &&
      Number.isFinite(transfer.receivedBytes) &&
      transfer.receivedBytes >= 0
        ? {
            receivedBytes: transfer.receivedBytes,
            totalBytes:
              typeof transfer.totalBytes === "number" &&
              Number.isFinite(transfer.totalBytes) &&
              transfer.totalBytes >= transfer.receivedBytes
                ? transfer.totalBytes
                : null,
          }
        : undefined;
    const counts = payload.progressCounts as
      | { completed?: unknown; total?: unknown }
      | null
      | undefined;
    const progressCounts =
      counts && typeof counts.completed === "number" && typeof counts.total === "number"
        ? { completed: counts.completed, total: counts.total }
        : null;
    return {
      status: job.status,
      last_error: job.last_error,
      attempt: jobAttempt(job),
      maxAttempts: jobRetryPolicy.maxAttempts,
      ...(job.kind === branchUpdateJobKind ? { branchUpdateOperation: true } : {}),
      ...(payload.conflictSnapshot
        ? { conflictSnapshot: payload.conflictSnapshot as BranchConflictSnapshot }
        : {}),
      progress: typeof progress === "string" ? progress : null,
      progressCounts,
      ...(transferProgress ? { transferProgress, progressAttempt: job.attempts } : {}),
    };
  }

  async acquirePreview(input: {
    branch: string;
    clientId: string;
    leaseTtlMs?: number;
    portFrom: number;
    portTo: number;
    projectId: string;
    userId: string;
  }) {
    const branch = normalizeBranchRef(input.branch);
    return this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const now = new Date();
      const workspace = await transaction
        .selectFrom("preview_workspaces")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("branch", "=", branch)
        .executeTakeFirst();
      if (workspace?.delete_requested)
        throw new Error("Предпросмотр удаляется. Дождитесь завершения.");
      if (workspace?.deleted)
        await transaction
          .deleteFrom("preview_workspaces")
          .where("project_id", "=", input.projectId)
          .where("branch", "=", branch)
          .execute();
      await new PushDocsRepository(transaction).expirePreviewLeases(now);
      const leased = new Set(
        (await transaction.selectFrom("preview_leases").select("session_id").execute()).map(
          (row) => row.session_id,
        ),
      );
      const orphaned = (
        await transaction
          .selectFrom("preview_sessions")
          .select("id")
          .where("desired_state", "=", "running")
          .execute()
      ).filter((row) => !leased.has(row.id));
      if (orphaned.length > 0)
        await transaction
          .updateTable("preview_sessions")
          .set({ desired_state: "stopped", updated_at: now })
          .where(
            "id",
            "in",
            orphaned.map((row) => row.id),
          )
          .execute();
      let session = await transaction
        .selectFrom("preview_sessions")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("branch", "=", branch)
        .forUpdate()
        .executeTakeFirst();
      if (!session) {
        const occupied = new Set(
          (
            await transaction
              .selectFrom("preview_sessions")
              .select("port")
              .where("desired_state", "=", "running")
              .execute()
          ).map((row) => row.port),
        );
        const port = Array.from(
          { length: input.portTo - input.portFrom + 1 },
          (_, index) => input.portFrom + index,
        ).find((candidate) => !occupied.has(candidate));
        if (!port) throw new Error("Нет свободного порта для предпросмотра");
        await transaction
          .deleteFrom("preview_sessions")
          .where("port", "=", port)
          .where("desired_state", "=", "stopped")
          .execute();
        session = await transaction
          .insertInto("preview_sessions")
          .values({ branch, port, project_id: input.projectId })
          .returningAll()
          .executeTakeFirstOrThrow();
      } else if (session.desired_state === "stopped" || session.status === "failed") {
        session = await transaction
          .updateTable("preview_sessions")
          .set({
            desired_state: "running",
            user_stopped: false,
            last_error: null,
            status: "queued",
            updated_at: now,
          })
          .where("id", "=", session.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      await transaction
        .insertInto("preview_leases")
        .values({
          client_id: input.clientId,
          released_at: null,
          expires_at: new Date(
            now.getTime() + Math.min(1_800_000, Math.max(60_000, input.leaseTtlMs ?? 60_000)),
          ),
          session_id: session.id,
          user_id: input.userId,
        })
        .onConflict((conflict) =>
          conflict.columns(["session_id", "user_id", "client_id"]).doUpdateSet({
            released_at: null,
            expires_at: new Date(
              now.getTime() + Math.min(1_800_000, Math.max(60_000, input.leaseTtlMs ?? 60_000)),
            ),
          }),
        )
        .execute();
      return session;
    });
  }

  async stopPreview(projectId: string, branch: string) {
    await this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const session = await transaction
        .selectFrom("preview_sessions")
        .select("id")
        .where("project_id", "=", projectId)
        .where("branch", "=", normalizeBranchRef(branch))
        .executeTakeFirst();
      if (!session) return;
      await transaction.deleteFrom("preview_leases").where("session_id", "=", session.id).execute();
      await transaction
        .updateTable("preview_sessions")
        .set({
          desired_state: "stopped",
          user_stopped: true,
          last_error: null,
          updated_at: new Date(),
        })
        .where("id", "=", session.id)
        .execute();
    });
  }

  async isPreviewCurrent(session: {
    project_id: string;
    branch: string;
    head_sha: string | null;
    revision: number;
  }) {
    const state = await this.getBranchState(session.project_id, session.branch);
    return (
      session.head_sha === state.branch.head_commit_sha &&
      session.revision === (state.changeSet?.revision ?? 0)
    );
  }

  async heartbeatPreview(sessionId: string, userId: string, clientId: string): Promise<boolean> {
    const result = await this.database
      .updateTable("preview_leases")
      .set({ expires_at: new Date(Date.now() + 60_000) })
      .where("session_id", "=", sessionId)
      .where("user_id", "=", userId)
      .where("client_id", "=", clientId)
      .where("released_at", "is", null)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async releasePreview(
    sessionId: string,
    userId: string,
    clientId: string,
    idleTtlMs = 0,
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      if (idleTtlMs > 0) {
        const session = await transaction
          .selectFrom("preview_sessions")
          .select("desired_state")
          .where("id", "=", sessionId)
          .executeTakeFirst();
        if (session?.desired_state === "running") {
          const now = new Date();
          await transaction
            .updateTable("preview_leases")
            .set({ released_at: now, expires_at: new Date(now.getTime() + idleTtlMs) })
            .where("session_id", "=", sessionId)
            .where("user_id", "=", userId)
            .where("client_id", "=", clientId)
            .where("released_at", "is", null)
            .execute();
        }
        return;
      }
      await transaction
        .deleteFrom("preview_leases")
        .where("session_id", "=", sessionId)
        .where("user_id", "=", userId)
        .where("client_id", "=", clientId)
        .execute();
      const lease = await transaction
        .selectFrom("preview_leases")
        .select("session_id")
        .where("session_id", "=", sessionId)
        .where("expires_at", ">", new Date())
        .executeTakeFirst();
      if (!lease)
        await transaction
          .updateTable("preview_sessions")
          .set({ desired_state: "stopped", updated_at: new Date() })
          .where("id", "=", sessionId)
          .execute();
    });
  }

  async getPreviewSession(projectId: string, branch: string) {
    return this.database
      .selectFrom("preview_sessions")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("branch", "=", normalizeBranchRef(branch))
      .executeTakeFirst();
  }

  async attachPreview(input: {
    projectId: string;
    branch: string;
    userId: string;
    clientId: string;
  }) {
    return this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const now = new Date();
      await new PushDocsRepository(transaction).expirePreviewLeases(now);
      const session = await transaction
        .selectFrom("preview_sessions")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("branch", "=", normalizeBranchRef(input.branch))
        .where("desired_state", "=", "running")
        .where("status", "!=", "failed")
        .executeTakeFirst();
      if (!session) return undefined;
      const lease = await transaction
        .selectFrom("preview_leases")
        .select("session_id")
        .where("session_id", "=", session.id)
        .where("expires_at", ">", now)
        .executeTakeFirst();
      if (!lease) return undefined;
      await transaction
        .deleteFrom("preview_leases")
        .where("session_id", "=", session.id)
        .where("released_at", "is not", null)
        .execute();
      await transaction
        .insertInto("preview_leases")
        .values({
          session_id: session.id,
          user_id: input.userId,
          client_id: input.clientId,
          released_at: null,
          expires_at: new Date(now.getTime() + 60_000),
        })
        .onConflict((conflict) =>
          conflict.columns(["session_id", "user_id", "client_id"]).doUpdateSet({
            released_at: null,
            expires_at: new Date(now.getTime() + 60_000),
          }),
        )
        .execute();
      return session;
    });
  }

  private async expirePreviewLeases(now: Date) {
    const abandoned = await this.database
      .selectFrom("preview_leases")
      .selectAll()
      .where("expires_at", "<", now)
      .where("released_at", "is", null)
      .where("client_id", "not like", "mcp:%")
      .execute();
    for (const lease of abandoned) {
      await this.database
        .updateTable("preview_leases")
        .set({
          released_at: lease.expires_at,
          expires_at: new Date(lease.expires_at.getTime() + browserPreviewIdleTtlMs),
        })
        .where("session_id", "=", lease.session_id)
        .where("user_id", "=", lease.user_id)
        .where("client_id", "=", lease.client_id)
        .where("released_at", "is", null)
        .where("expires_at", "<", now)
        .execute();
    }
    await this.database.deleteFrom("preview_leases").where("expires_at", "<", now).execute();
  }

  async reconcilePreviewLeases(): Promise<void> {
    await this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const agentLeases = await transaction
        .selectFrom("preview_leases")
        .innerJoin("preview_sessions", "preview_sessions.id", "preview_leases.session_id")
        .select([
          "preview_leases.client_id",
          "preview_leases.user_id",
          "preview_leases.session_id",
          "preview_sessions.project_id",
        ])
        .where("preview_leases.client_id", "like", "mcp:%")
        .execute();
      for (const lease of agentLeases) {
        try {
          await new McpRepository(transaction).requireGrant(
            lease.client_id.slice(4),
            lease.user_id,
            lease.project_id,
            "pushdocs:preview",
          );
          await new PushDocsRepository(transaction).requireProjectAccess(
            lease.user_id,
            lease.project_id,
          );
        } catch {
          await transaction
            .deleteFrom("preview_leases")
            .where("session_id", "=", lease.session_id)
            .where("user_id", "=", lease.user_id)
            .where("client_id", "=", lease.client_id)
            .execute();
        }
      }
      await new PushDocsRepository(transaction).expirePreviewLeases(new Date());
      const leased = new Set(
        (await transaction.selectFrom("preview_leases").select("session_id").execute()).map(
          (row) => row.session_id,
        ),
      );
      const orphaned = (
        await transaction
          .selectFrom("preview_sessions")
          .select("id")
          .where("desired_state", "=", "running")
          .execute()
      ).filter((row) => !leased.has(row.id));
      if (orphaned.length > 0)
        await transaction
          .updateTable("preview_sessions")
          .set({ desired_state: "stopped", updated_at: new Date() })
          .where(
            "id",
            "in",
            orphaned.map((row) => row.id),
          )
          .execute();
    });
  }

  async listPreviewInventory(projectId?: string) {
    let query = this.database.selectFrom("preview_workspaces").selectAll();
    if (projectId) query = query.where("project_id", "=", projectId);
    return query.execute();
  }

  async recordPreviewWorkspace(
    projectId: string,
    branch: string,
    values: {
      preparation_status?: "queued" | "starting" | "stopped" | "failed";
      created_at?: Date;
      ready_at?: Date | null;
      startup_ms?: number | null;
      disk_bytes?: number | null;
      expires_at?: Date | null;
      deleted?: boolean;
      delete_requested?: boolean;
    },
  ) {
    await this.database
      .insertInto("preview_workspaces")
      .values({ project_id: projectId, branch: normalizeBranchRef(branch), ...values })
      .onConflict((conflict) => conflict.columns(["project_id", "branch"]).doUpdateSet(values))
      .execute();
  }

  async requestPreviewDeletion(projectId: string, branch: string) {
    await this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const project = await transaction
        .selectFrom("projects")
        .select("default_branch")
        .where("id", "=", projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (normalizeBranchRef(branch) === project.default_branch)
        throw new Error("Предпросмотр основной ветки нельзя удалить");
      await transaction
        .insertInto("preview_workspaces")
        .values({
          project_id: projectId,
          branch: normalizeBranchRef(branch),
          delete_requested: true,
        })
        .onConflict((conflict) =>
          conflict.columns(["project_id", "branch"]).doUpdateSet({ delete_requested: true }),
        )
        .execute();
      const sessions = await transaction
        .selectFrom("preview_sessions")
        .select("id")
        .where("project_id", "=", projectId)
        .where("branch", "=", normalizeBranchRef(branch))
        .execute();
      for (const session of sessions) {
        await transaction
          .deleteFrom("preview_leases")
          .where("session_id", "=", session.id)
          .execute();
        await transaction.deleteFrom("preview_sessions").where("id", "=", session.id).execute();
      }
    });
  }

  async finishPreviewDeletion(projectId: string, branch: string) {
    await this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const ref = normalizeBranchRef(branch);
      const project = await transaction
        .selectFrom("projects")
        .select("default_branch")
        .where("id", "=", projectId)
        .executeTakeFirst();
      if (project?.default_branch === ref) return;
      const active = await transaction
        .selectFrom("preview_sessions")
        .select("id")
        .where("project_id", "=", projectId)
        .where("branch", "=", ref)
        .where("desired_state", "=", "running")
        .executeTakeFirst();
      if (active) return;
      await transaction
        .deleteFrom("preview_sessions")
        .where("project_id", "=", projectId)
        .where("branch", "=", ref)
        .execute();
      await transaction
        .updateTable("preview_workspaces")
        .set({ deleted: true, delete_requested: false, disk_bytes: 0, expires_at: null })
        .where("project_id", "=", projectId)
        .where("branch", "=", ref)
        .execute();
    });
  }

  async listProjectPreviews(projectId: string) {
    const [project, inventory, sessions, drafts, attachments, leases] = await Promise.all([
      this.database
        .selectFrom("projects")
        .select("default_branch")
        .where("id", "=", projectId)
        .executeTakeFirst(),
      this.listPreviewInventory(projectId),
      this.database
        .selectFrom("preview_sessions")
        .selectAll()
        .where("project_id", "=", projectId)
        .execute(),
      this.database
        .selectFrom("draft_files")
        .innerJoin("change_sets", "change_sets.id", "draft_files.change_set_id")
        .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
        .select(["branch_contexts.full_ref as branch", "draft_files.path"])
        .where("change_sets.project_id", "=", projectId)
        .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
        .execute(),
      this.database
        .selectFrom("attachments")
        .innerJoin("change_sets", "change_sets.id", "attachments.change_set_id")
        .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
        .select(["branch_contexts.full_ref as branch", "attachments.repository_path as path"])
        .where("attachments.project_id", "=", projectId)
        .where("attachments.status", "=", "ready")
        .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
        .execute(),
      this.database
        .selectFrom("preview_leases")
        .innerJoin("preview_sessions", "preview_sessions.id", "preview_leases.session_id")
        .select([
          "preview_leases.session_id",
          "preview_leases.client_id",
          "preview_leases.released_at",
          "preview_leases.expires_at",
        ])
        .where("preview_sessions.project_id", "=", projectId)
        .where("preview_leases.expires_at", ">", new Date())
        .execute(),
    ]);
    const branches = new Set([
      ...(project ? [project.default_branch] : []),
      ...inventory
        .filter(
          (row) =>
            (!row.deleted || row.delete_requested) &&
            (row.ready_at !== null ||
              row.disk_bytes !== null ||
              row.preparation_status === "failed" ||
              row.delete_requested),
        )
        .map((row) => row.branch),
      ...sessions.map((row) => row.branch),
    ]);
    const previews = await Promise.all(
      [...branches].map(async (branch) => {
        const workspace = inventory.find((row) => row.branch === branch);
        const session = sessions.find((row) => row.branch === branch);
        const { status } = previewLifecycle({
          session,
          workspace,
          contentCurrent:
            session?.status === "ready" ? await this.isPreviewCurrent(session) : false,
        });
        const sessionLeases = leases.filter((lease) => lease.session_id === session?.id);
        const browserLeases = sessionLeases.filter((lease) => !lease.client_id.startsWith("mcp:"));
        const idleStopAt =
          session?.desired_state === "running" &&
          browserLeases.length > 0 &&
          browserLeases.every((lease) => lease.released_at !== null)
            ? new Date(Math.max(...sessionLeases.map((lease) => lease.expires_at.getTime())))
            : null;
        return {
          branch,
          isDefault: branch === project?.default_branch,
          status,
          idleStopAt,
          createdAt: workspace?.created_at ?? session?.created_at ?? null,
          readyAt: workspace?.ready_at ?? null,
          startupMs: workspace?.startup_ms ?? null,
          diskBytes: workspace?.disk_bytes ?? null,
          expiresAt:
            branch === project?.default_branch || session?.desired_state === "running"
              ? null
              : (workspace?.expires_at ?? null),
          port: session?.port ?? null,
          stage:
            session?.desired_state === "running"
              ? session.log.trim().split("\n").at(-1)?.slice(0, 240) || null
              : null,
          error: session?.last_error ?? null,
          changedFiles: new Set(
            [...drafts, ...attachments]
              .filter((row) => row.branch === branch)
              .map((row) => row.path),
          ).size,
        };
      }),
    );
    return previews.sort(
      (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.branch.localeCompare(b.branch),
    );
  }

  async listPreviewSessions() {
    return this.database.selectFrom("preview_sessions").selectAll().execute();
  }

  async listPreviewWorkspaces() {
    return this.database
      .selectFrom("branch_contexts")
      .innerJoin("projects", "projects.id", "branch_contexts.project_id")
      .select([
        "branch_contexts.project_id",
        "branch_contexts.full_ref",
        "branch_contexts.head_commit_sha",
        "projects.default_branch",
      ])
      .where("projects.status", "!=", "archived")
      .where((expression) =>
        expression.or([
          expression(
            "branch_contexts.updated_at",
            ">",
            new Date(Date.now() - 7 * 24 * 60 * 60_000),
          ),
          expression("branch_contexts.full_ref", "=", expression.ref("projects.default_branch")),
        ]),
      )
      .where(
        "branch_contexts.id",
        "in",
        this.database.selectFrom("imported_documents").select("branch_context_id").distinct(),
      )
      .orderBy("branch_contexts.updated_at", "desc")
      .execute();
  }

  async updatePreviewSession(
    sessionId: string,
    values: {
      head_sha?: string | null;
      last_error?: string | null;
      log?: string;
      revision?: number;
      status?: "queued" | "starting" | "ready" | "failed" | "stopped";
    },
  ): Promise<void> {
    let query = this.database
      .updateTable("preview_sessions")
      .set({ ...values, updated_at: new Date() })
      .where("id", "=", sessionId);
    if (values.status && values.status !== "stopped")
      query = query.where("desired_state", "=", "running");
    if (values.revision !== undefined && !values.status)
      query = query.where("status", "=", "ready").where("desired_state", "=", "running");
    await query.execute();
  }

  async completePreviewStartup(
    sessionId: string,
    values: { headSha: string; revision: number; startupMs: number },
  ): Promise<boolean> {
    return this.transaction(async (transaction) => {
      await sql`select pg_advisory_xact_lock(734922)`.execute(transaction);
      const session = await transaction
        .selectFrom("preview_sessions")
        .selectAll()
        .where("id", "=", sessionId)
        .forUpdate()
        .executeTakeFirst();
      if (session?.desired_state !== "running" || session.status !== "starting") return false;
      const workspace = await transaction
        .selectFrom("preview_workspaces")
        .selectAll()
        .where("project_id", "=", session.project_id)
        .where("branch", "=", session.branch)
        .executeTakeFirst();
      if (workspace?.delete_requested || workspace?.deleted) return false;
      const now = new Date();
      await new PushDocsRepository(transaction).recordPreviewWorkspace(
        session.project_id,
        session.branch,
        {
          preparation_status: "stopped",
          ready_at: now,
          startup_ms: values.startupMs,
        },
      );
      await transaction
        .updateTable("preview_sessions")
        .set({
          head_sha: values.headSha,
          revision: values.revision,
          status: "ready",
          updated_at: now,
        })
        .where("id", "=", sessionId)
        .execute();
      return true;
    });
  }

  async listBranches(projectId: string) {
    return this.database
      .selectFrom("branch_contexts")
      .select(["id", "full_ref", "head_commit_sha", "updated_at", "is_protected"])
      .where("project_id", "=", projectId)
      .orderBy("updated_at", "desc")
      .execute();
  }

  async listBranchSummaries(projectId: string): Promise<BranchSummary[]> {
    const localWork = this.database
      .selectFrom("change_sets")
      .leftJoin("draft_files", "draft_files.change_set_id", "change_sets.id")
      .leftJoin("attachments", "attachments.change_set_id", "change_sets.id")
      .select("change_sets.branch_context_id")
      .distinct()
      .where("change_sets.project_id", "=", projectId)
      .where("change_sets.status", "!=", "submitted")
      .where(({ or, eb }) =>
        or([
          eb("change_sets.status", "!=", "open"),
          eb("draft_files.path", "is not", null),
          eb("attachments.status", "in", ["pending", "ready"]),
        ]),
      );
    const activeJobs = this.database
      .selectFrom("jobs")
      .select(sql<string>`payload->>'branch'`.as("branch"))
      .distinct()
      .where(sql<string>`payload->>'projectId'`, "=", projectId)
      .where("status", "in", ["queued", "running", branchUpdateWaitingStatus]);
    const rows = await this.database
      .selectFrom("branch_contexts")
      .leftJoin("change_requests", (join) =>
        join
          .onRef("change_requests.project_id", "=", "branch_contexts.project_id")
          .onRef("change_requests.source_branch", "=", "branch_contexts.full_ref")
          .on("change_requests.source_branch_is_local", "=", true),
      )
      .leftJoin(localWork.as("local_work"), "local_work.branch_context_id", "branch_contexts.id")
      .leftJoin(activeJobs.as("active_jobs"), "active_jobs.branch", "branch_contexts.full_ref")
      .select([
        "branch_contexts.id",
        "branch_contexts.full_ref",
        "branch_contexts.is_protected",
        "branch_contexts.remote_head_sha",
        "branch_contexts.last_commit_at",
        "local_work.branch_context_id as local_work_id",
        "active_jobs.branch as active_job_branch",
        "change_requests.external_id as review_external_id",
        "change_requests.state as review_state",
        "change_requests.head_sha as review_head_sha",
        "change_requests.target_branch as review_target_branch",
      ])
      .where("branch_contexts.project_id", "=", projectId)
      .orderBy("branch_contexts.updated_at", "desc")
      .execute();
    const branches = new Map<string, BranchSummary>();
    for (const row of rows) {
      const summary = branches.get(row.id) ?? {
        full_ref: row.full_ref,
        is_protected: row.is_protected,
        lastCommitAt: row.last_commit_at ? new Date(row.last_commit_at).toISOString() : null,
        review: null,
        isCompleted: false,
      };
      const previous = summary.review;
      const preferReview =
        !previous ||
        (row.review_state === "open" && previous.state !== "open") ||
        ((row.review_state === "open") === (previous.state === "open") &&
          (row.review_external_id ?? "").localeCompare(previous.externalId, undefined, {
            numeric: true,
          }) > 0);
      if (row.review_state && row.review_external_id && row.review_target_branch && preferReview) {
        summary.review = {
          externalId: row.review_external_id,
          state: row.review_state,
          targetBranch: row.review_target_branch,
        };
        summary.isCompleted = Boolean(
          (row.review_state === "closed" ||
            (row.review_state === "merged" &&
              row.review_head_sha &&
              row.review_head_sha === row.remote_head_sha)) &&
            !row.local_work_id &&
            !row.active_job_branch,
        );
      }
      branches.set(row.id, summary);
    }
    return [...branches.values()].sort(
      (a, b) =>
        (Date.parse(b.lastCommitAt ?? "") || 0) - (Date.parse(a.lastCommitAt ?? "") || 0) ||
        a.full_ref.localeCompare(b.full_ref),
    );
  }

  async hasImportedBranch(branchId: string): Promise<boolean> {
    const event = await this.database
      .selectFrom("domain_events")
      .select("id")
      .where("entity_id", "=", branchId)
      .where("type", "=", domainEvents.branchSynchronized)
      .executeTakeFirst();
    return Boolean(event);
  }

  async getBranchState(projectId: string, branchName: string) {
    const branch = await this.database
      .selectFrom("branch_contexts")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("full_ref", "=", normalizeBranchRef(branchName))
      .orderBy("generation", "desc")
      .executeTakeFirst();
    if (!branch) throw new NotFoundError("Branch not found");
    const changeSet = await this.database
      .selectFrom("change_sets")
      .selectAll()
      .where("branch_context_id", "=", branch.id)
      .where("status", "in", ["open", "conflicted", "submitting"])
      .executeTakeFirst();
    return { branch, changeSet };
  }

  async listWorkingFiles(projectId: string, branchName: string) {
    const { branch, changeSet } = await this.getBranchState(projectId, branchName);
    const imported = await this.database
      .selectFrom("imported_documents")
      .select(["path", "content", "locale", "version", "title"])
      .where("branch_context_id", "=", branch.id)
      .execute();
    const files = new Map(
      imported.map((file) => [
        file.path,
        { ...file, baseContent: file.content, status: "clean" as string },
      ]),
    );
    if (changeSet) {
      const drafts = await this.database
        .selectFrom("draft_files")
        .selectAll()
        .where("change_set_id", "=", changeSet.id)
        .execute();
      for (const file of drafts) {
        const existing = files.get(file.path);
        files.set(file.path, {
          path: file.path,
          content: file.content ?? "",
          baseContent: existing?.baseContent ?? "",
          title: titleFromDraft(file.content, file.path),
          locale: existing?.locale ?? file.path.match(/^i18n\/([^/]+)/)?.[1] ?? "default",
          version: existing?.version ?? "current",
          status: file.operation,
        });
      }
    }
    return { branch, changeSet, files: [...files.values()] };
  }

  async listChangedWorkingFiles(projectId: string, branchName: string) {
    const { branch, changeSet } = await this.getBranchState(projectId, branchName);
    if (!changeSet) return { branch, changeSet, files: [] };
    const drafts = await this.database
      .selectFrom("draft_files")
      .selectAll()
      .where("change_set_id", "=", changeSet.id)
      .execute();
    if (drafts.length === 0) return { branch, changeSet, files: [] };
    const imported = await this.database
      .selectFrom("imported_documents")
      .select(["path", "content", "locale", "version", "title"])
      .where("branch_context_id", "=", branch.id)
      .where(
        "path",
        "in",
        drafts.map((file) => file.path),
      )
      .execute();
    const base = new Map(imported.map((file) => [file.path, file]));
    return {
      branch,
      changeSet,
      files: drafts.map((file) => {
        const existing = base.get(file.path);
        return {
          path: file.path,
          content: file.content ?? "",
          baseContent: existing?.content ?? "",
          baseContentKnown: Boolean(existing) || !branch.repository_paths.includes(file.path),
          title: titleFromDraft(file.content, file.path),
          locale: existing?.locale ?? file.path.match(/^i18n\/([^/]+)/)?.[1] ?? "default",
          version: existing?.version ?? "current",
          status: file.operation,
        };
      }),
    };
  }

  async listWorkingFileIndex(projectId: string, branchName: string) {
    const { branch, changeSet } = await this.getBranchState(projectId, branchName);
    const [imported, drafts, importedConfig] = await Promise.all([
      this.database
        .selectFrom("imported_documents")
        .select(["path", "locale", "version", "title"])
        .where("branch_context_id", "=", branch.id)
        .execute(),
      changeSet
        ? this.database
            .selectFrom("draft_files")
            .select(["path", "content", "operation"])
            .where("change_set_id", "=", changeSet.id)
            .execute()
        : Promise.resolve([]),
      this.database
        .selectFrom("imported_documents")
        .select("content")
        .where("branch_context_id", "=", branch.id)
        .where("path", "=", ".pushdocs/config.json")
        .executeTakeFirst(),
    ]);
    const files = new Map(
      imported.map((file) => [
        file.path,
        {
          ...file,
          content: "",
          baseContent: "",
          loaded: false,
          status: "clean" as string,
        },
      ]),
    );
    for (const file of drafts) {
      const existing = files.get(file.path);
      files.set(file.path, {
        path: file.path,
        content: "",
        baseContent: "",
        loaded: false,
        title: titleFromDraft(file.content, file.path),
        locale: existing?.locale ?? file.path.match(/^i18n\/([^/]+)/)?.[1] ?? "default",
        version: existing?.version ?? "current",
        status: file.operation,
      });
    }
    const draftConfig = drafts.find((file) => file.path === ".pushdocs/config.json");
    return {
      branch,
      changeSet,
      configContent:
        draftConfig?.operation === "delete"
          ? undefined
          : (draftConfig?.content ?? importedConfig?.content),
      files: [...files.values()],
    };
  }

  async getWorkingFile(projectId: string, branchName: string, path: string) {
    const { branch, changeSet } = await this.getBranchState(projectId, branchName);
    const [imported, draft] = await Promise.all([
      this.database
        .selectFrom("imported_documents")
        .select(["path", "content", "locale", "version", "title"])
        .where("branch_context_id", "=", branch.id)
        .where("path", "=", path)
        .executeTakeFirst(),
      changeSet
        ? this.database
            .selectFrom("draft_files")
            .select(["path", "content", "operation"])
            .where("change_set_id", "=", changeSet.id)
            .where("path", "=", path)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);
    if (!imported && !draft) return undefined;
    return {
      path,
      content: draft ? (draft.content ?? "") : (imported?.content ?? ""),
      baseContent: imported?.content ?? "",
      baseContentKnown: Boolean(imported) || !branch.repository_paths.includes(path),
      loaded: true,
      title: draft
        ? titleFromDraft(draft.content, path)
        : (imported?.title ?? titleFromDraft(null, path)),
      locale: imported?.locale ?? path.match(/^i18n\/([^/]+)/)?.[1] ?? "default",
      version: imported?.version ?? "current",
      status: draft?.operation ?? "clean",
    };
  }

  async stageFiles(input: {
    projectId: string;
    branch: string;
    userId: string;
    expectedRevision: number;
    expectedHeadSha?: string;
    expectedChangeSetId?: string;
    files: Array<{ path: string; content?: string | null; revert?: boolean; createOnly?: boolean }>;
  }): Promise<{ changeSetId: string; revision: number }> {
    await this.requireProjectAccess(input.userId, input.projectId, "document:write");
    if (
      !input.files.length ||
      new Set(input.files.map((file) => file.path)).size !== input.files.length
    )
      throw new Error("Empty or duplicate file operations");
    for (const file of input.files) {
      if (
        !file.path ||
        file.path.length > 1000 ||
        file.path.includes("\\") ||
        [...file.path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
        file.path
          .split("/")
          .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
      )
        throw new Error("Invalid file path");
      if (!file.revert && file.content === undefined) throw new Error("File content required");
    }
    return this.transaction(async (transaction) => {
      const branch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .forUpdate()
        .executeTakeFirstOrThrow();
      await this.assertBranchNotResolving(transaction, input.projectId, input.branch);
      if (input.expectedHeadSha && branch.head_commit_sha !== input.expectedHeadSha)
        throw new RevisionConflictError(
          "The imported branch snapshot changed. Reload before editing.",
        );
      let changeSet = await transaction
        .selectFrom("change_sets")
        .selectAll()
        .where("branch_context_id", "=", branch.id)
        .where("status", "in", ["open", "conflicted", "submitting"])
        .forUpdate()
        .executeTakeFirst();
      if (
        (changeSet?.revision ?? 0) !== input.expectedRevision ||
        (input.expectedChangeSetId !== undefined && changeSet?.id !== input.expectedChangeSetId) ||
        (changeSet && changeSet.status !== "open")
      )
        throw new RevisionConflictError("Набор изменений обновился. Перечитайте страницу.");
      changeSet ??= await transaction
        .insertInto("change_sets")
        .values({
          project_id: input.projectId,
          branch_context_id: branch.id,
          base_commit_sha: branch.head_commit_sha,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      for (const file of input.files) {
        const imported = await transaction
          .selectFrom("imported_documents")
          .select(["content"])
          .where("branch_context_id", "=", branch.id)
          .where("path", "=", file.path)
          .executeTakeFirst();
        const draft = await transaction
          .selectFrom("draft_files")
          .selectAll()
          .where("change_set_id", "=", changeSet.id)
          .where("path", "=", file.path)
          .executeTakeFirst();
        const exists = Boolean(imported) || branch.repository_paths.includes(file.path);
        if (file.createOnly) {
          const importedPaths = await transaction
            .selectFrom("imported_documents")
            .select("path")
            .where("branch_context_id", "=", branch.id)
            .execute();
          const uploads = await transaction
            .selectFrom("attachments")
            .select("repository_path")
            .where("change_set_id", "=", changeSet.id)
            .execute();
          const drafts = await transaction
            .selectFrom("draft_files")
            .select("path")
            .where("change_set_id", "=", changeSet.id)
            .execute();
          const occupied = [
            ...branch.repository_paths,
            ...importedPaths.map((item) => item.path),
            ...uploads.map((item) => item.repository_path),
            ...drafts.map((item) => item.path),
          ];
          if (
            exists ||
            draft ||
            occupied.some(
              (path) =>
                path === file.path ||
                path.startsWith(`${file.path}/`) ||
                file.path.startsWith(`${path}/`),
            )
          )
            throw new RevisionConflictError(`Файл уже существует: ${file.path}`);
        }
        if (file.revert || file.content === null)
          await transaction
            .deleteFrom("attachments")
            .where("change_set_id", "=", changeSet.id)
            .where("repository_path", "=", file.path)
            .execute();
        if (
          file.revert ||
          (!exists && file.content === null) ||
          (imported && file.content === imported.content)
        ) {
          await transaction
            .deleteFrom("draft_files")
            .where("change_set_id", "=", changeSet.id)
            .where("path", "=", file.path)
            .execute();
          continue;
        }
        const values = {
          author_user_id: input.userId,
          content: file.content ?? null,
          operation:
            file.content === null
              ? ("delete" as const)
              : exists
                ? ("modify" as const)
                : ("add" as const),
          revision: (draft?.revision ?? 0) + 1,
          updated_at: new Date(),
        };
        await transaction
          .insertInto("draft_files")
          .values({ ...values, path: file.path, change_set_id: changeSet.id })
          .onConflict((conflict) => conflict.columns(["change_set_id", "path"]).doUpdateSet(values))
          .execute();
      }
      await transaction
        .updateTable("change_sets")
        .set({ revision: changeSet.revision + 1, updated_at: new Date() })
        .where("id", "=", changeSet.id)
        .execute();
      await appendEvent(transaction, {
        projectId: input.projectId,
        entityId: changeSet.id,
        type: "files.staged",
        revision: changeSet.revision + 1,
        payload: { branch: input.branch, paths: input.files.map((file) => file.path) },
      });
      return { changeSetId: changeSet.id, revision: changeSet.revision + 1 };
    });
  }

  /** Merge operations and the Git-facing draft under the same branch lock as stageFiles. */
  async exchangeDocument(input: DocumentExchange): Promise<DocumentExchangeResult> {
    await this.requireProjectAccess(
      input.userId,
      input.projectId,
      input.update ? "document:write" : "project:read",
    );
    if (
      !input.path ||
      input.path
        .split("/")
        .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git") ||
      input.path.includes("\\")
    )
      throw new Error("Invalid file path");
    if (input.update && !input.epoch)
      throw new Error("Откройте совместный документ перед редактированием");
    return this.transaction(async (transaction) => {
      const branch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .forUpdate()
        .executeTakeFirstOrThrow();
      await this.assertBranchNotResolving(transaction, input.projectId, input.branch);
      let changeSet = await transaction
        .selectFrom("change_sets")
        .selectAll()
        .where("branch_context_id", "=", branch.id)
        .where("status", "in", ["open", "conflicted", "submitting"])
        .forUpdate()
        .executeTakeFirst();
      if (changeSet && changeSet.status !== "open")
        throw new RevisionConflictError(
          "Редактирование приостановлено: набор изменений отправляется или содержит конфликт с Git.",
        );
      const imported = await transaction
        .selectFrom("imported_documents")
        .select("content")
        .where("branch_context_id", "=", branch.id)
        .where("path", "=", input.path)
        .executeTakeFirst();
      const draft = changeSet
        ? await transaction
            .selectFrom("draft_files")
            .selectAll()
            .where("change_set_id", "=", changeSet.id)
            .where("path", "=", input.path)
            .executeTakeFirst()
        : undefined;
      if (draft?.operation === "delete" || (!imported && !draft))
        throw new RevisionConflictError(
          "Документ удалён или перемещён. Ваш текст остаётся в редакторе.",
        );
      const current = draft ? (draft.content ?? "") : (imported?.content ?? "");
      let room = await transaction
        .selectFrom("collaborative_documents")
        .selectAll()
        .where("branch_context_id", "=", branch.id)
        .where("path", "=", input.path)
        .executeTakeFirst();
      // Whole-file operations (revert, rename, Git rebase) start a new editing epoch.
      if (room && room.materialized_content !== current) room = undefined;
      const epoch = room?.epoch ?? randomUUID();
      if (input.epoch && input.epoch !== epoch)
        throw new RevisionConflictError(
          "Документ изменён вне совместного редактора. Сравните версии перед сохранением.",
        );
      const doc = openSharedDocument(current, room?.state);
      try {
        if (input.update) Y.applyUpdate(doc, decodeDocumentUpdate(input.update));
        const content = doc.getText("source").toString();
        const state = encodeDocumentUpdate(Y.encodeStateAsUpdate(doc));
        if (content.length > 5_000_000 || state.length > 16_000_000 || doc.share.size !== 1)
          throw new Error("Документ или операции слишком большие");
        let revision = changeSet?.revision ?? 0;
        if (content !== current) {
          changeSet ??= await transaction
            .insertInto("change_sets")
            .values({
              project_id: input.projectId,
              branch_context_id: branch.id,
              base_commit_sha: branch.head_commit_sha,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          revision = changeSet.revision + 1;
          if (imported && content === imported.content) {
            await transaction
              .deleteFrom("draft_files")
              .where("change_set_id", "=", changeSet.id)
              .where("path", "=", input.path)
              .execute();
          } else {
            const values = {
              content,
              operation: imported ? ("modify" as const) : ("add" as const),
              author_user_id: input.userId,
              revision: (draft?.revision ?? 0) + 1,
              updated_at: new Date(),
            };
            await transaction
              .insertInto("draft_files")
              .values({ ...values, path: input.path, change_set_id: changeSet.id })
              .onConflict((c) => c.columns(["change_set_id", "path"]).doUpdateSet(values))
              .execute();
          }
          await transaction
            .updateTable("change_sets")
            .set({ revision, updated_at: new Date() })
            .where("id", "=", changeSet.id)
            .execute();
          await appendEvent(transaction, {
            projectId: input.projectId,
            entityId: input.path,
            type: "document.updated",
            revision,
            payload: { branch: input.branch, path: input.path },
          });
        }
        if (!room || room.state !== state)
          await transaction
            .insertInto("collaborative_documents")
            .values({
              branch_context_id: branch.id,
              path: input.path,
              epoch,
              state,
              materialized_content: content,
            })
            .onConflict((c) =>
              c.columns(["branch_context_id", "path"]).doUpdateSet({
                epoch,
                state,
                materialized_content: content,
                updated_at: new Date(),
              }),
            )
            .execute();
        return {
          epoch,
          content,
          revision,
          changeSetId: changeSet?.id,
          update: encodeDocumentUpdate(
            Y.encodeStateAsUpdate(
              doc,
              input.vector ? decodeDocumentUpdate(input.vector) : undefined,
            ),
          ),
          vector: encodeDocumentUpdate(Y.encodeStateVector(doc)),
        };
      } finally {
        doc.destroy();
      }
    });
  }

  async ensureProjectComponents(projectId: string, names: string[]): Promise<void> {
    if (names.length === 0) return;
    await this.database
      .insertInto("project_components")
      .values(
        names.map((name) => ({
          description: "",
          label: name,
          name,
          project_id: projectId,
          snippet: `<${name} />`,
          source: "detected" as const,
        })),
      )
      .onConflict((conflict) => conflict.columns(["project_id", "name"]).doNothing())
      .execute();
  }

  async listProjectComponents(projectId: string) {
    return this.database
      .selectFrom("project_components")
      .select(["id", "name", "label", "description", "snippet", "source"])
      .where("project_id", "=", projectId)
      .orderBy("label")
      .execute();
  }

  async createProjectComponent(input: {
    description: string;
    label: string;
    name: string;
    projectId: string;
    snippet: string;
  }) {
    return this.database
      .insertInto("project_components")
      .values({
        description: input.description,
        label: input.label,
        name: input.name,
        project_id: input.projectId,
        snippet: input.snippet,
        source: "manual",
      })
      .onConflict((conflict) =>
        conflict.columns(["project_id", "name"]).doUpdateSet({
          description: input.description,
          label: input.label,
          snippet: input.snippet,
          source: "manual",
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();
  }

  async listDocuments(projectId: string, branch: string): Promise<DocumentSummary[]> {
    const rows = await this.database
      .selectFrom("imported_documents")
      .innerJoin("branch_contexts", "branch_contexts.id", "imported_documents.branch_context_id")
      .leftJoin("change_sets", (join) =>
        join
          .onRef("change_sets.branch_context_id", "=", "branch_contexts.id")
          .on("change_sets.status", "in", ["open", "conflicted", "submitting"]),
      )
      .leftJoin("draft_files", (join) =>
        join
          .onRef("draft_files.change_set_id", "=", "change_sets.id")
          .onRef("draft_files.path", "=", "imported_documents.path"),
      )
      .select([
        "imported_documents.path",
        "imported_documents.title",
        "imported_documents.locale",
        "imported_documents.version",
        "draft_files.operation",
      ])
      .where("imported_documents.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .orderBy("imported_documents.path")
      .execute();
    const imported: DocumentSummary[] = rows.map((row) => ({
      locale: row.locale,
      path: row.path,
      status:
        row.operation === "add"
          ? "added"
          : row.operation === "delete"
            ? "deleted"
            : row.operation
              ? "modified"
              : "clean",
      title: row.title,
      version: row.version,
    }));
    const added = await this.database
      .selectFrom("draft_files")
      .innerJoin("change_sets", "change_sets.id", "draft_files.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .leftJoin("imported_documents", (join) =>
        join
          .onRef("imported_documents.branch_context_id", "=", "branch_contexts.id")
          .onRef("imported_documents.path", "=", "draft_files.path"),
      )
      .select(["draft_files.content", "draft_files.path"])
      .where("change_sets.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
      .where("draft_files.operation", "=", "add")
      .where("imported_documents.path", "is", null)
      .execute();
    for (const row of added) {
      imported.push({
        locale: "default",
        path: row.path,
        status: "added",
        title: titleFromDraft(row.content, row.path),
        version: "current",
      });
    }
    return imported.sort((left, right) => left.path.localeCompare(right.path));
  }

  async getDocument(projectId: string, branch: string, documentPath: string) {
    const imported = await this.database
      .selectFrom("imported_documents")
      .innerJoin("branch_contexts", "branch_contexts.id", "imported_documents.branch_context_id")
      .leftJoin("change_sets", (join) =>
        join
          .onRef("change_sets.branch_context_id", "=", "branch_contexts.id")
          .on("change_sets.status", "in", ["open", "conflicted", "submitting"]),
      )
      .leftJoin("draft_files", (join) =>
        join
          .onRef("draft_files.change_set_id", "=", "change_sets.id")
          .onRef("draft_files.path", "=", "imported_documents.path"),
      )
      .select([
        "branch_contexts.id as branch_context_id",
        "branch_contexts.head_commit_sha",
        "imported_documents.content as source_content",
        "imported_documents.locale",
        "imported_documents.path",
        "imported_documents.title",
        "imported_documents.version",
        "draft_files.content as draft_content",
        "draft_files.revision as draft_revision",
        "change_sets.status as change_set_status",
      ])
      .where("imported_documents.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("imported_documents.path", "=", documentPath)
      .executeTakeFirst();
    if (imported) return imported;
    const added = await this.database
      .selectFrom("draft_files")
      .innerJoin("change_sets", "change_sets.id", "draft_files.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .select([
        "branch_contexts.id as branch_context_id",
        "branch_contexts.head_commit_sha",
        "draft_files.content as draft_content",
        "draft_files.revision as draft_revision",
        "draft_files.path",
        "change_sets.status as change_set_status",
      ])
      .where("change_sets.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
      .where("draft_files.path", "=", documentPath)
      .where("draft_files.operation", "=", "add")
      .executeTakeFirst();
    if (!added) return undefined;
    return {
      ...added,
      locale: "default",
      source_content: "",
      title: titleFromDraft(added.draft_content, added.path),
      version: "current",
    };
  }

  async createDraftDocument(input: {
    branch: string;
    content: string;
    path: string;
    projectId: string;
    userId: string;
  }): Promise<void> {
    await this.transaction(async (transaction) => {
      const branch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .orderBy("generation", "desc")
        .forUpdate()
        .executeTakeFirst();
      if (!branch) throw new NotFoundError("Branch not found");
      await this.assertBranchNotResolving(transaction, input.projectId, input.branch);
      const existing = await transaction
        .selectFrom("imported_documents")
        .select("path")
        .where("branch_context_id", "=", branch.id)
        .where("path", "=", input.path)
        .executeTakeFirst();
      if (existing) throw new RevisionConflictError("Document already exists");
      let changeSet = await transaction
        .selectFrom("change_sets")
        .selectAll()
        .where("branch_context_id", "=", branch.id)
        .where("status", "in", ["open", "conflicted"])
        .executeTakeFirst();
      changeSet ??= await transaction
        .insertInto("change_sets")
        .values({
          base_commit_sha: branch.head_commit_sha,
          branch_context_id: branch.id,
          project_id: input.projectId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("draft_files")
        .values({
          author_user_id: input.userId,
          change_set_id: changeSet.id,
          content: input.content,
          operation: "add",
          path: input.path,
        })
        .execute();
      await transaction
        .updateTable("change_sets")
        .set({ revision: changeSet.revision + 1, updated_at: new Date() })
        .where("id", "=", changeSet.id)
        .execute();
      await appendEvent(transaction, {
        entityId: input.path,
        payload: { branch: input.branch },
        projectId: input.projectId,
        revision: 1,
        type: "document.created",
      });
    });
  }

  async saveDraft(input: {
    baseCommitSha: string;
    branch: string;
    content: string;
    expectedRevision: number;
    path: string;
    projectId: string;
    userId: string;
  }) {
    return this.transaction(async (transaction) => {
      const branch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .orderBy("generation", "desc")
        .forUpdate()
        .executeTakeFirst();
      if (!branch) throw new NotFoundError("Branch not found");
      await this.assertBranchNotResolving(transaction, input.projectId, input.branch);
      let changeSet = await transaction
        .selectFrom("change_sets")
        .selectAll()
        .where("branch_context_id", "=", branch.id)
        .where("status", "in", ["open", "conflicted"])
        .executeTakeFirst();
      changeSet ??= await transaction
        .insertInto("change_sets")
        .values({
          base_commit_sha: input.baseCommitSha,
          branch_context_id: branch.id,
          project_id: input.projectId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const current = await transaction
        .selectFrom("draft_files")
        .select(["revision"])
        .where("change_set_id", "=", changeSet.id)
        .where("path", "=", input.path)
        .forUpdate()
        .executeTakeFirst();
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== input.expectedRevision) {
        throw new RevisionConflictError("The document changed after it was opened");
      }
      const revision = currentRevision + 1;
      await transaction
        .insertInto("draft_files")
        .values({
          author_user_id: input.userId,
          change_set_id: changeSet.id,
          content: input.content,
          operation: "modify",
          path: input.path,
          revision,
        })
        .onConflict((conflict) =>
          conflict.columns(["change_set_id", "path"]).doUpdateSet({
            author_user_id: input.userId,
            content: input.content,
            revision,
            updated_at: new Date(),
          }),
        )
        .execute();
      await transaction
        .updateTable("change_sets")
        .set({ revision: changeSet.revision + 1, updated_at: new Date() })
        .where("id", "=", changeSet.id)
        .execute();
      await appendEvent(transaction, {
        entityId: input.path,
        payload: { branch: input.branch },
        projectId: input.projectId,
        revision,
        type: "document.draft-saved",
      });
      return { changeSetId: changeSet.id, revision };
    });
  }

  async listComments(projectId: string, branch: string, documentPath: string) {
    return this.database
      .selectFrom("discussions")
      .innerJoin("branch_contexts", "branch_contexts.id", "discussions.branch_context_id")
      .innerJoin("comments", "comments.discussion_id", "discussions.id")
      .innerJoin("users", "users.id", "comments.author_user_id")
      .select([
        "discussions.id as discussion_id",
        "discussions.anchor_quote",
        "discussions.resolved_at",
        "comments.id",
        "comments.body",
        "comments.author_user_id",
        "comments.created_at",
        "users.display_name as author_name",
      ])
      .where("discussions.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("discussions.document_path", "=", documentPath)
      .orderBy("comments.created_at")
      .execute();
  }

  async listCommentReadState(
    userId: string,
    projectId: string,
    branch: string,
    documentPath: string,
  ) {
    const comments = await this.listComments(projectId, branch, documentPath);
    if (!comments.length) return [];
    const read = await this.database
      .selectFrom("comment_reads")
      .select("comment_id")
      .where("user_id", "=", userId)
      .where(
        "comment_id",
        "in",
        comments.map((comment) => comment.id),
      )
      .execute();
    const readIds = new Set(read.map((row) => row.comment_id));
    return comments.map((comment) => ({
      ...comment,
      unread: comment.author_user_id !== userId && !readIds.has(comment.id),
    }));
  }

  async markCommentsRead(input: {
    userId: string;
    projectId: string;
    branch: string;
    documentPath: string;
    commentIds: string[];
  }) {
    await this.requireProjectAccess(input.userId, input.projectId);
    if (!input.commentIds.length) return [];
    return this.transaction(async (transaction) => {
      const scoped = await transaction
        .selectFrom("comments")
        .innerJoin("discussions", "discussions.id", "comments.discussion_id")
        .innerJoin("branch_contexts", "branch_contexts.id", "discussions.branch_context_id")
        .select("comments.id")
        .where("discussions.project_id", "=", input.projectId)
        .where("branch_contexts.full_ref", "=", normalizeBranchRef(input.branch))
        .where("discussions.document_path", "=", input.documentPath)
        .where("comments.id", "in", input.commentIds)
        .execute();
      if (!scoped.length) return [];
      const existing = await transaction
        .selectFrom("comment_reads")
        .select("comment_id")
        .where("user_id", "=", input.userId)
        .where(
          "comment_id",
          "in",
          scoped.map((comment) => comment.id),
        )
        .execute();
      const readIds = new Set(existing.map((row) => row.comment_id));
      const unread = scoped.filter((comment) => !readIds.has(comment.id));
      if (unread.length) {
        const inserted = await transaction
          .insertInto("comment_reads")
          .values(unread.map((comment) => ({ user_id: input.userId, comment_id: comment.id })))
          .onConflict((conflict) => conflict.columns(["user_id", "comment_id"]).doNothing())
          .returning("comment_id")
          .execute();
        if (inserted.length)
          await appendEvent(transaction, {
            entityId: input.userId,
            recipientUserId: input.userId,
            payload: {
              projectId: input.projectId,
              branch: input.branch,
              documentPath: input.documentPath,
            },
            revision: 1,
            type: "comments.read",
          });
      }
      return scoped.map((comment) => comment.id);
    });
  }

  async createComment(input: {
    anchorQuote: string | null;
    body: string;
    branch: string;
    documentPath: string;
    projectId: string;
    userId: string;
  }) {
    return this.transaction(async (transaction) => {
      const branch = await transaction
        .selectFrom("branch_contexts")
        .select("id")
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .orderBy("generation", "desc")
        .executeTakeFirst();
      if (!branch) throw new NotFoundError("Branch not found");
      const discussion = await transaction
        .insertInto("discussions")
        .values({
          anchor_quote: input.anchorQuote,
          branch_context_id: branch.id,
          document_path: input.documentPath,
          project_id: input.projectId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const comment = await transaction
        .insertInto("comments")
        .values({
          author_user_id: input.userId,
          body: input.body,
          discussion_id: discussion.id,
        })
        .returning(["id", "created_at"])
        .executeTakeFirstOrThrow();
      await appendEvent(transaction, {
        entityId: discussion.id,
        payload: { branch: input.branch, documentPath: input.documentPath },
        projectId: input.projectId,
        revision: 1,
        type: "comment.created",
      });
      return { ...comment, discussionId: discussion.id };
    });
  }

  async listChangeRequests(projectId: string, state?: "open" | "merged" | "closed") {
    let query = this.database
      .selectFrom("change_requests")
      .selectAll()
      .where("project_id", "=", projectId);
    if (state) query = query.where("state", "=", state);
    return query.orderBy("updated_at", "desc").execute();
  }

  async findOpenChangeRequestByBranch(projectId: string, branch: string) {
    return this.database
      .selectFrom("change_requests")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("source_branch", "=", normalizeBranchRef(branch))
      .where("state", "=", "open")
      .orderBy("updated_at", "desc")
      .executeTakeFirst();
  }

  async replaceChangeRequests(
    projectId: string,
    requests: Array<{
      details?: ChangeRequestDetails | null;
      checks: Array<{
        conclusion: "success" | "failure" | "neutral" | "skipped" | "running";
        durationMs: number | null;
        id: string;
        name: string;
        required: boolean;
        url: string | null;
      }>;
      externalId: string;
      headSha: string | null;
      sourceBranch: string;
      sourceBranchIsLocal?: boolean | null;
      state: "open" | "merged" | "closed";
      targetBranch: string;
      title: string;
      url: string;
    }>,
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      await transaction
        .updateTable("change_requests")
        .set({ state: "closed", updated_at: new Date() })
        .where("project_id", "=", projectId)
        .where("state", "=", "open")
        .execute();
      for (const request of requests) {
        const stored = await transaction
          .insertInto("change_requests")
          .values({
            details: request.details ? JSON.stringify(request.details) : null,
            external_id: request.externalId,
            head_sha: request.headSha,
            project_id: projectId,
            provider_url: request.url,
            source_branch: request.sourceBranch,
            source_branch_is_local:
              request.sourceBranchIsLocal ??
              (request.details?.source ? !request.details.source.isFork : null),
            state: request.state,
            target_branch: request.targetBranch,
            title: request.title,
          })
          .onConflict((conflict) =>
            conflict.columns(["project_id", "external_id"]).doUpdateSet({
              details: request.details ? JSON.stringify(request.details) : null,
              head_sha: request.headSha,
              provider_url: request.url,
              source_branch: request.sourceBranch,
              source_branch_is_local:
                request.sourceBranchIsLocal ??
                (request.details?.source ? !request.details.source.isFork : null),
              state: request.state,
              target_branch: request.targetBranch,
              title: request.title,
              updated_at: new Date(),
            }),
          )
          .returning("id")
          .executeTakeFirstOrThrow();
        await transaction
          .deleteFrom("check_runs")
          .where("change_request_id", "=", stored.id)
          .execute();
        if (request.headSha && request.checks.length > 0) {
          await transaction
            .insertInto("check_runs")
            .values(
              request.checks.map((check) => ({
                change_request_id: stored.id,
                conclusion: check.conclusion,
                duration_ms: check.durationMs,
                external_id: check.id,
                name: check.name,
                required: check.required,
                url: check.url,
              })),
            )
            .execute();
        }
      }
      await appendEvent(transaction, {
        entityId: projectId,
        payload: { changeRequestCount: requests.length },
        projectId,
        revision: 1,
        type: "reviews.synchronized",
      });
    });
  }

  async listDraftFiles(projectId: string, branch: string) {
    return this.database
      .selectFrom("draft_files")
      .innerJoin("change_sets", "change_sets.id", "draft_files.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .innerJoin("users", "users.id", "draft_files.author_user_id")
      .select([
        "change_sets.id as change_set_id",
        "change_sets.base_commit_sha",
        "change_sets.revision as change_set_revision",
        "change_sets.status",
        "draft_files.path",
        "draft_files.operation",
        "draft_files.revision",
        "draft_files.updated_at",
        "users.display_name as author_name",
      ])
      .where("change_sets.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
      .orderBy("draft_files.updated_at", "desc")
      .execute();
  }

  async listChecks(changeRequestId: string) {
    return this.database
      .selectFrom("check_runs")
      .selectAll()
      .where("change_request_id", "=", changeRequestId)
      .orderBy("name")
      .execute();
  }

  async listFailedCheckChangeRequestIds(projectId: string) {
    const rows = await this.database
      .selectFrom("change_requests")
      .innerJoin("check_runs", "check_runs.change_request_id", "change_requests.id")
      .select("change_requests.id")
      .where("change_requests.project_id", "=", projectId)
      .where("change_requests.state", "=", "open")
      .where("change_requests.head_sha", "is not", null)
      .where("check_runs.conclusion", "=", "failure")
      .distinct()
      .execute();
    return rows.map(({ id }) => id);
  }

  async listAttachments(projectId: string) {
    return this.database
      .selectFrom("attachments")
      .innerJoin("change_sets", "change_sets.id", "attachments.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .select([
        "attachments.id",
        "attachments.original_name",
        "attachments.media_type",
        "attachments.size_bytes",
        "attachments.sha256",
        "attachments.status",
        "attachments.created_at",
        "attachments.repository_path",
        "branch_contexts.full_ref as branch",
        "change_sets.id as change_set_id",
        "change_sets.status as change_set_status",
      ])
      .where("attachments.project_id", "=", projectId)
      .orderBy("attachments.created_at", "desc")
      .execute();
  }

  async listAttachmentsForBranch(projectId: string, branch: string) {
    return this.database
      .selectFrom("attachments")
      .innerJoin("change_sets", "change_sets.id", "attachments.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .select([
        "attachments.id",
        "attachments.original_name",
        "attachments.media_type",
        "attachments.size_bytes",
        "attachments.sha256",
        "attachments.status",
        "attachments.created_at",
        "attachments.repository_path",
        "branch_contexts.full_ref as branch",
        "change_sets.id as change_set_id",
        "change_sets.status as change_set_status",
      ])
      .where("attachments.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
      .orderBy("attachments.created_at", "desc")
      .execute();
  }

  async listPreviewAttachments(projectId: string, branch: string) {
    return this.database
      .selectFrom("attachments")
      .innerJoin("change_sets", "change_sets.id", "attachments.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .select([
        "attachments.id",
        "attachments.repository_path",
        "attachments.sha256",
        "attachments.status",
        "attachments.storage_key",
      ])
      .where("attachments.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("change_sets.status", "in", ["open", "conflicted", "submitting"])
      .where("attachments.status", "=", "ready")
      .execute();
  }

  async listAttachmentsForChangeSet(projectId: string, changeSetId: string) {
    return this.database
      .selectFrom("attachments")
      .select([
        "id",
        "original_name",
        "media_type",
        "size_bytes",
        "sha256",
        "status",
        "created_at",
        "repository_path",
        "change_set_id",
      ])
      .where("project_id", "=", projectId)
      .where("change_set_id", "=", changeSetId)
      .orderBy("created_at", "desc")
      .execute();
  }

  async recordAttachment(input: {
    branch: string;
    mediaType: string;
    originalName: string;
    projectId: string;
    repositoryPath: string;
    sha256: string;
    sizeBytes: number;
    storageKey: string;
    createOnly?: boolean;
    expectedRevision?: number;
    expectedHeadSha?: string;
  }) {
    return this.transaction(async (transaction) => {
      const branch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .orderBy("generation", "desc")
        .forUpdate()
        .executeTakeFirst();
      if (!branch) throw new NotFoundError("Branch not found");
      await this.assertBranchNotResolving(transaction, input.projectId, input.branch);
      if (input.expectedHeadSha && input.expectedHeadSha !== branch.head_commit_sha)
        throw new RevisionConflictError("Branch snapshot changed during optimization.");
      let changeSet = await transaction
        .selectFrom("change_sets")
        .selectAll()
        .where("branch_context_id", "=", branch.id)
        .where("status", "in", ["open", "conflicted", "submitting"])
        .forUpdate()
        .executeTakeFirst();
      if (changeSet && changeSet.status !== "open")
        throw new RevisionConflictError("Набор изменений недоступен для загрузки");
      if (
        input.expectedRevision !== undefined &&
        (changeSet?.revision ?? 0) !== input.expectedRevision
      )
        throw new RevisionConflictError("Набор изменений обновился. Повторите загрузку.");
      changeSet ??= await transaction
        .insertInto("change_sets")
        .values({
          base_commit_sha: branch.head_commit_sha,
          branch_context_id: branch.id,
          project_id: input.projectId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (input.createOnly) {
        const importedPaths = await transaction
          .selectFrom("imported_documents")
          .select("path")
          .where("branch_context_id", "=", branch.id)
          .execute();
        const drafts = await transaction
          .selectFrom("draft_files")
          .select("path")
          .where("change_set_id", "=", changeSet.id)
          .execute();
        const attachments = await transaction
          .selectFrom("attachments")
          .select("repository_path")
          .where("change_set_id", "=", changeSet.id)
          .execute();
        const paths = [
          ...branch.repository_paths,
          ...importedPaths.map((item) => item.path),
          ...drafts.map((file) => file.path),
          ...attachments.map((file) => file.repository_path),
        ];
        if (
          paths.some(
            (path) =>
              path === input.repositoryPath ||
              path.startsWith(`${input.repositoryPath}/`) ||
              input.repositoryPath.startsWith(`${path}/`),
          )
        )
          throw new RevisionConflictError(`Путь уже занят: ${input.repositoryPath}`);
      }
      await transaction
        .deleteFrom("attachments")
        .where("change_set_id", "=", changeSet.id)
        .where("repository_path", "=", input.repositoryPath)
        .execute();
      const attachment = await transaction
        .insertInto("attachments")
        .values({
          change_set_id: changeSet.id,
          media_type: input.mediaType,
          original_name: input.originalName,
          project_id: input.projectId,
          repository_path: input.repositoryPath,
          sha256: input.sha256,
          size_bytes: input.sizeBytes,
          status: "ready",
          storage_key: input.storageKey,
        })
        .returning(["id", "original_name", "status"])
        .executeTakeFirstOrThrow();
      // Uploading at a deleted path restores that file in the same revision.
      await transaction
        .deleteFrom("draft_files")
        .where("change_set_id", "=", changeSet.id)
        .where("path", "=", input.repositoryPath)
        .where("operation", "=", "delete")
        .execute();
      await transaction
        .updateTable("change_sets")
        .set({ revision: changeSet.revision + 1, updated_at: new Date() })
        .where("id", "=", changeSet.id)
        .execute();
      await appendEvent(transaction, {
        entityId: attachment.id,
        payload: { branch: input.branch, name: input.originalName },
        projectId: input.projectId,
        revision: 1,
        type: "attachment.ready",
      });
      return attachment;
    });
  }

  async queueChangeSetSubmission(input: {
    changeSetId: string;
    createReview: boolean;
    newBranch?: string;
    message: string;
    projectId: string;
    userId: string;
    expectedRevision?: number;
    targetBranch?: string;
    title?: string;
    description?: string;
    oauthGrantId?: string;
  }): Promise<string> {
    await this.requireProjectAccess(input.userId, input.projectId, "branch:push");
    return this.transaction(async (transaction) => {
      const target = await transaction
        .selectFrom("change_sets")
        .select("branch_context_id")
        .where("id", "=", input.changeSetId)
        .where("project_id", "=", input.projectId)
        .executeTakeFirst();
      if (!target) throw new NotFoundError("Change set not found");
      const sourceBranch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("id", "=", target.branch_context_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await this.assertBranchNotResolving(transaction, input.projectId, sourceBranch.full_ref);
      const uploading = await transaction
        .selectFrom("upload_leases")
        .select("id")
        .where("branch_context_id", "=", target.branch_context_id)
        .where("expires_at", ">", new Date())
        .executeTakeFirst();
      if (uploading)
        throw new RevisionConflictError("В этой ветке ещё выполняется загрузка файлов");
      const changeSet = await transaction
        .selectFrom("change_sets")
        .select(["id", "revision", "status"])
        .where("id", "=", input.changeSetId)
        .where("project_id", "=", input.projectId)
        .forUpdate()
        .executeTakeFirst();
      /* v8 ignore next -- the same row was found and locked above in this transaction. */
      if (!changeSet) throw new NotFoundError("Change set not found");
      if (input.expectedRevision !== undefined && changeSet.revision !== input.expectedRevision)
        throw new RevisionConflictError(
          "The change set changed after review. Reload it before submitting.",
        );
      if (changeSet.status !== "open") {
        throw new RevisionConflictError("Change set cannot be submitted in its current state");
      }
      if (input.newBranch) {
        if (!input.createReview) throw new Error("Новая ветка требует создания PR / MR");
        const name = normalizeBranchRef(input.newBranch);
        const existing = await transaction
          .selectFrom("branch_contexts")
          .select("id")
          .where("project_id", "=", input.projectId)
          .where("full_ref", "=", name)
          .executeTakeFirst();
        if (existing) throw new RevisionConflictError("Ветка уже существует. Выберите новое имя.");
        const destination = await transaction
          .insertInto("branch_contexts")
          .values({
            project_id: input.projectId,
            full_ref: name,
            base_commit_sha: sourceBranch.head_commit_sha,
            head_commit_sha: sourceBranch.head_commit_sha,
            repository_paths: JSON.stringify(sourceBranch.repository_paths),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const documents = await transaction
          .selectFrom("imported_documents")
          .selectAll()
          .where("branch_context_id", "=", sourceBranch.id)
          .execute();
        for (let offset = 0; offset < documents.length; offset += 250) {
          await transaction
            .insertInto("imported_documents")
            .values(
              documents
                .slice(offset, offset + 250)
                .map((document) => ({ ...document, branch_context_id: destination.id })),
            )
            .execute();
        }
        await transaction
          .updateTable("change_sets")
          .set({ branch_context_id: destination.id })
          .where("id", "=", changeSet.id)
          .execute();
      }
      await transaction
        .updateTable("change_sets")
        .set({ status: "submitting", updated_at: new Date() })
        .where("id", "=", changeSet.id)
        .execute();
      const job = await transaction
        .insertInto("jobs")
        .values({
          kind: "change-set.submit",
          payload: {
            changeSetId: changeSet.id,
            userId: input.userId,
            operationId: randomUUID(),
            createdAt: new Date().toISOString(),
            createReview: input.createReview,
            targetBranch: input.targetBranch,
            title: input.title,
            description: input.description,
            oauthGrantId: input.oauthGrantId,
            newBranch: input.newBranch,
            branchBaseSha: sourceBranch.head_commit_sha,
            message: input.message,
            projectId: input.projectId,
          },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await appendEvent(transaction, {
        entityId: changeSet.id,
        projectId: input.projectId,
        revision: changeSet.revision,
        type: "change-set.submitting",
      });
      return job.id;
    });
  }

  async getChangeSetSubmission(changeSetId: string) {
    const target = await this.database
      .selectFrom("change_sets")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .innerJoin("projects", "projects.id", "change_sets.project_id")
      .innerJoin("repositories", "repositories.id", "projects.repository_id")
      .innerJoin("provider_connections", "provider_connections.id", "repositories.connection_id")
      .select([
        "change_sets.id as change_set_id",
        "change_sets.project_id",
        "change_sets.base_commit_sha",
        "change_sets.status",
        "change_sets.prepared_commit",
        "change_sets.created_at",
        "branch_contexts.id as branch_context_id",
        "branch_contexts.full_ref as branch",
        "projects.default_branch",
        "projects.root_path",
        "repositories.provider_repository_id",
        "repositories.clone_url",
        "repositories.id as repository_id",
        "provider_connections.base_url",
        "provider_connections.id as connection_id",
        "provider_connections.kind",
        "provider_connections.secret_encrypted",
        "provider_connections.vpn_profile_encrypted",
        "provider_connections.vpn_slot",
      ])
      .where("change_sets.id", "=", changeSetId)
      .executeTakeFirst();
    if (!target) return undefined;
    const files = await this.database
      .selectFrom("draft_files")
      .leftJoin("imported_documents", (join) =>
        join
          .on("imported_documents.branch_context_id", "=", target.branch_context_id)
          .onRef("imported_documents.path", "=", "draft_files.path"),
      )
      .select([
        "draft_files.path",
        "draft_files.operation",
        "draft_files.content as ours_content",
        "imported_documents.content as base_content",
      ])
      .where("draft_files.change_set_id", "=", changeSetId)
      .execute();
    const attachments = await this.database
      .selectFrom("attachments")
      .select(["repository_path", "storage_key"])
      .where("change_set_id", "=", changeSetId)
      .where("status", "=", "ready")
      .execute();
    return { ...target, attachments, files };
  }

  async savePreparedCommit(changeSetId: string, prepared: PreparedGitCommit): Promise<void> {
    await this.transaction(async (tx) => {
      const row = await tx
        .selectFrom("change_sets")
        .select(["prepared_commit", "status"])
        .where("id", "=", changeSetId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (row.status !== "submitting")
        throw new RevisionConflictError("Change set is not submitting");
      if (row.prepared_commit) {
        if (
          Object.entries(prepared).some(
            ([key, value]) => row.prepared_commit?.[key as keyof PreparedGitCommit] !== value,
          )
        )
          throw new RevisionConflictError("Prepared commit is immutable");
        return;
      }
      await tx
        .updateTable("change_sets")
        .set({ prepared_commit: JSON.stringify(prepared) })
        .where("id", "=", changeSetId)
        .execute();
    });
  }

  async withGitRefLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const lock =
      Number.parseInt(createHash("sha256").update(key).digest("hex").slice(0, 8), 16) | 0;
    return this.transaction(async (tx) => {
      await sql`select pg_advisory_xact_lock(${lock})`.execute(tx);
      return operation();
    });
  }

  async markChangeSetConflicted(
    changeSetId: string,
    projectId: string,
    upstreamSha: string,
    conflicts: Array<{
      kind?: "text" | "binary";
      baseContent: string | null;
      oursContent: string | null;
      path: string;
      theirsContent: string | null;
    }>,
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      const changeSet = await transaction
        .selectFrom("change_sets")
        .select(["branch_context_id", "revision"])
        .where("id", "=", changeSetId)
        .where("project_id", "=", projectId)
        .executeTakeFirstOrThrow();
      await transaction
        .deleteFrom("change_set_conflicts")
        .where("change_set_id", "=", changeSetId)
        .execute();
      if (conflicts.length > 0) {
        await transaction
          .insertInto("change_set_conflicts")
          .values(
            conflicts.map((conflict) => ({
              kind: conflict.kind ?? "text",
              base_content: conflict.baseContent,
              change_set_id: changeSetId,
              ours_content: conflict.oursContent,
              path: conflict.path,
              theirs_content: conflict.theirsContent,
              theirs_head_sha: upstreamSha,
            })),
          )
          .execute();
      }
      await transaction
        .updateTable("change_sets")
        .set({ status: "conflicted", updated_at: new Date() })
        .where("id", "=", changeSetId)
        .execute();
      await transaction
        .updateTable("branch_contexts")
        .set({ head_commit_sha: upstreamSha, updated_at: new Date() })
        .where("id", "=", changeSet.branch_context_id)
        .execute();
      await appendEvent(transaction, {
        entityId: changeSetId,
        payload: { conflictCount: conflicts.length },
        projectId,
        revision: changeSet.revision,
        type: "change-set.conflicted",
      });
    });
  }

  async listConflicts(projectId: string, branch: string) {
    return this.database
      .selectFrom("change_set_conflicts")
      .innerJoin("change_sets", "change_sets.id", "change_set_conflicts.change_set_id")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .selectAll("change_set_conflicts")
      .where("change_sets.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .where("change_sets.status", "=", "conflicted")
      .orderBy("change_set_conflicts.path")
      .execute();
  }

  async resolveConflict(input: {
    conflictId: string;
    projectId: string;
    resolution: "ours" | "theirs" | "manual";
    resolvedContent: string;
  }): Promise<void> {
    await this.transaction(async (transaction) => {
      const conflict = await transaction
        .selectFrom("change_set_conflicts")
        .innerJoin("change_sets", "change_sets.id", "change_set_conflicts.change_set_id")
        .select([
          "change_set_conflicts.id",
          "change_set_conflicts.change_set_id",
          "change_set_conflicts.base_content",
          "change_set_conflicts.ours_content",
          "change_set_conflicts.theirs_content",
          "change_set_conflicts.theirs_head_sha",
          "change_set_conflicts.path",
          "change_set_conflicts.kind",
        ])
        .where("change_set_conflicts.id", "=", input.conflictId)
        .where("change_sets.project_id", "=", input.projectId)
        .where("change_sets.status", "=", "conflicted")
        .where("change_set_conflicts.resolution", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!conflict) throw new NotFoundError("Conflict not found");
      if (conflict.kind === "binary" && input.resolution === "manual")
        throw new Error("Выберите версию бинарного файла");
      const content =
        input.resolution === "ours"
          ? conflict.ours_content
          : input.resolution === "theirs"
            ? conflict.theirs_content
            : input.resolvedContent;
      if (conflict.kind === "binary") {
        if (input.resolution === "theirs") {
          await transaction
            .deleteFrom("attachments")
            .where("change_set_id", "=", conflict.change_set_id)
            .where("repository_path", "=", conflict.path)
            .execute();
          await transaction
            .deleteFrom("draft_files")
            .where("change_set_id", "=", conflict.change_set_id)
            .where("path", "=", conflict.path)
            .execute();
        }
      } else
        await transaction
          .updateTable("draft_files")
          .set({
            content,
            operation:
              content === null ? "delete" : conflict.theirs_content === null ? "add" : "modify",
            revision: sql`revision + 1`,
            updated_at: new Date(),
          })
          .where("change_set_id", "=", conflict.change_set_id)
          .where("path", "=", conflict.path)
          .execute();
      await transaction
        .updateTable("change_sets")
        .set({ revision: sql`revision + 1`, prepared_commit: null, updated_at: new Date() })
        .where("id", "=", conflict.change_set_id)
        .execute();
      await transaction
        .updateTable("change_set_conflicts")
        .set({
          resolution: input.resolution,
          resolved_content: content,
          updated_at: new Date(),
        })
        .where("id", "=", conflict.id)
        .execute();
      const unresolved = await transaction
        .selectFrom("change_set_conflicts")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("change_set_id", "=", conflict.change_set_id)
        .where("resolution", "is", null)
        .executeTakeFirstOrThrow();
      if (Number(unresolved.count) === 0) {
        await transaction
          .updateTable("change_sets")
          .set({
            base_commit_sha: conflict.theirs_head_sha,
            status: "open",
            updated_at: new Date(),
          })
          .where("id", "=", conflict.change_set_id)
          .execute();
      }
      await appendEvent(transaction, {
        entityId: conflict.id,
        payload: { path: conflict.path, resolution: input.resolution },
        projectId: input.projectId,
        revision: 1,
        type: "conflict.resolved",
      });
    });
  }

  async markChangeSetSubmitted(input: {
    changeSetId: string;
    commitSha: string;
    commitUrl: string;
    projectId: string;
  }): Promise<void> {
    await this.transaction(async (transaction) => {
      const changeSet = await transaction
        .updateTable("change_sets")
        .set({ status: "submitted", updated_at: new Date() })
        .where("id", "=", input.changeSetId)
        .where("project_id", "=", input.projectId)
        .returning(["branch_context_id", "revision"])
        .executeTakeFirstOrThrow();
      const previousBranch = await transaction
        .selectFrom("branch_contexts")
        .selectAll()
        .where("id", "=", changeSet.branch_context_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const paths = new Set(previousBranch.repository_paths);
      const drafts = await transaction
        .selectFrom("draft_files")
        .selectAll()
        .where("change_set_id", "=", input.changeSetId)
        .execute();
      for (const draft of drafts) {
        if (draft.content === null) {
          paths.delete(draft.path);
          await transaction
            .deleteFrom("imported_documents")
            .where("branch_context_id", "=", changeSet.branch_context_id)
            .where("path", "=", draft.path)
            .execute();
        } else {
          paths.add(draft.path);
          const values = {
            content: draft.content,
            content_hash: createHash("sha256").update(draft.content).digest("hex"),
            title: titleFromDraft(draft.content, draft.path),
            updated_at: new Date(),
          };
          await transaction
            .insertInto("imported_documents")
            .values({
              ...values,
              branch_context_id: changeSet.branch_context_id,
              project_id: input.projectId,
              path: draft.path,
              locale: draft.path.match(/^i18n\/([^/]+)/)?.[1] ?? "default",
              version: "current",
            })
            .onConflict((conflict) =>
              conflict.columns(["branch_context_id", "path"]).doUpdateSet(values),
            )
            .execute();
        }
      }
      const attachments = await transaction
        .selectFrom("attachments")
        .select("repository_path")
        .where("change_set_id", "=", input.changeSetId)
        .where("status", "=", "ready")
        .execute();
      for (const attachment of attachments) paths.add(attachment.repository_path);
      const branch = await transaction
        .updateTable("branch_contexts")
        .set({
          head_commit_sha: input.commitSha,
          remote_head_sha: input.commitSha,
          last_commit_at: null,
          repository_paths: JSON.stringify([...paths]),
          updated_at: new Date(),
        })
        .where("id", "=", changeSet.branch_context_id)
        .returning("full_ref")
        .executeTakeFirstOrThrow();
      await transaction
        .insertInto("jobs")
        .values({
          kind: "branch.sync",
          payload: { branch: branch.full_ref, projectId: input.projectId },
        })
        .execute();
      await appendEvent(transaction, {
        entityId: input.changeSetId,
        payload: { commitSha: input.commitSha, commitUrl: input.commitUrl },
        projectId: input.projectId,
        revision: changeSet.revision,
        type: "change-set.submitted",
      });
    });
  }

  async releaseChangeSetSubmission(
    changeSetId: string,
    projectId: string,
    error: string,
  ): Promise<void> {
    await this.transaction(async (transaction) => {
      const changeSet = await transaction
        .updateTable("change_sets")
        .set({ status: "open", updated_at: new Date() })
        .where("id", "=", changeSetId)
        .where("project_id", "=", projectId)
        .where("status", "=", "submitting")
        .where("prepared_commit", "is", null)
        .returning("revision")
        .executeTakeFirst();
      if (!changeSet) return;
      await appendEvent(transaction, {
        entityId: changeSetId,
        payload: { error: error.slice(0, 500) },
        projectId,
        revision: changeSet.revision,
        type: "change-set.failed",
      });
    });
  }

  async discardRejectedCommit(changeSetId: string, projectId: string): Promise<void> {
    await this.database
      .updateTable("change_sets")
      .set({ prepared_commit: null })
      .where("id", "=", changeSetId)
      .where("project_id", "=", projectId)
      .where("status", "=", "submitting")
      .execute();
  }

  async retryChangeSetSubmission(
    changeSetId: string,
    projectId: string,
    userId: string,
  ): Promise<void> {
    await this.requireProjectAccess(userId, projectId, "branch:push");
    await this.transaction(async (tx) => {
      const context = await tx
        .selectFrom("change_sets")
        .select("branch_context_id")
        .where("id", "=", changeSetId)
        .where("project_id", "=", projectId)
        .executeTakeFirstOrThrow();
      const branch = await tx
        .selectFrom("branch_contexts")
        .select(["id", "full_ref"])
        .where("id", "=", context.branch_context_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await this.assertBranchNotResolving(tx, projectId, branch.full_ref);
      const upload = await tx
        .selectFrom("upload_leases")
        .select("id")
        .where("branch_context_id", "=", context.branch_context_id)
        .where("expires_at", ">", new Date())
        .executeTakeFirst();
      if (upload) throw new RevisionConflictError("В этой ветке ещё выполняется загрузка файлов");
      const change = await tx
        .selectFrom("change_sets")
        .select("status")
        .where("id", "=", changeSetId)
        .where("project_id", "=", projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (change.status !== "submitting" && change.status !== "open")
        throw new RevisionConflictError("Отправка не ожидает повтора");
      const job = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("kind", "=", "change-set.submit")
        .where(sql<string>`payload->>'changeSetId'`, "=", changeSetId)
        .where("status", "=", "failed")
        .orderBy("created_at", "desc")
        .forUpdate()
        .executeTakeFirst();
      if (!job) throw new RevisionConflictError("Отправка ещё выполняется или уже завершена");
      await tx
        .updateTable("change_sets")
        .set({ status: "submitting", updated_at: new Date() })
        .where("id", "=", changeSetId)
        .execute();
      await tx
        .updateTable("jobs")
        .set({
          status: "queued",
          attempts: 0,
          available_at: new Date(),
          last_error: null,
          payload: { ...(job.payload as Record<string, unknown>), userId },
        })
        .where("id", "=", job.id)
        .execute();
    });
  }

  async getSubmissionStatus(projectId: string, branch: string) {
    const change = await this.database
      .selectFrom("change_sets")
      .innerJoin("branch_contexts", "branch_contexts.id", "change_sets.branch_context_id")
      .select(["change_sets.id", "change_sets.status"])
      .where("change_sets.project_id", "=", projectId)
      .where("branch_contexts.full_ref", "=", normalizeBranchRef(branch))
      .orderBy("change_sets.created_at", "desc")
      .executeTakeFirst();
    if (!change) return undefined;
    return this.database
      .selectFrom("jobs")
      .select(["status", "last_error", "attempts"])
      .where("kind", "=", "change-set.submit")
      .where(sql<string>`payload->>'changeSetId'`, "=", change.id)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
  }

  async beginUpload(input: {
    projectId: string;
    branch: string;
    expectedRevision: number;
    userId: string;
  }) {
    await this.requireProjectAccess(input.userId, input.projectId, "document:write");
    return this.transaction(async (tx) => {
      await tx
        .selectFrom("projects")
        .select("id")
        .where("id", "=", input.projectId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const branch = await tx
        .selectFrom("branch_contexts")
        .select("id")
        .where("project_id", "=", input.projectId)
        .where("full_ref", "=", normalizeBranchRef(input.branch))
        .forUpdate()
        .executeTakeFirstOrThrow();
      await this.assertBranchNotResolving(tx, input.projectId, input.branch);
      const change = await tx
        .selectFrom("change_sets")
        .select(["status", "revision"])
        .where("branch_context_id", "=", branch.id)
        .where("status", "in", ["open", "submitting", "conflicted"])
        .executeTakeFirst();
      if (
        (change?.revision ?? 0) !== input.expectedRevision ||
        (change && change.status !== "open")
      )
        throw new RevisionConflictError("Перечитайте набор изменений перед загрузкой");
      await tx
        .deleteFrom("upload_leases")
        .where("project_id", "=", input.projectId)
        .where("expires_at", "<", new Date())
        .execute();
      const active = await tx
        .selectFrom("upload_leases")
        .select("id")
        .where("project_id", "=", input.projectId)
        .execute();
      if (active.length >= 4) throw new Error("У проекта уже выполняются четыре загрузки");
      return tx
        .insertInto("upload_leases")
        .values({
          project_id: input.projectId,
          branch_context_id: branch.id,
          expires_at: new Date(Date.now() + 600_000),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    });
  }

  async finishUpload(id: string, projectId: string): Promise<void> {
    await this.database
      .deleteFrom("upload_leases")
      .where("id", "=", id)
      .where("project_id", "=", projectId)
      .execute();
  }

  async createInvitation(input: {
    email: string;
    invitedByUserId: string;
    projectId: string;
    role: ProjectRole;
    tokenHash: string;
  }) {
    return this.database
      .insertInto("project_invitations")
      .values({
        email: input.email,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
        invited_by_user_id: input.invitedByUserId,
        project_id: input.projectId,
        role: input.role,
        token_hash: input.tokenHash,
      })
      .returning(["id", "expires_at"])
      .executeTakeFirstOrThrow();
  }

  async getInvitation(tokenHash: string) {
    return this.database
      .selectFrom("project_invitations")
      .innerJoin("projects", "projects.id", "project_invitations.project_id")
      .select([
        "project_invitations.id",
        "project_invitations.email",
        "project_invitations.role",
        "project_invitations.project_id",
        "project_invitations.expires_at",
        "projects.name as project_name",
      ])
      .where("project_invitations.token_hash", "=", tokenHash)
      .where("project_invitations.accepted_at", "is", null)
      .where("project_invitations.expires_at", ">", new Date())
      .executeTakeFirst();
  }

  async acceptInvitation(tokenHash: string, userId: string): Promise<{ projectId: string }> {
    return this.transaction(async (transaction) => {
      const target = await transaction
        .selectFrom("project_invitations")
        .select("project_id")
        .where("token_hash", "=", tokenHash)
        .executeTakeFirst();
      if (!target) throw new NotFoundError("Invitation is invalid or expired");
      // Use the same project lock as membership changes before checking the inviter.
      await transaction
        .selectFrom("projects")
        .select("id")
        .where("id", "=", target.project_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const invitation = await transaction
        .selectFrom("project_invitations")
        .innerJoin("users", "users.email", "project_invitations.email")
        .select([
          "project_invitations.id",
          "project_invitations.project_id",
          "project_invitations.role",
          "project_invitations.invited_by_user_id",
          "users.id as invited_user_id",
        ])
        .where("project_invitations.token_hash", "=", tokenHash)
        .where("project_invitations.accepted_at", "is", null)
        .where("project_invitations.expires_at", ">", new Date())
        .forUpdate()
        .executeTakeFirst();
      if (!invitation || invitation.invited_user_id !== userId) {
        throw new NotFoundError("Invitation is invalid or expired");
      }
      const inviter = await transaction
        .selectFrom("project_memberships")
        .select("role")
        .where("project_id", "=", invitation.project_id)
        .where("user_id", "=", invitation.invited_by_user_id)
        .executeTakeFirst();
      if (!inviter) throw new NotFoundError("Invitation is invalid or expired");
      assertCan(inviter.role, "member:manage");
      await transaction
        .insertInto("project_memberships")
        .values({
          project_id: invitation.project_id,
          role: invitation.role,
          user_id: userId,
        })
        .onConflict((conflict) =>
          conflict.columns(["project_id", "user_id"]).doUpdateSet({ role: invitation.role }),
        )
        .execute();
      await transaction
        .updateTable("project_invitations")
        .set({ accepted_at: new Date() })
        .where("id", "=", invitation.id)
        .execute();
      await appendEvent(transaction, {
        entityId: userId,
        payload: { role: invitation.role },
        projectId: invitation.project_id,
        revision: 1,
        type: "member.joined",
      });
      return { projectId: invitation.project_id };
    });
  }

  async manageMember(input: {
    actorId: string;
    projectId: string;
    userId: string;
    role: ProjectRole | null;
  }) {
    return this.transaction(async (trx) => {
      await trx
        .selectFrom("projects")
        .select("id")
        .where("id", "=", input.projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const members = await trx
        .selectFrom("project_memberships")
        .selectAll()
        .where("project_id", "=", input.projectId)
        .execute();
      const actor = members.find((member) => member.user_id === input.actorId);
      if (!actor) throw new NotFoundError("Project not found");
      assertCan(actor.role, "member:manage");
      const target = members.find((member) => member.user_id === input.userId);
      if (!target) throw new NotFoundError("Участник не найден");
      if (
        target.role === "admin" &&
        input.role !== "admin" &&
        members.filter((member) => member.role === "admin").length === 1
      )
        throw new Error("Нельзя удалить или понизить роль последнего администратора");
      if (input.role !== "admin") {
        await trx
          .deleteFrom("project_invitations")
          .where("project_id", "=", input.projectId)
          .where("invited_by_user_id", "=", input.userId)
          .where("accepted_at", "is", null)
          .execute();
      }
      if (input.role)
        await trx
          .updateTable("project_memberships")
          .set({ role: input.role })
          .where("project_id", "=", input.projectId)
          .where("user_id", "=", input.userId)
          .execute();
      else
        await trx
          .deleteFrom("project_memberships")
          .where("project_id", "=", input.projectId)
          .where("user_id", "=", input.userId)
          .execute();
    });
  }

  async listInvitations(projectId: string) {
    return this.database
      .selectFrom("project_invitations")
      .select(["id", "email", "role", "expires_at"])
      .where("project_id", "=", projectId)
      .where("accepted_at", "is", null)
      .where("expires_at", ">", new Date())
      .orderBy("created_at", "desc")
      .execute();
  }

  async revokeInvitation(actorId: string, projectId: string, invitationId: string) {
    await this.requireProjectAccess(actorId, projectId, "member:manage");
    await this.database
      .deleteFrom("project_invitations")
      .where("project_id", "=", projectId)
      .where("id", "=", invitationId)
      .where("accepted_at", "is", null)
      .execute();
  }

  async listMembers(projectId: string) {
    return this.database
      .selectFrom("project_memberships")
      .innerJoin("users", "users.id", "project_memberships.user_id")
      .select([
        "users.id",
        "users.display_name",
        "users.email",
        "users.status",
        "project_memberships.role",
      ])
      .where("project_memberships.project_id", "=", projectId)
      .orderBy("users.display_name")
      .execute();
  }
}

export function createOpaqueToken(): { hash: string; token: string } {
  const token = randomBytes(32).toString("base64url");
  return {
    hash: createHash("sha256").update(token).digest("hex"),
    token,
  };
}

export function hashOpaqueToken(token: string): string {
  const pepper = process.env.PUSHDOCS_SESSION_PEPPER;
  if (!pepper || pepper.length < 32) throw new Error("PUSHDOCS_SESSION_PEPPER is required");
  return createHash("sha256").update(token).update(pepper).digest("hex");
}

export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
