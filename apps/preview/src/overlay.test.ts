import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { createPreviewService } from "./service";
import { workspaceKey } from "./workspaces";

const launches = vi.hoisted(() => [] as string[][]);
// Real Git subprocesses share CPU with the rest of the integration suite.
const overlayTestTimeouts = { ready: 5_000, test: 30_000 } as const;

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn: (command: string, args: string[], options: unknown) => {
      launches.push([command, ...args]);
      if (command === "git") return original.spawn(command, args, options as never);
      const child = Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      if (command !== "fixture" || !args.includes("start"))
        queueMicrotask(async () => {
          if (command === "fixture" && args.includes("install")) {
            const cache = (options as { env: { YARN_CACHE_FOLDER: string } }).env.YARN_CACHE_FOLDER;
            await mkdir(cache, { recursive: true });
            await writeFile(path.join(cache, "package.tgz"), "downloaded package");
          }
          child.emit("close", 0);
        });
      return child;
    },
  };
});

const waitForPreview = (assertion: () => void | Promise<void>) =>
  vi.waitFor(assertion, { timeout: overlayTestTimeouts.ready });

it(
  "updates only changed files, preserves dependencies across commits and reinstalls changed manifests",
  async () => {
    launches.length = 0;
    const root = await mkdtemp(path.join(tmpdir(), "pushdocs-overlay-"));
    const id = "00000000-0000-4000-8000-000000000001";
    const workspace = path.join(root, id);
    const git = promisify(execFile);
    const session = {
      id,
      project_id: "00000000-0000-4000-8000-000000000002",
      branch: "stable",
      port: 43000,
      desired_state: "running",
      status: "queued",
      updated_at: new Date(),
      log: "",
    };
    const sessions = [session];
    const backgroundBranches: Array<{
      project_id: string;
      full_ref: string;
      default_branch: string;
      head_commit_sha: string;
    }> = [];
    let revision = 1;
    let attachmentKey = "attachment";
    let advanceRevisionAfterRead = false;
    let includeNonContentDraft = false;
    const recordPreviewWorkspace = vi.fn();
    let leaseExpired = false;
    const logger = { error: vi.fn(), log: vi.fn() };
    let preview: ReturnType<typeof createPreviewService> | undefined;
    try {
      await mkdir(path.join(workspace, ".pushdocs"), { recursive: true });
      await writeFile(path.join(workspace, "base.txt"), "base");
      await writeFile(
        path.join(workspace, ".pushdocs/config.json"),
        JSON.stringify({
          version: 1,
          preview: {
            install: ["fixture", "install"],
            start: ["fixture", "start"],
            output: "build",
          },
        }),
      );
      await git("git", ["init", "--quiet", workspace]);
      await git("git", ["-C", workspace, "add", "."]);
      await git("git", [
        "-C",
        workspace,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--quiet",
        "-m",
        "base",
      ]);
      let head = (await git("git", ["-C", workspace, "rev-parse", "HEAD"])).stdout.trim();
      const remote = path.join(root, "remote.git");
      await git("git", ["clone", "--bare", "--quiet", workspace, remote]);
      await writeFile(
        path.join(root, `${id}.json`),
        JSON.stringify({ appliedPaths: [], headSha: head, installed: true, uid: 11000 }),
      );
      await writeFile(path.join(root, "attachment"), "image");
      const fetchReady = vi.fn(async () => new Response("ready"));
      vi.stubGlobal("fetch", fetchReady);
      preview = createPreviewService({
        workspaceRoot: root,
        attachmentsRoot: root,
        logger,
        gitAccess: async () => ({ remote, env: process.env }),
        repository: {
          recordPreviewWorkspace,
          reconcilePreviewLeases: async () => {
            if (leaseExpired) session.desired_state = "stopped";
          },
          listPreviewSessions: async () => sessions,
          listPreviewWorkspaces: async () => backgroundBranches,
          getProjectSyncTarget: async () => ({
            root_path: ".",
            clone_url: "https://example.test/repo.git",
            base_url: "https://example.test",
            kind: "github",
            secret_encrypted: "token",
          }),
          listChangedWorkingFiles: async () => {
            const snapshotRevision = revision;
            if (advanceRevisionAfterRead) {
              advanceRevisionAfterRead = false;
              revision++;
            }
            return {
              branch: { head_commit_sha: head },
              changeSet: { revision: snapshotRevision },
              files: [
                { path: "docs/unchanged.md", content: "unchanged", status: "add" },
                { path: "docs/edited.md", content: `revision ${snapshotRevision}`, status: "add" },
                ...(includeNonContentDraft
                  ? [{ path: "base.txt", content: "other draft", status: "modify" }]
                  : []),
              ],
            };
          },
          listPreviewAttachments: async () => [
            { repository_path: "static/new/folder/image.png", storage_key: attachmentKey },
          ],
          updatePreviewSession: async (id: string, values: object) =>
            Object.assign(sessions.find((item) => item.id === id) ?? {}, values),
          completePreviewStartup: async (
            id: string,
            values: { headSha: string; revision: number },
          ) => {
            Object.assign(sessions.find((item) => item.id === id) ?? {}, {
              status: "ready",
              head_sha: values.headSha,
              revision: values.revision,
            });
            return true;
          },
        } as never,
        decryptSecret: (value) => value,
      });
      await preview.tick();
      await waitForPreview(() => expect(session.status).toBe("ready"));
      // Locate the workspace through its article, also after migration to a stable branch path.
      const { readdir } = await import("node:fs/promises");
      const entries = await readdir(root, { recursive: true });
      const article = entries.find((entry) => entry.endsWith("docs/unchanged.md"));
      if (!article) throw new Error("Preview article is missing");
      const currentWorkspace = path.dirname(path.dirname(path.join(root, article)));
      await expect(stat(path.join(currentWorkspace, ".package-cache/yarn"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const unchangedArticle = path.join(currentWorkspace, "docs/unchanged.md");
      const oldTime = new Date("2020-01-01T00:00:00Z");
      await utimes(unchangedArticle, oldTime, oldTime);
      const stoppingSession = {
        ...session,
        id: "00000000-0000-4000-8000-000000000006",
        branch: "docs/stopping",
        port: 43001,
        desired_state: "stopped",
      };
      sessions.push(stoppingSession);
      const starts = () =>
        launches.filter((args) => args[0] === "fixture" && args.includes("start")).length;
      const beforeEdit = starts();
      revision++;
      attachmentKey = "replacement";
      await writeFile(path.join(root, attachmentKey), "updated image");
      await preview.tick();
      expect(session.status).toBe("ready");
      expect(session).toMatchObject({ revision });
      expect(starts()).toBe(beforeEdit);
      expect(stoppingSession.status).toBe("stopped");
      expect(
        await readFile(path.join(currentWorkspace, "static/new/folder/image.png"), "utf8"),
      ).toBe("updated image");
      sessions.pop();
      await waitForPreview(() => expect(session.status).toBe("ready"));
      expect(await readFile(path.join(currentWorkspace, "docs/edited.md"), "utf8")).toBe(
        "revision 2",
      );
      expect((await stat(unchangedArticle)).mtimeMs).toBe(oldTime.getTime());

      const installations = () =>
        launches.filter((args) => args[0] === "fixture" && args.includes("install")).length;
      expect(installations()).toBe(1);
      await mkdir(path.join(currentWorkspace, "node_modules"));
      await writeFile(path.join(currentWorkspace, "node_modules/installed"), "dependencies");
      const advance = async () => {
        await git("git", ["-C", currentWorkspace, "add", "base.txt", ".pushdocs/config.json"]);
        await git("git", [
          "-C",
          currentWorkspace,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.test",
          "commit",
          "--quiet",
          "-m",
          "next",
        ]);
        await git("git", [
          "-C",
          currentWorkspace,
          "push",
          "--quiet",
          remote,
          "HEAD:refs/heads/fixture",
        ]);
        head = (await git("git", ["-C", currentWorkspace, "rev-parse", "HEAD"])).stdout.trim();
        await preview?.tick();
        expect(session.status).toBe("queued");
        await preview?.tick();
        await waitForPreview(() => expect(session.status).toBe("ready"));
      };
      await writeFile(path.join(currentWorkspace, "base.txt"), "new base");
      await advance();
      expect(installations()).toBe(1);
      expect(await readFile(path.join(currentWorkspace, "node_modules/installed"), "utf8")).toBe(
        "dependencies",
      );

      await writeFile(
        path.join(currentWorkspace, "package.json"),
        JSON.stringify({ name: "fixture", dependencies: { changed: "1.0.0" } }),
      );
      await git("git", ["-C", currentWorkspace, "add", "package.json"]);
      await advance();
      expect(installations()).toBe(2);

      // An explicit stop and restart must keep dependencies without reinstalling.
      const webpackCache = path.join(currentWorkspace, ".cache/pushdocs-webpack");
      await mkdir(webpackCache, { recursive: true });
      await writeFile(path.join(webpackCache, "cache.pack"), "compiled modules");
      await writeFile(path.join(currentWorkspace, ".cache/other"), "keep");
      session.desired_state = "stopped";
      await preview.tick();
      await expect(stat(webpackCache)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(currentWorkspace, ".cache/other"), "utf8")).toBe("keep");
      expect(await readFile(path.join(currentWorkspace, "node_modules/installed"), "utf8")).toBe(
        "dependencies",
      );
      session.desired_state = "running";
      session.status = "queued";
      await preview.tick();
      await waitForPreview(() => expect(session.status).toBe("ready"));
      expect(installations()).toBe(2);

      const queued = {
        ...session,
        id: "00000000-0000-4000-8000-000000000003",
        branch: "docs/other",
        port: 43001,
        status: "queued",
        log: "",
      };
      sessions.push(queued);
      const beforeQueue = starts();
      await preview.tick();
      expect(queued.status).toBe("queued");
      expect(queued.log).toContain("Ожидаем свободное место");
      expect(starts()).toBe(beforeQueue);
      // Lease expiry uses the same stop path, even if cache cleanup fails.
      await rm(path.join(currentWorkspace, ".cache"), { recursive: true });
      await writeFile(path.join(currentWorkspace, ".cache"), "not a directory");
      leaseExpired = true;
      await preview.tick();
      expect(session.status).toBe("stopped");
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("не является папкой"));
      await rm(path.join(currentWorkspace, ".cache"));
      leaseExpired = false;
      await waitForPreview(() => expect(queued.status).toBe("ready"));

      queued.desired_state = "stopped";
      backgroundBranches.push({
        project_id: session.project_id,
        full_ref: "docs/prepared",
        default_branch: "docs/prepared",
        head_commit_sha: head,
      });
      const beforePreparation = starts();
      await preview.tick();
      const preparedWorkspace = path.join(
        root,
        "worktrees",
        workspaceKey({ projectId: session.project_id, branch: "docs/prepared" }),
      );
      await waitForPreview(async () =>
        expect(await readFile(path.join(preparedWorkspace, "docs/edited.md"), "utf8")).toBe(
          "revision 2",
        ),
      );
      expect(starts()).toBe(beforePreparation);
      const preparedSession = {
        ...session,
        id: "00000000-0000-4000-8000-000000000004",
        branch: "docs/prepared",
        status: "queued",
        desired_state: "running",
      };
      sessions.push(preparedSession);
      const beforeFetch = launches.filter((args) => args.includes("fetch")).length;
      await preview.tick();
      await waitForPreview(() => expect(preparedSession.status).toBe("ready"));
      expect(launches.filter((args) => args.includes("fetch")).length).toBe(beforeFetch);
      preparedSession.desired_state = "stopped";
      await preview.tick();
      const beforeReopen = installations();
      sessions.splice(sessions.indexOf(preparedSession), 1, {
        ...preparedSession,
        id: "00000000-0000-4000-8000-000000000005",
        desired_state: "running",
        status: "queued",
      });
      await preview.tick();
      await waitForPreview(() => expect(sessions.at(-1)?.status).toBe("ready"));
      expect(installations()).toBe(beforeReopen);
      // A change arriving after the active-site read belongs to the next restart,
      // never to an independent background publication over the active workspace.
      recordPreviewWorkspace.mockClear();
      advanceRevisionAfterRead = true;
      await preview.tick();
      expect(recordPreviewWorkspace).not.toHaveBeenCalledWith(
        session.project_id,
        "docs/prepared",
        expect.objectContaining({ preparation_status: "starting" }),
      );
      await preview.tick();
      await waitForPreview(() => expect(sessions.at(-1)?.status).toBe("ready"));
      expect(await readFile(path.join(preparedWorkspace, "docs/edited.md"), "utf8")).toBe(
        "revision 3",
      );
      expect(installations()).toBe(beforeReopen);
      // Non-content edits still prepare a private worktree without blocking other sessions.
      const active = sessions.at(-1);
      if (!active) throw new Error("The prepared preview session is missing");
      const stoppingOther = { ...stoppingSession, status: "ready" };
      sessions.push(stoppingOther);
      let releaseReadiness: (() => void) | undefined;
      const readiness = new Promise<Response>((resolve) => {
        releaseReadiness = () => resolve(new Response("ready"));
      });
      const blockedReadiness = vi.fn(() => readiness);
      fetchReady.mockImplementationOnce(blockedReadiness);
      includeNonContentDraft = true;
      revision++;
      const restartTick = preview.tick();
      try {
        await waitForPreview(() => expect(blockedReadiness).toHaveBeenCalledOnce());
        await waitForPreview(() => expect(stoppingOther.status).toBe("stopped"));
        await restartTick;
        expect(active.status).toBe("starting");
      } finally {
        releaseReadiness?.();
        await restartTick;
      }
      await waitForPreview(() => expect(active).toMatchObject({ status: "ready", revision }));
    } finally {
      await preview?.stopAll();
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  },
  overlayTestTimeouts.test,
);
