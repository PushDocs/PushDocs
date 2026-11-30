"use client";

import { isEditableFile, parseProjectConfig } from "@pushdocs/content/config";
import { applyEditorInput } from "@pushdocs/content/editing";
import { attachmentSnippet, isMediaFile } from "@pushdocs/content/media";
import { mediaAssetLocation } from "@pushdocs/content/media-paths";
import {
  BranchCreationStage,
  BranchCreationStatusFailure,
  MediaInsertionMode,
  type ProjectConfig,
  projectConfigPaths,
} from "@pushdocs/contracts";
import { Select } from "@pushdocs/ui";
import {
  ArrowRight,
  Bold,
  Check,
  Columns2,
  FolderOpen,
  Heading2,
  MoreHorizontal,
  Paperclip,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  gitOperationStatusAction,
  startBackgroundBranchSyncAction,
  startGitOperationAction,
} from "@/app/actions";
import { branchFreshnessHref } from "@/lib/branch-freshness";
import { defaultFileSearchOptions } from "@/lib/file-search";
import { type ChangesLocation, projectChangesHref } from "@/lib/project-paths";
import { realtimeEvents } from "@/lib/realtime-events";
import { AssetVideo } from "./asset-video";
import {
  BranchCreationCancelled,
  BranchCreationJobFailed,
  BranchCreationObserver,
  type BranchCreationOperation,
  BranchCreationOperationKind,
  BranchCreationReadError,
  branchCreationRecoveryLabels,
  branchCreationSessions,
} from "./branch-creation-session";
import { BranchOperations } from "./branch-operations";
import {
  CollaborationError,
  CollaborativeDocument,
  hasSharedDraft,
} from "./collaborative-document";
import { ComponentInsertMenu } from "./component-insert-menu";
import { DiffViewer } from "./diff-viewer";
import { DocumentPreview } from "./document-preview";
import { DocumentTabs } from "./document-tabs";
import {
  clearDraft,
  draftKey,
  type LocalDraft,
  readDraft,
  WorkbenchRequestError,
  writeDraft,
} from "./draft-storage";
import { uploadExplorerFiles } from "./explorer-upload";
import { FileComments, FileCommentsButton } from "./file-comments";
import { ExplorerFileIcon, FileExplorer } from "./file-explorer";
import { useWorkbenchSearch, WorkbenchSidebar } from "./file-search-state";
import { mergeFileStatuses } from "./file-status";
import { MediaLibrary } from "./media-library";
import { MetadataEditor } from "./metadata-editor";
import { rememberProjectBranch } from "./project-context";
import { QuickOpen } from "./quick-open";
import { planReplacement, ReplacePreview } from "./replace-preview";
import { SourceEditor, type SourceEditorHandle } from "./source-editor";
import { AssetUsages, useUploadConflict } from "./upload-conflict";
import { useFileComments } from "./use-file-comments";

export interface WorkingFile {
  path: string;
  content: string;
  baseContent: string;
  title: string;
  locale: string;
  version: string;
  status: string;
  loaded?: boolean;
}
export interface WorkbenchState {
  collaboration?: boolean;
  files: WorkingFile[];
  uploads?: Array<{ path: string }>;
  ownerId?: string;
  revision: number;
  status: string;
  sha: string;
  remoteHeadSha?: string | null;
  repositoryPaths: string[];
  config: ProjectConfig;
  branches: Array<{ full_ref: string; is_protected?: boolean }>;
  role: string;
  changeSetId?: string;
}
type Dialog =
  | "replace"
  | "folder"
  | "new"
  | "branch"
  | "rename"
  | "move"
  | "delete"
  | "deleteResult"
  | "template"
  | "media"
  | null;

const defaultBranchCreationName = "docs/";

export function Workbench({
  projectId,
  projectName,
  defaultBranch,
  branch,
  initial,
  initialPath,
  initialLine,
  returnToChanges,
  initialPanel,
  headerAction,
  branchConflictNotice,
  components = [],
  metadataTabEnabled = false,
}: {
  projectId: string;
  projectName: string;
  defaultBranch?: string;
  branch: string;
  initial: WorkbenchState;
  initialPath?: string;
  initialLine?: number;
  returnToChanges?: ChangesLocation;
  initialPanel?: "media" | "branch";
  headerAction?: ReactNode;
  branchConflictNotice?: ReactNode;
  components?: Array<{ name: string; label: string; snippet: string }>;
  metadataTabEnabled?: boolean;
}) {
  const router = useRouter();
  const [state, setState] = useState(initial);
  const stateRef = useRef(initial);
  const firstPath =
    (initialPath &&
    (initial.repositoryPaths.includes(initialPath) ||
      initial.uploads?.some((file) => file.path === initialPath))
      ? initialPath
      : undefined) ??
    initial.files.find((file) => file.path === initialPath)?.path ??
    initial.files.find((file) => /\.mdx?$/.test(file.path) && !file.path.startsWith("i18n/"))
      ?.path ??
    initial.files[0]?.path ??
    "";
  const [selected, setSelected] = useState(firstPath);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [gitBusy, setGitBusy] = useState(false);
  const [tabs, setTabs] = useState<string[]>(firstPath ? [firstPath] : []);
  const sessionKey = `pushdocs:tabs:${projectId}:${branch}`;
  const initialSession = useRef({ initial, firstPath, initialPath });
  const [text, setText] = useState(
    initial.files.find((file) => file.path === firstPath)?.content ?? "",
  );
  const saved = useRef(text);
  const recoveryBase = useRef<string | undefined>(undefined);
  const latest = useRef(text);
  const textArea = useRef<SourceEditorHandle>(null);
  const modal = useRef<HTMLElement>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const fileComments = useFileComments({ projectId, branch, path: selected, active: commentsOpen });
  const [createDirectory, setCreateDirectory] = useState("");
  const [revealDirectory, setRevealDirectory] = useState("");
  const [branchStatuses, setBranchStatuses] = useState<Record<string, string>>({});
  const [statusError, setStatusError] = useState("");
  const [remoteFiles, setRemoteFiles] = useState<Record<string, string | null>>({});
  const opening = useRef(0);
  const [mode, setMode] = useState<"source" | "preview" | "diff" | "metadata" | "split">("source");
  const [dialog, setDialog] = useState<Dialog>(
    initialPanel === "branch" && (initial.role === "reader" || initial.status !== "open")
      ? null
      : (initialPanel ?? null),
  );
  const [replaceAttachment, setReplaceAttachment] = useState<string>();
  const [mediaMode, setMediaMode] = useState(MediaInsertionMode.Library);
  const [mediaComponentName, setMediaComponentName] = useState<string>();
  const mediaComponent =
    mediaMode === MediaInsertionMode.Images || mediaMode === MediaInsertionMode.Video
      ? state.config.media.components[mediaComponentName ?? ""]
      : undefined;
  function insertAttachments(assets: Array<{ path: string; url: string }>) {
    const locale =
      active?.locale && active.locale !== "default" ? active.locale : state.config.defaultLocale;
    const snippet = assets
      .map((asset) =>
        attachmentSnippet(
          asset,
          state.config,
          locale,
          mediaComponent ? mediaComponentName : undefined,
        ),
      )
      .join("\n");
    insert(`\n${snippet}\n`);
    setMode("source");
    setDialog(null);
  }
  const uploadConflict = useUploadConflict();
  const [deleteUsages, setDeleteUsages] = useState<string[]>([]);
  const [deleteCheck, setDeleteCheck] = useState<"loading" | "ready" | "error">("ready");
  const [deleteResultPath, setDeleteResultPath] = useState("");
  const [mediaBusy, setMediaBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState("");
  const mediaBusyRef = useRef(false);
  mediaBusyRef.current = mediaBusy;
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  /* v8 ignore next -- replaced with the live save callback before any user interaction. */
  const saveCallback = useRef<() => Promise<boolean>>(async () => false);
  const [saveFailure, setSaveFailure] = useState<"network" | "permission" | "other" | null>(null);
  const [recovery, setRecovery] = useState<LocalDraft>();
  const shared = useRef<CollaborativeDocument | null>(null);
  const [sharedReadyPath, setSharedReadyPath] = useState("");
  const { search, updateSearch } = useWorkbenchSearch(initial.ownerId, projectId, branch);
  const searchInput = useRef<HTMLInputElement>(null);
  const [focusSearchResult, setFocusSearchResult] = useState(false);
  useEffect(() => {
    if (!focusSearchResult) return;
    textArea.current?.focus();
    setFocusSearchResult(false);
  }, [focusSearchResult]);
  const focusSearch = useCallback(
    (content?: boolean) => {
      updateSearch({
        panel: WorkbenchSidebar.Search,
        ...(content === undefined ? {} : { content }),
      });
      searchInput.current?.focus();
      searchInput.current?.select();
    },
    [updateSearch],
  );
  useEffect(() => {
    if (search.panel === WorkbenchSidebar.Search) {
      searchInput.current?.focus();
      searchInput.current?.select();
    }
  }, [search.panel]);
  const [jump, setJump] = useState<{ line: number; token: number } | undefined>(
    initialLine ? { line: initialLine, token: 0 } : undefined,
  );
  const [closedTabs, setClosedTabs] = useState<string[]>([]);
  const [explorerWidth, setExplorerWidth] = useState(280);
  const draftId = draftKey(projectId, branch, selected, state.ownerId);
  useEffect(() => {
    rememberProjectBranch(projectId, branch);
  }, [projectId, branch]);
  useEffect(() => {
    recoveryBase.current = undefined;
    const draft = readDraft(draftId);
    let sharedCache = false;
    try {
      sharedCache = !!state.collaboration && hasSharedDraft(sessionStorage, `${draftId}:shared`);
    } catch {}
    setRecovery(!sharedCache && draft && draft.text !== saved.current ? draft : undefined);
  }, [draftId, state.collaboration]);
  useEffect(() => {
    try {
      const width = Number(localStorage.getItem("pushdocs:explorer-width"));
      if (width >= 200 && width <= 600) setExplorerWidth(width);
    } catch {}
  }, []);
  function editText(value: string) {
    shared.current?.edit(value);
    if (!writeDraft(draftId, value, recoveryBase.current ?? saved.current))
      setNotice(
        "Не удалось сохранить резервную копию в браузере. Не закрывайте вкладку до сохранения на сервере.",
      );
    setText(value);
  }
  const [needsMerge, setNeedsMerge] = useState(false);
  const blocked = useRef(false);
  const [notice, setNotice] = useState("");
  const [branchError, setBranchError] = useState("");
  const [branchName, setBranchName] = useState(defaultBranchCreationName);
  const [branchOperation, setBranchOperation] = useState<BranchCreationOperation>();
  const [branchStatusFailure, setBranchStatusFailure] = useState<BranchCreationStatusFailure>();
  const [branchReady, setBranchReady] = useState(false);
  const branchObserver = useRef<BranchCreationObserver | null>(null);
  const branchScope = useMemo(
    () => ({ ownerId: initial.ownerId, projectId, sourceBranch: branch }),
    [initial.ownerId, projectId, branch],
  );
  const [branchImportName, setBranchImportName] = useState<string | null>(null);
  const [branchStage, setBranchStage] = useState<BranchCreationStage | null>(null);
  const [branchCounts, setBranchCounts] = useState<{ completed: number; total: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [plan, setPlan] = useState<Array<{ path: string; content: string }> | null>(null);
  const [templateInput, setTemplateInput] = useState<Record<string, unknown> | null>(null);
  const [replace, setReplace] = useState("");
  const [replacement, setReplacement] = useState("");
  const endpoint = `/api/projects/${projectId}/workbench`;
  const projectReadOnly = gitBusy || state.role === "reader" || state.status !== "open";
  const selectedInRepository =
    state.repositoryPaths.includes(selected) ||
    state.files.some((file) => file.path === selected && file.status !== "add");
  const uploaded = state.uploads?.some((file) => file.path === selected) ?? false;
  const active = state.files.find(
    (file) => file.path === selected && (!uploaded || file.status === "delete"),
  );
  useEffect(() => {
    if (initialLine && selected === initialPath && active?.loaded !== false)
      setJump({ line: initialLine, token: 0 });
  }, [initialLine, initialPath, selected, active?.loaded]);
  const changesHref = projectChangesHref(projectId, { branch, ...returnToChanges });
  const article =
    active && /\.mdx?$/i.test(selected)
      ? selected
      : ([...tabs].reverse().find((path) => /\.mdx?$/i.test(path)) ??
        state.files.find((file) => /\.mdx?$/i.test(file.path) && file.status !== "delete")?.path ??
        "");
  const collaborative =
    !!state.collaboration &&
    /\.mdx?$/i.test(selected) &&
    !!active &&
    active.loaded !== false &&
    state.status === "open" &&
    !recovery &&
    !needsMerge;
  const configWriteDenied = selected === projectConfigPaths.config && state.role !== "admin";
  const readOnly =
    projectReadOnly ||
    configWriteDenied ||
    !active ||
    !isEditableFile(state.config, selected) ||
    !!recovery ||
    saveFailure === "permission" ||
    (collaborative && sharedReadyPath !== selected);
  const isArticle = !!active && /\.mdx?$/i.test(selected);
  const readOnlyReason = gitBusy
    ? "Обновляем ветку из Git. Редактирование станет доступно после завершения операции."
    : state.role === "reader"
      ? "У вас роль читателя. Для редактирования нужна роль редактора."
      : configWriteDenied
        ? "Конфигурацию изменяет администратор проекта."
        : state.status !== "open"
          ? "Редактирование станет доступно после завершения отправки или разрешения конфликтов."
          : saveFailure === "permission"
            ? "Нет прав на сохранение. Обратитесь к администратору проекта."
            : (active && !isEditableFile(state.config, selected)) ||
                (!active && !uploaded && remoteFiles[selected] !== null)
              ? "Этот файл доступен только для чтения по настройкам проекта."
              : "";
  const explorerPaths = useMemo(
    () => [
      ...new Set([
        ...state.repositoryPaths,
        ...state.files.map((file) => file.path),
        ...(state.uploads ?? []).map((file) => file.path),
        ...Object.keys(branchStatuses),
      ]),
    ],
    [state.repositoryPaths, state.files, state.uploads, branchStatuses],
  );
  const searchableFiles = useMemo(
    () =>
      state.files.map((file) =>
        file.path === selected && file.loaded !== false ? { ...file, content: text } : file,
      ),
    [state.files, selected, text],
  );
  const completionPaths = useMemo(() => {
    const statuses = mergeFileStatuses(branchStatuses, state.files);
    return explorerPaths.filter((path) => statuses.get(path) !== "delete");
  }, [explorerPaths, state.files, branchStatuses]);
  const attachmentUrl = useMemo(() => {
    const locale = state.files.find((file) => file.path === article)?.locale;
    try {
      return mediaAssetLocation(
        state.config,
        !locale || locale === "default" ? state.config.defaultLocale : locale,
        selected,
        new Set(completionPaths),
      ).url;
    } catch {
      return undefined;
    }
  }, [state.config, state.files, article, selected, completionPaths]);
  const replacementPlan = useMemo(
    () => planReplacement(text, replace, replacement),
    [text, replace, replacement],
  );
  const dirty = text !== saved.current;
  const fileStatuses = useMemo(() => {
    const statuses = mergeFileStatuses(branchStatuses, state.files);
    for (const { path } of state.uploads ?? []) {
      if (statuses.get(path) !== "delete")
        statuses.set(
          path,
          statuses.get(path) === "add" || !state.repositoryPaths.includes(path) ? "add" : "modify",
        );
    }
    if (dirty && selected && statuses.get(selected) !== "add") statuses.set(selected, "modify");
    return statuses;
  }, [state.files, state.uploads, state.repositoryPaths, branchStatuses, dirty, selected]);

  useEffect(() => {
    const controller = new AbortController();
    const update = async () => {
      try {
        const response = await fetch(
          `/api/projects/${projectId}/file-statuses?${new URLSearchParams({ branch, revision: String(state.revision) })}`,
          { signal: controller.signal },
        );
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        if (controller.signal.aborted || result.sha !== state.sha) return;
        setBranchStatuses(result.statuses ?? {});
        setStatusError("");
      } catch {
        if (!controller.signal.aborted) {
          setBranchStatuses({});
          setStatusError(
            "Не удалось получить изменения из Git. Показаны только локальные изменения.",
          );
        }
      }
    };
    void update();
    const refreshVisible = () => {
      if (document.visibilityState === "visible") void update();
    };
    const timer = setInterval(refreshVisible, 120_000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [projectId, branch, state.sha, state.revision]);
  latest.current = text;

  useEffect(() => {
    try {
      const cached = JSON.parse(sessionStorage.getItem(sessionKey) ?? "null");
      if (!cached || !Array.isArray(cached.tabs)) return;
      const snapshot = initialSession.current;
      const available = new Set([
        ...snapshot.initial.repositoryPaths,
        ...(snapshot.initial.uploads ?? []).map((file) => file.path),
        ...snapshot.initial.files.map((file) => file.path),
      ]);
      const restored = cached.tabs
        .filter((file: unknown): file is string => typeof file === "string" && available.has(file))
        .slice(0, 100);
      const selectedPath =
        snapshot.initialPath && available.has(snapshot.initialPath)
          ? snapshot.initialPath
          : available.has(cached.selected) || (cached.selected === "" && restored.length === 0)
            ? cached.selected
            : snapshot.firstPath;
      setTabs([...new Set([...restored, selectedPath])].filter(Boolean));
      setSelected(selectedPath);
      saved.current =
        snapshot.initial.files.find((file) => file.path === selectedPath)?.content ?? "";
      latest.current = saved.current;
      setText(saved.current);
    } catch {
      /* Browser storage is optional. Drafts remain on the server. */
    }
  }, [sessionKey]);
  useEffect(() => {
    try {
      sessionStorage.setItem(sessionKey, JSON.stringify({ tabs, selected }));
      window.dispatchEvent(new Event("pushdocs:context"));
    } catch {
      /* Storage may be disabled by the browser. */
    }
  }, [sessionKey, tabs, selected]);

  useEffect(() => {
    if (
      !selected ||
      uploaded ||
      (active && active.loaded !== false) ||
      branchStatuses[selected] === "delete" ||
      remoteFiles[selected] !== undefined
    )
      return;
    const controller = new AbortController();
    setBusy(true);
    void fetch(`${endpoint}?${new URLSearchParams({ branch, path: selected })}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        if (result.content !== null && typeof result.content !== "string")
          throw new Error("Не удалось прочитать файл");
        if (controller.signal.aborted) return;
        if (result.file) {
          const nextState = {
            ...stateRef.current,
            files: stateRef.current.files.map((file) =>
              file.path === selected ? result.file : file,
            ),
          };
          stateRef.current = nextState;
          setState(nextState);
        } else setRemoteFiles((current) => ({ ...current, [selected]: result.content }));
        saved.current = result.content ?? "";
        latest.current = saved.current;
        setText(saved.current);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [selected, active, uploaded, remoteFiles, endpoint, branch, branchStatuses]);

  const load = useCallback(
    async (guard = false, signal?: AbortSignal) => {
      const response = await fetch(
        `${endpoint}?${new URLSearchParams({ branch, ...(selected ? { selected } : {}) })}`,
        { cache: "no-store", ...(signal ? { signal } : {}) },
      );
      const next = await response.json();
      if (!response.ok) throw new Error(next.error);
      if (signal?.aborted) throw new BranchCreationCancelled();
      /* v8 ignore next -- guards the narrow interval while an async reload races a local edit. */
      if (guard && (inFlight.current || latest.current !== saved.current)) return stateRef.current;
      stateRef.current = next;
      setState(next);
      return next as WorkbenchState;
    },
    [branch, endpoint, selected],
  );
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let active = true;
    const synchronize = async () => {
      try {
        const jobId = await startBackgroundBranchSyncAction({ projectId, branch });
        if (!jobId) return;
        const deadline = Date.now() + 300_000;
        while (active && Date.now() < deadline) {
          const job = await gitOperationStatusAction(projectId, jobId);
          if (!active || job.status === "failed") return;
          if (job.status === "done") {
            await loadRef.current(true);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      } catch {
        // Cached repository data remains usable while a background refresh is unavailable.
      }
    };
    void synchronize();
    return () => {
      active = false;
    };
  }, [projectId, branch]);

  useEffect(() => {
    if (!collaborative) return;
    let disposed = false;
    setSharedReadyPath("");
    const session = new CollaborativeDocument({
      key: `${draftId}:shared`,
      storage: sessionStorage,
      exchange: async (payload) => {
        const response = await fetch(`/api/projects/${projectId}/collaboration`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ branch, path: selected, ...payload }),
        });
        const result = await response.json();
        if (!response.ok) throw new CollaborationError(result.error, response.status);
        return result;
      },
      onText: (value, pending) => {
        if (disposed) return;
        latest.current = value;
        setText(value);
        if (pending) writeDraft(draftId, value, saved.current);
      },
      onSaved: (reply, pending) => {
        if (disposed) return;
        saved.current = reply.content;
        setSharedReadyPath(selected);
        setError("");
        setSaveFailure(null);
        const current = stateRef.current;
        const next = {
          ...current,
          revision: reply.revision,
          changeSetId: reply.changeSetId,
          files: current.files.map((file) =>
            file.path === selected
              ? {
                  ...file,
                  content: reply.content,
                  status:
                    file.status === "add"
                      ? "add"
                      : reply.content === file.baseContent
                        ? "clean"
                        : "modify",
                }
              : file,
          ),
        };
        stateRef.current = next;
        setState(next);
        if (!pending) clearDraft(draftId);
      },
      onError: (cause) => {
        if (disposed) return;
        if (cause instanceof CollaborationError && cause.status === 409) {
          blocked.current = true;
          setNeedsMerge(true);
        } else
          setSaveFailure(
            cause instanceof CollaborationError && [401, 403].includes(cause.status)
              ? "permission"
              : "network",
          );
        setError(
          cause instanceof CollaborationError
            ? cause.message
            : "Нет связи с сервером. Ваш текст остаётся в редакторе.",
        );
      },
    });
    shared.current = session;
    if (session.isReady) setSharedReadyPath(selected);
    void session.sync();
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void session.sync();
    }, 1000);
    const synchronize = () => void session.sync();
    window.addEventListener("online", synchronize);
    window.addEventListener("focus", synchronize);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener("online", synchronize);
      window.removeEventListener("focus", synchronize);
      if (shared.current === session) shared.current = null;
      session.stop();
    };
  }, [collaborative, projectId, branch, selected, draftId]);

  const command = useCallback(
    async (payload: Record<string, unknown>) => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branch, ...payload }),
      });
      const result = await response.json();
      if (!response.ok) throw new WorkbenchRequestError(result.error, response.status);
      return result;
    },
    [branch, endpoint],
  );

  const save = useCallback(async (): Promise<boolean> => {
    if (shared.current?.hasPendingChanges) return shared.current.sync();
    if (latest.current === saved.current) return true;
    if (shared.current) return shared.current.sync();
    if (blocked.current || inFlight.current || readOnly || !selected) return false;
    inFlight.current = true;
    setBusy(true);
    setSaving(true);
    const snapshot = latest.current;
    let persisted = false;
    try {
      const result = await command({
        action: "files",
        expectedRevision: stateRef.current.revision,
        files: [{ path: selected, content: snapshot }],
      });
      const nextConfig =
        selected === projectConfigPaths.config ? parseProjectConfig(snapshot) : undefined;
      saved.current = snapshot;
      const currentState = stateRef.current;
      const files = currentState.files.map((file) =>
        file.path === selected
          ? {
              ...file,
              content: snapshot,
              loaded: true,
              status:
                file.status === "add" ? "add" : snapshot === file.baseContent ? "clean" : "modify",
            }
          : file,
      );
      const nextState = {
        ...currentState,
        config: nextConfig ?? currentState.config,
        files,
        revision: typeof result.revision === "number" ? result.revision : currentState.revision + 1,
        changeSetId:
          typeof result.changeSetId === "string" ? result.changeSetId : currentState.changeSetId,
      };
      stateRef.current = nextState;
      setState(nextState);
      recoveryBase.current = undefined;
      if (latest.current === snapshot) clearDraft(draftId);
      else writeDraft(draftId, latest.current, snapshot);
      setError("");
      setSaveFailure(null);
      persisted = true;
      return latest.current === snapshot;
    } catch (cause) {
      const status = cause instanceof WorkbenchRequestError ? cause.status : 0;
      if (status === 409) {
        blocked.current = true;
        setNeedsMerge(true);
      } else
        setSaveFailure(
          status === 401 || status === 403
            ? "permission"
            : status === 0 || status >= 500
              ? "network"
              : "other",
        );
      setError(
        status === 0 || status >= 500
          ? "Нет связи с сервером. Ваш текст остаётся в редакторе."
          : cause instanceof Error
            ? cause.message
            : "Ошибка сохранения",
      );
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
      setSaving(false);
      if (persisted && latest.current !== saved.current)
        queueMicrotask(() => void saveCallback.current());
    }
  }, [command, readOnly, selected, draftId]);
  saveCallback.current = save;

  useEffect(() => {
    if (text === saved.current || !dirty || error || busy || saving) return;
    const timer = setTimeout(() => void save(), collaborative ? 150 : 1200);
    return () => clearTimeout(timer);
  }, [dirty, text, error, busy, saving, save, collaborative]);

  useEffect(() => {
    const prevent = (event: BeforeUnloadEvent) => {
      if (latest.current !== saved.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, []);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        (event.key.toLowerCase() === "p" || (event.shiftKey && event.key.toLowerCase() === "f"))
      ) {
        event.preventDefault();
        if (dialog) return;
        focusSearch(event.key.toLowerCase() === "f");
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [dialog, focusSearch]);
  useEffect(() => {
    const refresh = (event: Event) => {
      const detail = event instanceof CustomEvent ? event.detail : undefined;
      if (detail?.type === "comment.created" || detail?.type === "comments.read") return;
      if (detail?.projectId && detail.projectId !== projectId) return;
      if (detail?.payload?.branch && detail.payload.branch !== branch) return;
      if (
        detail?.type === "files.staged" &&
        typeof detail.revision === "number" &&
        detail.revision <= stateRef.current.revision
      )
        return;
      if (shared.current && detail?.type === "document.updated") {
        void shared.current.sync();
        return;
      }
      if (shared.current && detail?.type === "files.staged") {
        void shared.current.sync();
        return;
      }
      if (!inFlight.current && latest.current === saved.current) {
        void load(true)
          .then((next) => {
            const file = next.files.find((item) => item.path === selected);
            if (file && !inFlight.current && latest.current === saved.current) {
              saved.current = file.content;
              latest.current = file.content;
              setText(file.content);
            }
          })
          .catch(() => setNotice("Нет связи с сервером."));
      }
    };
    window.addEventListener(realtimeEvents.refresh, refresh);
    return () => window.removeEventListener(realtimeEvents.refresh, refresh);
  }, [load, selected, branch, projectId]);

  useEffect(() => {
    const navigate = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        event.button !== 0
      )
        return;
      const anchor = (event.target as Element).closest("a");
      if (
        !anchor ||
        anchor.closest(".workbench") ||
        anchor.target === "_blank" ||
        anchor.origin !== window.location.origin
      )
        return;
      event.preventDefault();
      const destination = new URL(anchor.href);
      if (destination.pathname.startsWith(`/projects/${projectId}/`))
        destination.searchParams.set("branch", branch);
      if (destination.pathname === `/projects/${projectId}/files`)
        destination.searchParams.set("document", selected);
      void save().then((ok) => {
        if (ok) router.push(destination.pathname + destination.search);
      });
    };
    const switchBranch = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail.projectId !== projectId) return;
      event.preventDefault();
      const { branch: destinationBranch, href } = event.detail;
      void save().then((ok) => {
        if (!ok) return;
        rememberProjectBranch(projectId, destinationBranch);
        router.push(href);
        router.refresh();
      });
    };
    document.addEventListener("click", navigate, true);
    window.addEventListener("pushdocs:branch-switch", switchBranch);
    return () => {
      document.removeEventListener("click", navigate, true);
      window.removeEventListener("pushdocs:branch-switch", switchBranch);
    };
  }, [save, router, projectId, branch, selected]);

  useEffect(() => {
    const createBranch = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail.projectId !== projectId) return;
      event.preventDefault();
      if (!projectReadOnly && !busy && !inFlight.current) setDialog("branch");
    };
    window.addEventListener("pushdocs:branch-create", createBranch);
    return () => window.removeEventListener("pushdocs:branch-create", createBranch);
  }, [projectId, projectReadOnly, busy]);

  useEffect(() => {
    const dismiss = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent && event.key !== "Escape") return;
      for (const disclosure of document.querySelectorAll<HTMLDetailsElement>(
        ".workbench .wb-disclosure[open]",
      )) {
        if (event instanceof KeyboardEvent || !disclosure.contains(event.target as Node)) {
          disclosure.open = false;
          if (event instanceof KeyboardEvent) disclosure.querySelector("summary")?.focus();
        }
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, []);

  useEffect(() => {
    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const elements = () => [
      ...(modal.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)",
      ) ?? []),
    ];
    if (dialog === "new" || dialog === "folder" || dialog === "rename" || dialog === "move") {
      const input = modal.current?.querySelector<HTMLInputElement>('input[name="path"]');
      input?.focus();
      const value = input?.value ?? "";
      input?.setSelectionRange(value.lastIndexOf("/") + 1, value.length);
    } else elements()[0]?.focus();
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !inFlight.current && !mediaBusyRef.current) setDialog(null);
      if (event.key === "Tab") {
        const items = elements();
        const first = items[0];
        const last = items.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", handle);
    return () => {
      document.removeEventListener("keydown", handle);
      previous?.focus();
    };
  }, [dialog]);

  const restoreBranchCreationRef = useRef(restoreBranchCreation);
  restoreBranchCreationRef.current = restoreBranchCreation;

  useEffect(() => {
    const operation = branchCreationSessions.read(branchScope);
    if (operation?.ready && operation.name === branch) {
      branchCreationSessions.forget(branchScope, operation.jobId);
      return;
    }
    if (operation || branchCreationSessions.pending(branchScope)) setDialog("branch");
  }, [branchScope, branch]);

  useEffect(() => {
    if (dialog !== "branch") return;
    const observer = new BranchCreationObserver();
    branchObserver.current = observer;
    inFlight.current = false;
    setBusy(false);
    setBranchError("");
    setBranchImportName(null);
    setBranchStatusFailure(undefined);
    setBranchReady(false);
    setBranchOperation(undefined);
    setBranchName(defaultBranchCreationName);
    setBranchStage(null);
    setBranchCounts(null);
    setNotice("");
    const operation = branchCreationSessions.read(branchScope);
    const pending = branchCreationSessions.pending(branchScope);
    if (operation || pending) void restoreBranchCreationRef.current(observer, pending ?? operation);
    return () => {
      observer.dispose();
      if (branchObserver.current === observer) branchObserver.current = null;
    };
  }, [dialog, branchScope]);

  async function openFile(filePath: string) {
    if (!(await save())) return false;
    const requestId = ++opening.current;
    const isUpload = stateRef.current.uploads?.some((item) => item.path === filePath);
    const file = stateRef.current.files.find(
      (item) => item.path === filePath && (!isUpload || item.status === "delete"),
    );
    let content =
      (file?.loaded === false ? undefined : file?.content) ??
      (isUpload ||
      branchStatuses[filePath] === "delete" ||
      (branchStatuses[filePath] && !stateRef.current.repositoryPaths.includes(filePath))
        ? null
        : remoteFiles[filePath]);
    if (content === undefined) {
      setBusy(true);
      try {
        const response = await fetch(
          `${endpoint}?${new URLSearchParams({ branch, path: filePath })}`,
        );
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        if (result.content !== null && typeof result.content !== "string")
          throw new Error("Не удалось прочитать файл");
        content = result.content;
        if (result.file) {
          const nextState = {
            ...stateRef.current,
            files: stateRef.current.files.map((item) =>
              item.path === filePath ? result.file : item,
            ),
          };
          stateRef.current = nextState;
          setState(nextState);
        } else setRemoteFiles((current) => ({ ...current, [filePath]: result.content }));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Не удалось открыть файл");
        return;
      } finally {
        if (opening.current === requestId) setBusy(false);
      }
    }
    /* v8 ignore next -- only an older concurrent open can reach this cancellation guard. */
    if (opening.current !== requestId) return;
    if (!file && content === null) setRemoteFiles((current) => ({ ...current, [filePath]: null }));
    setMode("source");
    saved.current = content ?? "";
    latest.current = saved.current;
    setText(saved.current);
    setSelected(filePath);
    setJump(undefined);
    setSaveFailure(null);
    setError("");
    setTabs((current) => (current.includes(filePath) ? current : [...current, filePath]));
    window.history.replaceState(
      null,
      "",
      `?branch=${encodeURIComponent(branch)}&path=${encodeURIComponent(filePath)}`,
    );
    return true;
  }

  async function closeFile(filePath: string, { deleted = false } = {}) {
    if (!(await save())) return;
    setClosedTabs((current) =>
      deleted
        ? current.filter((path) => path !== filePath)
        : [...current.filter((path) => path !== filePath), filePath].slice(-20),
    );
    const remaining = tabs.filter((path) => path !== filePath);
    if (filePath === selected) {
      const next = remaining.at(-1);
      if (next) await openFile(next);
      else {
        saved.current = "";
        latest.current = "";
        setText("");
        setSelected("");
        window.history.replaceState(null, "", `?branch=${encodeURIComponent(branch)}`);
      }
    }
    setTabs(remaining);
  }

  function fileActionReason(action: "replace" | "delete", path: string) {
    if (gitBusy) return "Дождитесь завершения обновления ветки из Git";
    if (state.role === "reader") return "Нужна роль редактора";
    if (state.status !== "open") return "Дождитесь завершения отправки или разрешите конфликты";
    if (fileStatuses.get(path) === "delete") return "Файл уже отмечен для удаления";
    if (action === "replace") return isMediaFile(path) ? "" : "Замена доступна для вложений";
    if (path === projectConfigPaths.config && state.role !== "admin")
      return "Нужна роль администратора";
    return isMediaFile(path) || isEditableFile(state.config, path)
      ? ""
      : "Удаление запрещено настройками проекта";
  }
  async function prepareDelete(path: string) {
    if (fileActionReason("delete", path)) return;
    setDeleteResultPath("");
    setDeleteUsages([]);
    setDeleteCheck(isMediaFile(path) ? "loading" : "ready");
    setDialog("delete");
    if (!isMediaFile(path)) return;
    try {
      const response = await fetch(
        `/api/projects/${projectId}/media?${new URLSearchParams({ branch, document: article })}`,
        { cache: "no-store" },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setDeleteUsages(
        result.assets.find((asset: { path: string }) => asset.path === path)?.usages ?? [],
      );
      setDeleteCheck("ready");
    } catch {
      setDeleteCheck("error");
    }
  }

  async function mutate(payload: Record<string, unknown>, nextPath?: string) {
    if (gitBusy) return;
    /* v8 ignore next -- callers already keep their operation dialog open after a tested save failure. */
    if (!(await save())) return;
    setBusy(true);
    try {
      inFlight.current = true;
      await command({ ...payload, expectedRevision: stateRef.current.revision });
      await load();
      setDialog(null);
      setPlan(null);
      setError("");
      inFlight.current = false;
      if (nextPath) await openFile(nextPath);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Операция не выполнена");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function insert(value: string, wrap?: string) {
    if (textArea.current?.replaceSelection) {
      textArea.current.replaceSelection(value, wrap);
      return;
    }
    const displayed = text.replace(/\r\n?/g, "\n");
    const start = textArea.current?.selectionStart ?? displayed.length;
    const end = textArea.current?.selectionEnd ?? start;
    const content = (
      wrap ? `${value}${displayed.slice(start, end) || "текст"}${wrap}` : value
    ).replace(/\r\n?/g, "\n");
    editText(applyEditorInput(text, displayed.slice(0, start) + content + displayed.slice(end)));
    requestAnimationFrame(() => {
      textArea.current?.focus();
      textArea.current?.setSelectionRange(start + content.length, start + content.length);
    });
  }

  async function waitForBranchCreation(
    observer: BranchCreationObserver,
    operation: BranchCreationOperation,
  ) {
    observer.check();
    setBranchOperation(operation);
    setBranchName(operation.name);
    const sourceSync = operation.kind === BranchCreationOperationKind.SourceSync;
    if (operation.kind === BranchCreationOperationKind.Import) setBranchImportName(operation.name);
    await observer
      .wait(
        projectId,
        operation.jobId,
        (job) => {
          if (!sourceSync && job.progress === BranchCreationStage.ImportingDocuments)
            setBranchImportName(operation.name);
          setBranchCounts(job.status === "running" ? job.progressCounts : null);
          if (sourceSync) {
            setNotice(`Обновляем ${operation.sourceBranch} перед созданием ветки…`);
            return;
          }
          if (job.status === "queued") {
            setBranchStage(null);
            setNotice(
              job.last_error
                ? "Повторная попытка: ожидаем свободный обработчик…"
                : "Ожидаем свободный обработчик…",
            );
          } else {
            const stage = Object.values(BranchCreationStage).find(
              (stage) => stage === job.progress,
            );
            setBranchStage(stage ?? null);
            const messages: Record<BranchCreationStage, string> = {
              [BranchCreationStage.CheckingSource]: "Проверяем исходную ветку…",
              [BranchCreationStage.CreatingBranch]: "Создаём ветку в Git…",
              [BranchCreationStage.ImportingDocuments]: "Ветка создана. Загружаем файлы…",
            };
            setNotice(stage ? messages[stage] : "Обрабатываем создание ветки…");
          }
        },
        () => setNotice("Нет связи с сервером. Проверяем состояние операции…"),
      )
      .catch((cause: unknown) => {
        if (cause instanceof BranchCreationJobFailed) cause.operation = operation;
        throw cause;
      });
    observer.check();
  }

  function branchCreationError(
    observer: BranchCreationObserver,
    cause: unknown,
    operation?: BranchCreationOperation,
  ) {
    if (observer.signal.aborted || cause instanceof BranchCreationCancelled) return;
    if (cause instanceof BranchCreationJobFailed) operation = cause.operation ?? operation;
    if (cause instanceof BranchCreationReadError) setBranchStatusFailure(cause.code);
    if (cause instanceof BranchCreationJobFailed && operation) {
      if (
        operation.kind !== BranchCreationOperationKind.SourceSync &&
        (operation.kind === BranchCreationOperationKind.Import ||
          cause.job.progress === BranchCreationStage.ImportingDocuments)
      ) {
        setBranchImportName(operation.name);
      } else {
        branchCreationSessions.forget(branchScope, operation.jobId);
        setBranchOperation(undefined);
      }
    }
    setNotice("");
    setBranchError(cause instanceof Error ? cause.message : "Не удалось создать ветку");
  }

  function openCreatedBranch(observer: BranchCreationObserver, operation: BranchCreationOperation) {
    observer.check();
    const ready = { ...operation, ready: true };
    branchCreationSessions.remember(branchScope, ready);
    setBranchOperation(ready);
    setBranchReady(true);
    setNotice(`Ветка ${operation.name} готова. Открываем документы…`);
    try {
      rememberProjectBranch(projectId, operation.name);
      observer.check();
      router.push(`/projects/${projectId}/documents?branch=${encodeURIComponent(operation.name)}`);
    } catch {
      if (!observer.signal.aborted) {
        setNotice("");
        setBranchError("Ветка готова, но не удалось перейти. Повторите переход.");
      }
    }
  }

  async function restoreBranchCreation(
    observer: BranchCreationObserver,
    pending: BranchCreationOperation | Promise<BranchCreationOperation> | undefined,
  ) {
    setBusy(true);
    inFlight.current = true;
    let operation: BranchCreationOperation | undefined;
    try {
      operation = await pending;
      observer.check();
      if (!operation) return;
      setBranchOperation(operation);
      setBranchName(operation.name);
      if (!operation.ready) await waitForBranchCreation(observer, operation);
      if (operation.kind === BranchCreationOperationKind.SourceSync) {
        if (operation.sourceBranch === branch) await load(false, observer.signal);
        observer.check();
        branchCreationSessions.forget(branchScope, operation.jobId);
        setBranchOperation(undefined);
        setNotice(`Исходная ветка ${operation.sourceBranch} обновлена. Можно повторить создание.`);
      } else {
        const ready = { ...operation, ready: true };
        branchCreationSessions.remember(branchScope, ready);
        setBranchOperation(ready);
        setBranchReady(true);
        setNotice(`Ветка ${operation.name} готова. Можно перейти к документам.`);
      }
    } catch (cause) {
      branchCreationError(observer, cause, operation);
    } finally {
      if (!observer.signal.aborted) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  async function refreshSourceBranchForCreation(observer: BranchCreationObserver, name: string) {
    setNotice(`Обновляем ${branch} перед созданием ветки…`);
    const operation = await branchCreationSessions.enqueue(
      branchScope,
      name,
      BranchCreationOperationKind.SourceSync,
      async () => {
        const jobId = await startGitOperationAction({ projectId, branch });
        if (typeof jobId !== "string") throw new Error(jobId.error);
        return { jobId, name };
      },
    );
    observer.check();
    await waitForBranchCreation(observer, operation);
    const refreshed = await load(false, observer.signal);
    observer.check();
    branchCreationSessions.forget(branchScope, operation.jobId);
    setBranchOperation(undefined);
    return refreshed.sha;
  }

  async function recoverMissingBranch(
    observer: BranchCreationObserver,
    operation: BranchCreationOperation,
  ) {
    setBusy(true);
    inFlight.current = true;
    setNotice(branchCreationRecoveryLabels.checking);
    try {
      const sourceSync = operation.kind === BranchCreationOperationKind.SourceSync;
      const name = sourceSync ? operation.sourceBranch : operation.name;
      const response = await fetch(branchFreshnessHref(projectId, name), {
        cache: "no-store",
        signal: observer.signal,
      });
      const result = await response.json();
      observer.check();
      if (
        !response.ok ||
        (result?.remoteSha !== null && (typeof result?.remoteSha !== "string" || !result.remoteSha))
      )
        throw new Error(branchCreationRecoveryLabels.failure);
      setBranchStatusFailure(undefined);
      setBranchError("");
      if (!sourceSync && result.remoteSha !== null) {
        // Keep the lost job until import is queued so reopening cannot offer creation again.
        setBranchImportName(operation.name);
        setNotice(`Ветка ${operation.name} уже есть в Git. Можно повторить загрузку файлов.`);
      } else {
        branchCreationSessions.forget(branchScope, operation.jobId);
        setBranchOperation(undefined);
        setBranchImportName(null);
        setBranchStage(null);
        setBranchCounts(null);
        setNotice(
          sourceSync
            ? result.remoteSha !== null
              ? `Исходная ветка ${name} проверена. Можно повторить создание.`
              : `Исходная ветка ${name} не найдена в Git. Выберите другую исходную ветку.`
            : `Ветка ${name} не найдена в Git. Можно создать новую.`,
        );
      }
    } catch {
      if (!observer.signal.aborted) {
        setNotice("");
        setBranchError(branchCreationRecoveryLabels.failure);
      }
    } finally {
      if (!observer.signal.aborted) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  async function submitDialog(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const inputPath = String(data.get("path") ?? "");
    const path =
      dialog === "rename" ? [...selected.split("/").slice(0, -1), inputPath].join("/") : inputPath;
    if (dialog === "rename" && /[/\\]/.test(inputPath)) {
      setError("Введите имя файла без пути к папке.");
      return;
    }
    if (dialog === "branch") {
      const observer = branchObserver.current;
      if (!observer || inFlight.current) return;
      setBranchError("");
      if (branchStatusFailure === BranchCreationStatusFailure.NotFound && branchOperation) {
        await recoverMissingBranch(observer, branchOperation);
        return;
      }
      if ((branchOperation && !branchImportName && !branchReady) || branchStatusFailure) {
        setBranchStatusFailure(undefined);
        await restoreBranchCreation(observer, branchOperation);
        return;
      }
      setNotice("Сохраняем текущие правки…");
      /* v8 ignore next -- the branch dialog retains input after the same tested save failure path. */
      if (!(await save())) {
        if (!observer.signal.aborted) setNotice("");
        return;
      }
      if (observer.signal.aborted || inFlight.current) return;
      if (branchReady && branchOperation) {
        openCreatedBranch(observer, branchOperation);
        return;
      }
      setBusy(true);
      inFlight.current = true;
      setBranchStage(null);
      setBranchCounts(null);
      setNotice("Отправляем задачу на сервер…");
      let operation: BranchCreationOperation | undefined;
      try {
        let sourceSha = stateRef.current.sha;
        if (branchImportName) {
          operation = await branchCreationSessions.enqueue(
            branchScope,
            branchImportName,
            BranchCreationOperationKind.Import,
            async () => {
              const jobId = await startGitOperationAction({ projectId, branch: branchImportName });
              if (typeof jobId !== "string") throw new Error(jobId.error);
              return { jobId, name: branchImportName };
            },
          );
          observer.check();
          await waitForBranchCreation(observer, operation);
        }
        for (let attempt = 0; !operation && attempt < 2; attempt += 1) {
          try {
            operation = await branchCreationSessions.enqueue(
              branchScope,
              path,
              BranchCreationOperationKind.Create,
              () => command({ action: "branch", name: path, sha: sourceSha }),
            );
            observer.check();
            await waitForBranchCreation(observer, operation);
            break;
          } catch (cause) {
            observer.check();
            const message = cause instanceof Error ? cause.message : String(cause);
            if (attempt === 0 && message.startsWith("Исходная ветка обновилась")) {
              if (operation) branchCreationSessions.forget(branchScope, operation.jobId);
              operation = undefined;
              sourceSha = await refreshSourceBranchForCreation(observer, path);
              observer.check();
              setNotice(`Создаём ветку ${path} от обновлённой ${branch}…`);
              continue;
            }
            throw cause;
          }
        }
        /* v8 ignore next -- both attempts either assign a result or throw. */
        if (!operation) throw new Error("Не удалось создать ветку");
        openCreatedBranch(observer, operation);
      } catch (cause) {
        branchCreationError(observer, cause, operation);
      } finally {
        if (!observer.signal.aborted) {
          inFlight.current = false;
          setBusy(false);
        }
      }
    } else if (dialog === "folder") {
      if (await mutate({ action: "folder", path })) setRevealDirectory(path);
    } else if (dialog === "new") {
      const title = String(data.get("title") ?? "").trim();
      await mutate(
        {
          action: "files",
          files: [
            {
              path,
              content:
                /\.mdx?$/i.test(path) && title
                  ? `---\ntitle: ${JSON.stringify(title)}\n---\n\n# ${title}\n`
                  : "",
              createOnly: true,
            },
          ],
        },
        path,
      );
    } else if (dialog === "move" || dialog === "rename") {
      if (path === selected) {
        setDialog(null);
        return;
      }
      await mutate(
        {
          action: "files",
          files: [
            { path: selected, content: null },
            { path, content: latest.current, createOnly: true },
          ],
        },
        path,
      );
    } else if (dialog === "delete") {
      const deletedPath = selected;
      const inRepository = selectedInRepository;
      if (await mutate({ action: "files", files: [{ path: deletedPath, content: null }] })) {
        if (inRepository) {
          setDeleteResultPath(deletedPath);
          setDialog("deleteResult");
        } else {
          clearDraft(draftKey(projectId, branch, deletedPath, state.ownerId));
          await closeFile(deletedPath, { deleted: true });
          setNotice("Файл удалён");
        }
      }
    } else if (dialog === "template") {
      try {
        const payload = {
          action: "template",
          templateId: String(data.get("template")),
          values: {
            title: String(data.get("title")),
            slug: String(data.get("slug")),
            locale: String(data.get("locale")),
          },
        };
        const result = await command({ ...payload, expectedRevision: stateRef.current.revision });
        setPlan(result.files);
        setTemplateInput({ ...payload, planDigest: result.planDigest });
      } catch (cause) {
        setError(String(cause));
      }
    }
  }

  return (
    <div
      className="workbench"
      style={{ "--explorer-width": `${explorerWidth}px` } as React.CSSProperties}
    >
      <header className="wb-header">
        <div>
          <small>{projectName}</small>
          <h1>Документы</h1>
        </div>
        <div className="wb-actions">
          <BranchOperations
            projectId={projectId}
            branch={branch}
            headSha={state.sha}
            remoteHeadSha={state.remoteHeadSha}
            defaultBranch={defaultBranch}
            hasPendingChanges={
              dirty ||
              state.files.some((file) => file.status !== "clean") ||
              !!state.uploads?.length
            }
            canMerge={
              state.role !== "reader" &&
              state.status === "open" &&
              !state.branches.find((item) => item.full_ref === branch)?.is_protected
            }
            disabled={busy || mediaBusy || !!recovery || needsMerge}
            beforeStart={save}
            onBusyChange={setGitBusy}
            onComplete={async () => {
              const next = await load(true);
              if (inFlight.current || latest.current !== saved.current)
                throw new Error("Не удалось обновить редактор во время сохранения");
              setRemoteFiles({});
              const file = next.files.find((item) => item.path === selected);
              if (
                file &&
                selectedRef.current === selected &&
                !shared.current &&
                !inFlight.current &&
                latest.current === saved.current
              ) {
                saved.current = file.content;
                latest.current = file.content;
                setText(file.content);
              }
            }}
          />
          {headerAction}
          <Link
            className="wb-primary"
            href={changesHref}
            onClick={async (event) => {
              event.preventDefault();
              if (await save()) router.push(changesHref);
            }}
          >
            {returnToChanges ? "Вернуться к изменениям" : "К изменениям"} (
            {
              new Set([
                ...state.files.filter((file) => file.status !== "clean").map((file) => file.path),
                ...(state.uploads ?? []).map((file) => file.path),
              ]).size
            }
            ) <ArrowRight size={16} />
          </Link>
        </div>
      </header>
      {branchConflictNotice ? (
        <div className="wb-branch-conflicts">{branchConflictNotice}</div>
      ) : null}
      {error || needsMerge ? (
        <div className="wb-alert wb-save-alert" role="alert">
          <div className="wb-alert-copy">
            {needsMerge ? (
              <>
                <span>Автосохранение остановлено. Текст остаётся в редакторе.</span>
                <details className="wb-alert-details">
                  <summary>Подробнее</summary>
                  <p>
                    {error ||
                      "Сохранённая версия изменилась. Сравните её с вашим текстом перед сохранением итога."}
                  </p>
                </details>
              </>
            ) : (
              error
            )}
          </div>
          <div className="wb-alert-actions">
            {error && saveFailure !== "permission" ? (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  try {
                    if (shared.current) {
                      await shared.current.sync();
                      return;
                    }
                    const next = await load();
                    if (needsMerge) {
                      setMode("diff");
                      setNotice("Сравните сохранённую версию и ваш текст, затем сохраните итог.");
                      return;
                    }
                    const current = next.files.find((file) => file.path === selected);
                    if (
                      saveFailure &&
                      current &&
                      current.content !== saved.current &&
                      current.content !== latest.current
                    ) {
                      blocked.current = true;
                      setNeedsMerge(true);
                      setMode("diff");
                      return;
                    }
                    setError("");
                    setSaveFailure(null);
                    if (current?.content === latest.current) {
                      saved.current = latest.current;
                      clearDraft(draftId);
                    } else if (saveFailure) await save();
                  } catch {
                    setError(
                      "Нет связи с сервером. Повторите попытку после восстановления соединения.",
                    );
                  }
                }}
              >
                {saveFailure
                  ? "Повторить сохранение"
                  : needsMerge
                    ? "Проверить снова"
                    : "Перечитать состояние"}
              </button>
            ) : null}
            {needsMerge ? (
              <button
                type="button"
                onClick={() => {
                  blocked.current = false;
                  setError("");
                  void save().then((success) => {
                    if (success) {
                      try {
                        sessionStorage.removeItem(`${draftId}:shared`);
                      } catch {}
                      setNeedsMerge(false);
                    }
                  });
                }}
              >
                Сохранить итог
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {notice && dialog !== "branch" ? (
        <div className="wb-notice" role="status">
          {notice}
          <button type="button" onClick={() => setNotice("")}>
            Закрыть
          </button>
        </div>
      ) : null}
      {recovery ? (
        <div className="wb-notice" role="status">
          В браузере остался несохранённый текст этого файла.
          <button
            type="button"
            onClick={() => {
              const copy = recovery;
              recoveryBase.current = copy.base;
              setRecovery(undefined);
              editText(copy.text);
              if (state.collaboration || copy.base !== saved.current) {
                blocked.current = true;
                setNeedsMerge(true);
                setMode("diff");
              }
            }}
          >
            Восстановить текст
          </button>
          <button
            type="button"
            onClick={() => {
              clearDraft(draftId);
              setRecovery(undefined);
            }}
          >
            Удалить резервную копию
          </button>
        </div>
      ) : null}
      <div className="wb-layout">
        <aside className="wb-tree">
          <nav className="wb-sidebar-switch" aria-label="Панель проекта">
            <button
              type="button"
              aria-pressed={search.panel === WorkbenchSidebar.Files}
              aria-controls="wb-sidebar-files"
              onClick={() => updateSearch({ panel: WorkbenchSidebar.Files })}
            >
              <FolderOpen aria-hidden size={15} /> Файлы
            </button>
            <button
              type="button"
              aria-pressed={search.panel === WorkbenchSidebar.Search}
              aria-controls="wb-sidebar-search"
              title="Поиск по проекту (⌘/Ctrl Shift F)"
              onClick={() => focusSearch()}
            >
              <Search aria-hidden size={15} /> Поиск
            </button>
          </nav>
          <div
            id="wb-sidebar-files"
            className="wb-sidebar-files"
            hidden={search.panel !== WorkbenchSidebar.Files}
          >
            <FileExplorer
              canEdit={(path) =>
                (path !== projectConfigPaths.config || state.role === "admin") &&
                state.files.some((file) => file.path === path && file.status !== "delete") &&
                !state.uploads?.some((file) => file.path === path)
              }
              actionReason={fileActionReason}
              onAction={async (action, path) => {
                if (action === "copy") {
                  try {
                    await navigator.clipboard.writeText(path);
                    setNotice("Путь скопирован");
                  } catch {
                    setNotice(`Путь файла: ${path}`);
                  }
                  return;
                }
                if (await openFile(path)) {
                  if (action === "delete") await prepareDelete(path);
                  else if (action === "replace") {
                    setReplaceAttachment(path);
                    setMediaMode(MediaInsertionMode.Library);
                    setDialog("media");
                  } else setDialog(action);
                }
              }}
              storageKey={`pushdocs:folders:${projectId}:${branch}`}
              systemDirectories={state.config.fileExplorer.systemDirectories}
              visibilityStorageKey={`pushdocs:system-directories:${state.ownerId ?? ""}:${projectId}:${branch}`}
              paths={explorerPaths}
              revealDirectory={revealDirectory}
              selected={selected}
              statuses={fileStatuses}
              statusError={statusError}
              readOnly={projectReadOnly}
              busy={busy}
              uploadProgress={uploadProgress}
              onUpload={async (files, directory) => {
                /* v8 ignore next -- explorer upload controls are disabled for these guarded states. */
                if (projectReadOnly || inFlight.current || busy || !(await save())) return;
                /* v8 ignore next -- protects the microtask-sized race after awaiting save. */
                if (inFlight.current) return;
                inFlight.current = true;
                setBusy(true);
                try {
                  const result = await uploadExplorerFiles({
                    files,
                    directory,
                    projectId,
                    branch,
                    reload: load,
                    onProgress: setUploadProgress,
                    onConflict: uploadConflict.ask,
                  });
                  if (result.uploaded.length) {
                    setRevealDirectory(directory);
                  }
                  setNotice(
                    result.uploaded.length ? `Загружено файлов: ${result.uploaded.length}` : "",
                  );
                  setError(result.errors.join(". "));
                } catch (cause) {
                  setNotice(
                    cause instanceof Error ? cause.message : "Не удалось обновить список файлов",
                  );
                } finally {
                  inFlight.current = false;
                  setBusy(false);
                  setUploadProgress("");
                }
              }}
              onOpen={(path) => void openFile(path)}
              onCreate={(kind, directory) => {
                setCreateDirectory(directory);
                setDialog(kind);
              }}
              onMedia={async () => {
                if (await save()) {
                  setReplaceAttachment(undefined);
                  setMediaMode(MediaInsertionMode.Library);
                  setDialog("media");
                }
              }}
            />
            {state.config.templates.length ? (
              <button
                type="button"
                disabled={readOnly}
                onClick={() => {
                  setPlan(null);
                  setDialog("template");
                }}
              >
                Создать по шаблону
              </button>
            ) : null}
          </div>
          <section
            id="wb-sidebar-search"
            className="wb-sidebar-search"
            aria-label="Поиск по проекту"
            hidden={search.panel !== WorkbenchSidebar.Search}
          >
            <QuickOpen
              key={`${initial.ownerId ?? ""}:${projectId}:${branch}`}
              paths={explorerPaths}
              files={searchableFiles}
              searchState={search}
              onSearchChange={updateSearch}
              selectedPath={selected}
              revision={`${state.sha}:${state.revision}`}
              active={search.panel === WorkbenchSidebar.Search}
              inputRef={searchInput}
              onSearchContent={async (query, signal, options = defaultFileSearchOptions) => {
                const response = await fetch(
                  `${endpoint}?${new URLSearchParams({ branch, search: query, matchCase: String(options.matchCase), wholeWord: String(options.wholeWord) })}`,
                  { signal },
                );
                const result = await response.json();
                if (!response.ok) throw new Error(result.error);
                return result.results ?? [];
              }}
              onOpen={async (path, line) => {
                if (await openFile(path)) {
                  if (line) setJump({ line, token: Date.now() });
                  setFocusSearchResult(true);
                }
              }}
            />
          </section>
        </aside>
        <hr
          className="wb-resizer"
          aria-label="Ширина проводника"
          aria-orientation="vertical"
          aria-valuemin={200}
          aria-valuemax={600}
          aria-valuenow={explorerWidth}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const width = Math.max(
              200,
              Math.min(600, explorerWidth + (event.key === "ArrowRight" ? 20 : -20)),
            );
            setExplorerWidth(width);
            try {
              localStorage.setItem("pushdocs:explorer-width", String(width));
            } catch {}
          }}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const left = event.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;
            const width = Math.max(200, Math.min(600, event.clientX - left));
            setExplorerWidth(width);
            try {
              localStorage.setItem("pushdocs:explorer-width", String(width));
            } catch {}
          }}
          onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
        />
        <section className={`wb-editor${commentsOpen && selected ? " wb-editor--discussing" : ""}`}>
          <div className="wb-document">
            <DocumentTabs
              tabs={tabs}
              selected={selected}
              statuses={fileStatuses}
              onOpen={(path) => void openFile(path)}
              onClose={(path) => void closeFile(path)}
              onReorder={setTabs}
            >
              <details className="wb-disclosure wb-tabs-menu">
                <summary aria-label="Действия с вкладками">
                  <MoreHorizontal size={16} />
                </summary>
                <div className="wb-popover">
                  <button
                    type="button"
                    disabled={tabs.length < 2}
                    onClick={() => {
                      setClosedTabs((current) =>
                        [...current, ...tabs.filter((path) => path !== selected)].slice(-20),
                      );
                      setTabs(selected ? [selected] : []);
                    }}
                  >
                    Закрыть остальные вкладки
                  </button>
                  <button
                    type="button"
                    disabled={!closedTabs.length}
                    onClick={async () => {
                      const path = closedTabs.at(-1);
                      if (path && (await openFile(path)))
                        setClosedTabs((current) => current.slice(0, -1));
                    }}
                  >
                    Вернуть закрытую вкладку
                  </button>
                </div>
              </details>
            </DocumentTabs>
            {selected ? (
              <>
                <div className="wb-filebar">
                  <div className="wb-document-heading">
                    <code title={selected}>{selected.split("/").join(" / ")}</code>
                  </div>
                  {active ? (
                    <div className="wb-save-info">
                      <span
                        aria-live="polite"
                        title="Черновик сохраняется в PushDocs. Для отправки в Git откройте «Изменения»."
                      >
                        {!busy && !dirty && !needsMerge ? <Check size={14} /> : null}
                        {collaborative && sharedReadyPath !== selected
                          ? "Подключаем редактор…"
                          : state.role === "reader" || saveFailure === "permission"
                            ? "Только чтение"
                            : needsMerge
                              ? "Автосохранение остановлено"
                              : saving
                                ? "Сохраняем…"
                                : dirty
                                  ? "Есть изменения"
                                  : "Черновик сохранён"}
                      </span>
                    </div>
                  ) : null}
                </div>
                <div className="wb-toolbar" hidden={!active}>
                  <div role="tablist" aria-label="Режим документа">
                    {(
                      [
                        ["source", "Файл"],
                        ["metadata", "Свойства"],
                        ["preview", "Просмотр"],
                        ["diff", "Изменения"],
                      ] as const
                    )
                      .filter(
                        ([value]) =>
                          (isArticle || value === "source" || value === "diff") &&
                          (metadataTabEnabled || value !== "metadata"),
                      )
                      .map(([value, label]) => (
                        <button
                          type="button"
                          key={value}
                          aria-selected={mode === value}
                          role="tab"
                          onClick={() => {
                            setJump(undefined);
                            setMode(value);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                  </div>
                  <div className="wb-document-actions">
                    {isArticle ? (
                      <button
                        type="button"
                        aria-pressed={mode === "split"}
                        aria-label="Файл и просмотр рядом"
                        title="Файл и просмотр рядом"
                        onClick={() => setMode(mode === "split" ? "source" : "split")}
                      >
                        <Columns2 size={16} />
                      </button>
                    ) : null}
                    <FileCommentsButton
                      open={commentsOpen}
                      unreadCount={fileComments.unreadCount}
                      onToggle={() => setCommentsOpen(!commentsOpen)}
                    />
                    <details className="wb-disclosure wb-document-menu">
                      <summary aria-label="Действия с документом" title="Действия с документом">
                        <MoreHorizontal size={18} />
                      </summary>
                      <div className="wb-popover">
                        <button type="button" disabled={readOnly} onClick={() => setDialog("move")}>
                          Перенести
                        </button>
                        <button
                          className="wb-danger"
                          type="button"
                          disabled={readOnly || !!fileActionReason("delete", selected)}
                          title={fileActionReason("delete", selected) || undefined}
                          onClick={() => void prepareDelete(selected)}
                          aria-label="Удалить документ"
                        >
                          <Trash2 size={15} /> Удалить документ
                        </button>
                      </div>
                    </details>
                  </div>
                </div>
                {(mode === "source" || mode === "split") &&
                isArticle &&
                active?.status !== "delete" ? (
                  <div className="wb-format" role="toolbar" aria-label="Форматирование документа">
                    <button
                      type="button"
                      title="Заголовок"
                      aria-label="Заголовок"
                      disabled={readOnly}
                      onClick={() => insert("\n## Заголовок\n")}
                    >
                      <Heading2 size={17} />
                    </button>
                    <button
                      type="button"
                      title="Жирный"
                      aria-label="Жирный"
                      disabled={readOnly}
                      onClick={() => insert("**", "**")}
                    >
                      <Bold size={17} />
                    </button>
                    <button
                      type="button"
                      title="Таблица"
                      aria-label="Таблица"
                      disabled={readOnly}
                      onClick={() =>
                        insert("\n| Колонка | Колонка |\n| --- | --- |\n| Значение | Значение |\n")
                      }
                    >
                      <Table2 size={17} />
                    </button>
                    <button
                      type="button"
                      disabled={readOnly}
                      onClick={() => insert("\n:::tip Важно\nТекст\n:::\n")}
                    >
                      Примечание
                    </button>
                    <span className="wb-format-separator" />
                    {components.length ? (
                      <ComponentInsertMenu
                        components={components}
                        readOnly={readOnly || busy}
                        onInsert={async (snippet, name) => {
                          const component = state.config.media.components[name];
                          if (component && !/^\s*import\s/m.test(snippet)) {
                            if (await save()) {
                              setReplaceAttachment(undefined);
                              setMediaComponentName(name);
                              setMediaMode(
                                component.storage === "video"
                                  ? MediaInsertionMode.Video
                                  : MediaInsertionMode.Images,
                              );
                              setDialog("media");
                            }
                          } else insert(`\n${snippet}\n`);
                        }}
                      />
                    ) : null}
                    <button
                      type="button"
                      disabled={readOnly || busy}
                      onClick={async () => {
                        if (await save()) {
                          setReplaceAttachment(undefined);
                          setMediaMode(MediaInsertionMode.Markdown);
                          setDialog("media");
                        }
                      }}
                    >
                      <Paperclip size={15} /> Вставить вложение
                    </button>
                  </div>
                ) : null}
                {readOnlyReason ? (
                  <div className="wb-readonly-note" role="status">
                    {readOnlyReason}
                  </div>
                ) : null}
                <div className={`wb-document-body${mode === "split" ? " wb-split-view" : ""}`}>
                  {active?.status === "delete" ? (
                    <>
                      <div className="wb-notice">
                        Документ будет удалён при отправке.
                        <button
                          type="button"
                          disabled={gitBusy}
                          onClick={() =>
                            void mutate(
                              { action: "files", files: [{ path: selected, revert: true }] },
                              selected,
                            )
                          }
                        >
                          Отменить удаление
                        </button>
                      </div>
                      {mode === "diff" && (
                        <DiffViewer
                          path={selected}
                          key={selected}
                          before={active.baseContent}
                          after=""
                        />
                      )}
                    </>
                  ) : !active && branchStatuses[selected] === "delete" ? (
                    <div className="wb-notice">Файл удалён в этой ветке.</div>
                  ) : !active && (uploaded || remoteFiles[selected] === null) ? (
                    <div className="wb-binary-preview">
                      {/\.(png|jpe?g|gif|webp|avif)$/i.test(selected) ? (
                        // biome-ignore lint/performance/noImgElement: Authenticated repository images must use the user's session directly.
                        <img
                          alt={selected.split("/").at(-1)}
                          src={`/api/projects/${projectId}/assets?${new URLSearchParams({ branch, path: selected, revision: String(state.revision) })}`}
                        />
                      ) : /\.mp4$/i.test(selected) ? (
                        <AssetVideo
                          key={`${projectId}:${branch}:${selected}:${state.revision}`}
                          name={selected.split("/").at(-1) ?? selected}
                          src={`/api/projects/${projectId}/assets?${new URLSearchParams({ branch, path: selected, revision: String(state.revision) })}`}
                        />
                      ) : (
                        <ExplorerFileIcon path={selected} />
                      )}
                      <div className="wb-actions wb-binary-actions">
                        <button
                          type="button"
                          disabled={busy || !!fileActionReason("replace", selected)}
                          title={fileActionReason("replace", selected) || undefined}
                          onClick={() => {
                            setReplaceAttachment(selected);
                            setMediaMode(MediaInsertionMode.Library);
                            setDialog("media");
                          }}
                        >
                          Заменить файл
                        </button>
                        <a
                          href={
                            state.repositoryPaths.includes(selected) && !uploaded
                              ? `${endpoint}?${new URLSearchParams({ branch, path: selected, download: "1" })}`
                              : `/api/projects/${projectId}/assets?${new URLSearchParams({ branch, path: selected })}`
                          }
                          download
                        >
                          Скачать файл
                        </a>
                        {attachmentUrl ? (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(attachmentUrl);
                                setNotice("Ссылка скопирована");
                              } catch {
                                setNotice(attachmentUrl);
                              }
                            }}
                          >
                            Копировать ссылку
                          </button>
                        ) : null}
                        <button
                          className="wb-danger-button"
                          type="button"
                          disabled={busy || !!fileActionReason("delete", selected)}
                          title={fileActionReason("delete", selected) || undefined}
                          onClick={() => void prepareDelete(selected)}
                        >
                          <Trash2 aria-hidden size={15} /> Удалить файл
                        </button>
                      </div>
                    </div>
                  ) : mode === "source" || mode === "split" ? (
                    <>
                      <SourceEditor
                        path={selected}
                        repositoryPaths={completionPaths}
                        locale={active?.locale}
                        defaultLocale={state.config.defaultLocale}
                        media={state.config.media}
                        key={selected}
                        storageKey={`pushdocs:position:${projectId}:${branch}:${selected}`}
                        jump={jump}
                        inputRef={textArea}
                        value={text}
                        readOnly={readOnly}
                        onChange={editText}
                        onUndo={collaborative ? () => shared.current?.undo() : undefined}
                        onRedo={collaborative ? () => shared.current?.redo() : undefined}
                        onSave={() => {
                          void save();
                        }}
                        onIndent={() => insert("  ")}
                      />
                      {mode === "split" ? (
                        <DocumentPreview
                          source={text}
                          projectId={projectId}
                          branch={branch}
                          path={selected}
                          repositoryPaths={completionPaths}
                          locale={active?.locale ?? state.config.defaultLocale}
                          defaultLocale={state.config.defaultLocale}
                          media={state.config.media}
                          onErrorLine={(line) => {
                            setMode("source");
                            setJump({ line, token: Date.now() });
                          }}
                        />
                      ) : null}
                    </>
                  ) : mode === "metadata" ? (
                    <MetadataEditor
                      value={text}
                      fields={state.config.metadata}
                      path={selected}
                      readOnly={readOnly || !/\.mdx?$/i.test(selected)}
                      onChange={editText}
                    />
                  ) : mode === "preview" ? (
                    <DocumentPreview
                      onErrorLine={(line) => {
                        setMode("source");
                        setJump({ line, token: Date.now() });
                      }}
                      source={text}
                      projectId={projectId}
                      branch={branch}
                      path={selected}
                      repositoryPaths={completionPaths}
                      locale={active?.locale ?? state.config.defaultLocale}
                      defaultLocale={state.config.defaultLocale}
                      media={state.config.media}
                    />
                  ) : (
                    <DiffViewer
                      path={selected}
                      key={selected}
                      before={
                        (needsMerge ? active?.content : active?.baseContent) ??
                        remoteFiles[selected] ??
                        ""
                      }
                      after={text}
                      beforeLabel={needsMerge ? "Текущая версия PushDocs" : "Исходный файл"}
                    />
                  )}
                </div>
                <details className="wb-replace" hidden={!active || active.status === "delete"}>
                  <summary>Найти и заменить в документе</summary>
                  <div>
                    <input
                      aria-label="Найти текст"
                      placeholder="Найти текст"
                      value={replace}
                      onChange={(event) => setReplace(event.target.value)}
                    />
                    <input
                      aria-label="Заменить на"
                      placeholder="Заменить на"
                      value={replacement}
                      onChange={(event) => setReplacement(event.target.value)}
                    />
                    <button
                      type="button"
                      disabled={
                        readOnly ||
                        !replacementPlan.count ||
                        replacementPlan.before === replacementPlan.after
                      }
                      onClick={() => setDialog("replace")}
                    >
                      Просмотреть замены
                    </button>
                  </div>
                  {replace ? (
                    <small role="status">Совпадений: {replacementPlan.count}</small>
                  ) : null}
                </details>
              </>
            ) : (
              <div className="wb-empty">
                <h2>Выберите или создайте документ</h2>
              </div>
            )}
          </div>
          {selected ? (
            <aside
              id="wb-comment-panel"
              className="wb-comment-panel"
              aria-label="Обсуждение документа"
              hidden={!commentsOpen}
            >
              <button
                className="wb-comment-close"
                type="button"
                aria-label="Закрыть комментарии"
                onClick={() => setCommentsOpen(false)}
              >
                <X size={16} />
              </button>
              <FileComments
                key={selected}
                projectId={projectId}
                branch={branch}
                path={selected}
                active={commentsOpen}
                state={fileComments}
              />
            </aside>
          ) : null}
        </section>
      </div>
      {uploadConflict.panel}
      {dialog ? (
        <div className="wb-modal-backdrop">
          <section
            className={`wb-modal${dialog === "media" ? " wb-media-modal" : dialog === "replace" ? " wb-replacement-modal" : ""}`}
            ref={modal}
            role="dialog"
            aria-modal="true"
            aria-label={dialog === "replace" ? "Предпросмотр замены" : "Операция с проектом"}
          >
            <header>
              <h2>
                {
                  {
                    replace: "Предпросмотр замены",
                    new: "Новый файл",
                    folder: "Новая папка",
                    branch: "Новая ветка",
                    move: "Переместить файл",
                    rename: "Переименовать файл",
                    delete: active ? "Удалить документ" : "Удалить файл",
                    deleteResult: "Файл отмечен для удаления",
                    media: mediaComponent
                      ? `Вставить ${mediaComponentName}`
                      : mediaMode === MediaInsertionMode.Markdown
                        ? "Вставить вложение"
                        : "Вложения",
                    template: "Создать по шаблону",
                  }[dialog]
                }
              </h2>
              <button
                type="button"
                className="wb-modal-close"
                aria-label="Закрыть"
                disabled={mediaBusy || (dialog === "branch" && busy)}
                onClick={() => setDialog(null)}
              >
                <X aria-hidden size={18} />
              </button>
            </header>
            {dialog === "deleteResult" ? (
              <div className="wb-operation-result">
                <p>
                  Файл <code>{deleteResultPath}</code> добавлен в изменения ветки. До отправки в Git
                  удаление можно отменить.
                </p>
                <button className="wb-primary" type="button" onClick={() => setDialog(null)}>
                  Готово
                </button>
              </div>
            ) : dialog === "replace" ? (
              <ReplacePreview
                path={selected}
                key={selected}
                source={text}
                find={replace}
                replacement={replacement}
                readOnly={readOnly}
                onCancel={() => setDialog(null)}
                onApply={(before, after) => {
                  if (readOnly || latest.current !== before) return;
                  editText(after);
                  setMode("source");
                  setDialog(null);
                }}
              />
            ) : dialog === "media" ? (
              <MediaLibrary
                projectId={projectId}
                branch={branch}
                document={article}
                onBusyChange={setMediaBusy}
                replacePath={replaceAttachment}
                initialQuery={replaceAttachment?.split("/").at(-1)}
                key={`${mediaMode}:${mediaComponentName ?? ""}`}
                insertionMode={replaceAttachment ? MediaInsertionMode.Library : mediaMode}
                onChanged={async (path) => {
                  const next = await load();
                  if (
                    !path &&
                    selected &&
                    !next.repositoryPaths.includes(selected) &&
                    !next.files.some((file) => file.path === selected) &&
                    !next.uploads?.some((file) => file.path === selected)
                  ) {
                    await closeFile(selected, { deleted: true });
                  }
                  if (path) setRevealDirectory(path.slice(0, path.lastIndexOf("/")));
                }}
                onInsert={
                  !readOnly && /\.mdx?$/i.test(selected)
                    ? (url, path) => {
                        void load()
                          .then(() => insertAttachments([{ path, url }]))
                          .catch((cause) => setError(String(cause)));
                      }
                    : undefined
                }
                onUploadComplete={insertAttachments}
              />
            ) : (
              <form onSubmit={submitDialog}>
                {dialog === "template" ? (
                  <label>
                    Заголовок
                    <input name="title" required={dialog === "template"} />
                  </label>
                ) : null}
                {dialog === "new" ||
                dialog === "folder" ||
                dialog === "branch" ||
                dialog === "move" ||
                dialog === "rename" ? (
                  <label>
                    {dialog === "branch"
                      ? "Имя ветки"
                      : dialog === "folder"
                        ? "Путь папки"
                        : dialog === "rename"
                          ? "Имя файла"
                          : "Путь файла"}
                    <input
                      key={dialog}
                      name="path"
                      required
                      disabled={dialog === "branch" && (busy || branchOperation !== undefined)}
                      value={dialog === "branch" ? branchName : undefined}
                      onChange={
                        dialog === "branch"
                          ? (event) => setBranchName(event.target.value)
                          : undefined
                      }
                      defaultValue={
                        dialog === "branch"
                          ? undefined
                          : dialog === "new" || dialog === "folder"
                            ? `${createDirectory ? `${createDirectory}/` : ""}${dialog === "new" ? "new-file.mdx" : "new-folder"}`
                            : dialog === "rename"
                              ? selected.split("/").at(-1)
                              : dialog === "move"
                                ? selected
                                : undefined
                      }
                    />
                  </label>
                ) : null}
                {dialog === "folder" ? (
                  <small>Пустая папка сохраняется с файлом .gitkeep.</small>
                ) : null}
                {dialog === "delete" ? (
                  <>
                    <p>
                      {selectedInRepository
                        ? `Файл ${selected} будет помечен для удаления. До отправки в Git удаление можно отменить.`
                        : `Файл ${selected} будет удалён.`}
                    </p>
                    {isMediaFile(selected) ? (
                      deleteCheck === "loading" ? (
                        <p role="status">Проверяем ссылки на файл…</p>
                      ) : deleteCheck === "error" ? (
                        <div role="alert">
                          Не удалось проверить ссылки.{" "}
                          <button type="button" onClick={() => void prepareDelete(selected)}>
                            Повторить проверку
                          </button>
                        </div>
                      ) : (
                        <AssetUsages paths={deleteUsages} />
                      )
                    ) : null}
                  </>
                ) : null}
                {dialog === "move" || dialog === "rename" ? (
                  <p>
                    Перенос добавит новый путь и удалит прежний одним коммитом. Проверьте ссылки на
                    старый путь через поиск.
                  </p>
                ) : null}
                {dialog === "template" ? (
                  <>
                    <div className="form-field">
                      <label htmlFor="new-document-template">Шаблон</label>
                      <Select
                        defaultValue={state.config.templates[0]?.id}
                        id="new-document-template"
                        label="Шаблон"
                        name="template"
                        options={state.config.templates.map((item) => ({
                          label: item.label,
                          value: item.id,
                        }))}
                      />
                    </div>
                    <label>
                      Имя в URL
                      <input name="slug" required />
                    </label>
                  </>
                ) : null}
                {dialog === "template" ? (
                  <label>
                    Язык
                    <input name="locale" defaultValue={state.config.defaultLocale} required />
                  </label>
                ) : null}
                {dialog === "branch" && branchError ? (
                  <div className="wb-alert" role="alert">
                    {branchImportName && !branchStatusFailure && !branchReady ? (
                      <div className="wb-alert-copy">
                        <span>
                          Ветка {branchImportName} уже создана. Не удалось загрузить файлы.
                          Повторите загрузку в этом окне.
                        </span>
                        <details className="wb-alert-details">
                          <summary>Подробнее</summary>
                          <p>{branchError}</p>
                        </details>
                      </div>
                    ) : (
                      branchError
                    )}
                  </div>
                ) : null}
                {dialog === "branch" && !busy && !branchReady && notice ? (
                  <p role="status">{notice}</p>
                ) : null}
                {dialog === "branch" && (busy || branchReady) ? (
                  <div className="wb-branch-progress" role="status" aria-live="polite">
                    <strong>{notice}</strong>
                    {branchStage === BranchCreationStage.ImportingDocuments && branchCounts ? (
                      <span>
                        {branchCounts.completed} из {branchCounts.total} файлов загружено
                      </span>
                    ) : null}
                    <ol aria-label="Этапы создания ветки">
                      {[
                        [BranchCreationStage.CheckingSource, "Проверка исходной ветки"],
                        [BranchCreationStage.CreatingBranch, "Создание ветки в Git"],
                        [BranchCreationStage.ImportingDocuments, "Загрузка файлов"],
                      ].map(([stage, label], index, stages) => {
                        const activeIndex = branchReady
                          ? stages.length
                          : stages.findIndex(([key]) => key === branchStage);
                        return (
                          <li
                            key={stage}
                            data-state={
                              index < activeIndex
                                ? "done"
                                : index === activeIndex
                                  ? "active"
                                  : "waiting"
                            }
                            aria-current={index === activeIndex ? "step" : undefined}
                          >
                            {label}
                          </li>
                        );
                      })}
                    </ol>
                    <small>
                      {branchReady
                        ? "Перейдите в готовую ветку, когда будете готовы."
                        : "После подготовки документов откроем новую ветку автоматически."}
                    </small>
                  </div>
                ) : null}
                {dialog === "branch" &&
                (branchImportName || branchReady) &&
                !branchStatusFailure &&
                !busy ? (
                  <button
                    className="pd-button pd-button--secondary"
                    type="button"
                    onClick={() => {
                      if (branchOperation)
                        branchCreationSessions.forget(branchScope, branchOperation.jobId);
                      setBranchOperation(undefined);
                      setBranchReady(false);
                      setBranchImportName(null);
                      setBranchName(defaultBranchCreationName);
                      setBranchError("");
                      setBranchStage(null);
                      setBranchCounts(null);
                      setNotice(
                        `Ветка ${branchOperation?.name ?? branchImportName} остаётся в Git. Можно создать другую.`,
                      );
                    }}
                  >
                    {branchCreationRecoveryLabels.another}
                  </button>
                ) : null}
                <button
                  className={dialog === "delete" ? "wb-danger-button" : "wb-primary"}
                  type="submit"
                  disabled={
                    busy ||
                    (dialog === "delete" &&
                      (deleteCheck !== "ready" || !!fileActionReason("delete", selected)))
                  }
                >
                  {busy
                    ? dialog === "branch"
                      ? branchStatusFailure === BranchCreationStatusFailure.NotFound
                        ? branchCreationRecoveryLabels.checking
                        : branchImportName
                          ? "Загружаем файлы…"
                          : "Создаём ветку…"
                      : "Выполняем…"
                    : dialog === "delete"
                      ? "Подтвердить удаление"
                      : dialog === "template"
                        ? "Показать план файлов"
                        : dialog === "new"
                          ? "Создать файл"
                          : dialog === "folder"
                            ? "Создать папку"
                            : dialog === "branch"
                              ? branchReady
                                ? "Перейти в ветку"
                                : branchStatusFailure === BranchCreationStatusFailure.NotFound
                                  ? branchCreationRecoveryLabels.check
                                  : branchStatusFailure || (branchOperation && !branchImportName)
                                    ? "Проверить статус"
                                    : branchImportName
                                      ? "Повторить загрузку"
                                      : "Создать и перейти"
                              : "Применить"}
                </button>
              </form>
            )}
            {plan ? (
              <div className="wb-plan">
                <h3>План изменений файлов</h3>
                {plan.map((file) => (
                  <details key={file.path}>
                    <summary>{file.path}</summary>
                    <pre>{file.content}</pre>
                  </details>
                ))}
                <button
                  type="button"
                  className="wb-primary"
                  disabled={busy}
                  onClick={() => void mutate({ ...templateInput, apply: true }, plan[0]?.path)}
                >
                  Применить весь план
                </button>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
    </div>
  );
}
