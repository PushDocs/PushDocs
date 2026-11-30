// @vitest-environment jsdom

import { parseProjectConfig } from "@pushdocs/content";
import { BranchCreationStatusFailure } from "@pushdocs/contracts";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BranchCreationOperationKind, branchCreationSessions } from "./branch-creation-session";
import { draftKey, readDraft, writeDraft } from "./draft-storage";
import { gitOperationStore } from "./git-operation-store";
import { Workbench, type WorkbenchState } from "./workbench";

const mocks = vi.hoisted(() => ({
  backgroundSync: vi.fn(),
  branchStatus: vi.fn(),
  branchFreshness: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  comments: vi.fn(),
  freshness: vi.fn(),
}));
vi.mock("./use-branch-freshness", () => ({ useBranchFreshness: mocks.freshness }));
vi.mock("./use-file-comments", () => ({ useFileComments: mocks.comments }));
vi.mock("@/app/actions", () => ({
  branchCreationStatusAction: mocks.branchStatus,
  startBackgroundBranchSyncAction: mocks.backgroundSync,
  startGitOperationAction: mocks.start,
  gitOperationStatusAction: mocks.status,
}));
vi.mock("next/navigation", () => ({ useRouter: () => mocks }));
vi.mock("next/link", () => ({ default: (props: Record<string, unknown>) => <a {...props} /> }));
vi.mock("@pushdocs/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pushdocs/ui")>();
  return {
    ...actual,
    SearchableSelect: ({
      label,
      onValueChange,
      options,
      searchLabel,
      value,
    }: {
      label: string;
      onValueChange?: (value: string) => void;
      options: Array<{ label: string; value: string }>;
      searchLabel: string;
      value?: string;
    }) => {
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState("");
      return (
        <div>
          <button
            aria-expanded={open}
            aria-label={label}
            role="combobox"
            type="button"
            onClick={() => setOpen((current) => !current)}
          >
            {options.find((option) => option.value === value)?.label}
          </button>
          {open ? (
            <div className="pd-combobox-popup" role="listbox">
              <input
                aria-label={searchLabel}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              {options
                .filter((option) => option.label.toLowerCase().includes(query.toLowerCase()))
                .map((option) => (
                  <button
                    key={option.value}
                    role="option"
                    type="button"
                    onClick={() => onValueChange?.(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
            </div>
          ) : null}
        </div>
      );
    },
    Select: ({
      defaultValue,
      disabled,
      id,
      label,
      name,
      onValueChange,
      options,
      required,
      value,
    }: {
      defaultValue?: string;
      disabled?: boolean;
      id?: string;
      label: string;
      name?: string;
      onValueChange?: (value: string) => void;
      options: Array<{ label: string; value: string }>;
      required?: boolean;
      value?: string;
    }) => (
      <select
        aria-label={label}
        defaultValue={defaultValue}
        disabled={disabled}
        id={id}
        name={name}
        onChange={(event) => onValueChange?.(event.target.value)}
        required={required}
        value={value}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ),
  };
});
vi.mock("./file-comments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./file-comments")>()),
  FileComments: ({ path }: { path: string }) => <div>Обсуждение {path}</div>,
}));
let state: WorkbenchState;
let requests: Array<Record<string, unknown>>;
beforeEach(() => {
  mocks.freshness.mockImplementation(
    ({ headSha, remoteHeadSha }: { headSha?: string; remoteHeadSha?: string | null }) => ({
      filesCurrent: remoteHeadSha === undefined ? false : headSha === remoteHeadSha,
      includesDefaultBranch: true,
      checking: false,
      refresh: vi.fn(),
    }),
  );
  vi.useFakeTimers();
  mocks.comments.mockReturnValue({ comments: [], unreadCount: 0, error: "", refresh: vi.fn() });
  mocks.start.mockResolvedValue("job");
  mocks.backgroundSync.mockResolvedValue(null);
  mocks.branchFreshness
    .mockReset()
    .mockImplementation(async () => Response.json({ remoteSha: null }));
  mocks.status.mockResolvedValue({ status: "done" });
  mocks.branchStatus.mockImplementation(async (...args: unknown[]) => ({
    job: await mocks.status(...args),
  }));
  branchCreationSessions.clear();
  sessionStorage.clear();
  localStorage.clear();
  requests = [];
  state = {
    files: [
      {
        path: "docs/a.mdx",
        title: "Первый",
        content: "# Первый\n<Widget />",
        baseContent: "# Первый\n<Widget />",
        locale: "ru",
        version: "current",
        status: "clean",
      },
      {
        path: "docs/b.md",
        title: "Второй",
        content: "# Второй",
        baseContent: "# Второй",
        locale: "en",
        version: "current",
        status: "clean",
      },
      {
        path: "sidebars.js",
        title: "Навигация",
        content: "module.exports = {}",
        baseContent: "module.exports = {}",
        locale: "ru",
        version: "current",
        status: "clean",
      },
    ],
    revision: 0,
    status: "open",
    sha: "12345678",
    branches: [{ full_ref: "main" }, { full_ref: "docs/new" }],
    role: "editor",
    repositoryPaths: [],
    config: parseProjectConfig(
      JSON.stringify({
        version: 1,
        media: {
          components: {
            DocMedia: { storage: "images", srcBase: "/{locale}/img" },
            Video: { storage: "video" },
          },
        },
      }),
    ),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, options) => {
      if (String(_url).includes("/branch-freshness?")) return mocks.branchFreshness(_url, options);
      if (String(_url).includes("/media?"))
        return Response.json({
          assets: [{ path: "static/img/photo.jpg", usages: ["docs/a.mdx"] }],
        });
      if (!options?.body) return Response.json(structuredClone(state));
      const input = JSON.parse(options.body);
      requests.push(input);
      if (input.action === "folder") {
        state.files.push({
          ...state.files[0],
          title: "New",
          baseContent: "",
          locale: "ru",
          version: "current",
          path: `${input.path}/.gitkeep`,
          content: "",
          status: "add",
        });
        state.revision++;
      }
      if (input.action === "template" && input.apply) {
        state.files.push({
          ...state.files[0],
          title: "New",
          baseContent: "",
          locale: "ru",
          version: "current",
          path: `docs/${input.values.slug}.md`,
          content: `# ${input.values.title}`,
          status: "add",
        });
        state.revision++;
      }
      if (input.action === "files") {
        expect(input.expectedRevision).toBe(state.revision);
        for (const change of input.files) {
          const file = state.files.find((item) => item.path === change.path);
          if (file) {
            file.content = change.content ?? "";
            file.status = change.content === null ? "delete" : "modify";
          } else state.files.push({ ...state.files[0], ...change, status: "add" });
        }
        state.revision++;
      }
      return Response.json({ saved: true, jobId: "branch-job", name: "docs/new" });
    }),
  );
});
afterEach(() => {
  cleanup();
  gitOperationStore.clear();
  branchCreationSessions.clear();
  vi.useRealTimers();
});
function mount(options: { metadataTabEnabled?: boolean } = {}) {
  return render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={structuredClone(state)}
      components={[
        { name: "Widget", label: "Widget", snippet: '<Widget title="Hi" />' },
        { name: "DocMedia", label: "DocMedia", snippet: '<DocMedia src="example.png" alt="" />' },
        { name: "Video", label: "Video", snippet: '<Video src="" />' },
      ]}
      metadataTabEnabled={options.metadataTabEnabled}
    />,
  );
}
it("replaces conflict resolution with pending changes as soon as the document is edited", async () => {
  mocks.freshness.mockReturnValue({
    filesCurrent: true,
    includesDefaultBranch: false,
    conflictReference: "review",
    refresh: vi.fn(),
  });
  mount();
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Исправить конфликты" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "# Edited before resolving" },
  });
  expect(screen.queryByRole("button", { name: "Исправить конфликты" })).toBeNull();
  await click("Открыть правки");
  expect(state.files[0]?.content).toBe("# Edited before resolving");
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/changes?branch=main");
  expect(mocks.start).not.toHaveBeenCalled();
});

it("opens the requested source line and saves before returning to the same changes context", async () => {
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={structuredClone(state)}
      initialPath="docs/a.mdx"
      initialLine={2}
      returnToChanges={{ path: "docs/a.mdx", line: "2", search: "docs/" }}
    />,
  );
  await act(async () => {});
  const input = screen.getByLabelText("Исходник документа") as HTMLTextAreaElement;
  expect(input.selectionStart).toBe(input.value.indexOf("<Widget"));
  fireEvent.change(input, { target: { value: `${input.value}\nfixed` } });
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: /^Вернуться к изменениям/ }));
  });
  expect(requests[0]).toMatchObject({
    files: [{ path: "docs/a.mdx", content: "# Первый\n<Widget />\nfixed" }],
  });
  expect(mocks.push).toHaveBeenCalledWith(
    "/projects/project/changes?branch=main&path=docs%2Fa.mdx&line=2&search=docs%2F",
  );
});
it("retries a network failure without claiming a revision conflict or losing text", async () => {
  mount();
  await act(async () => {});
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "Offline edit" },
  });
  vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await tick();
  expect(screen.getByRole("alert").textContent).toContain("Нет связи");
  expect(screen.queryByRole("button", { name: "Сохранить итог" })).toBeNull();
  expect(readDraft(draftKey("project", "main", "docs/a.mdx"))?.text).toBe("Offline edit");
  await click("Повторить сохранение");
  expect(state.files[0]?.content).toBe("Offline edit");
  expect(requests[0]).toMatchObject({ expectedRevision: 0 });
  expect(readDraft(draftKey("project", "main", "docs/a.mdx"))).toBeUndefined();
});
it("keeps a local backup when permission to save is revoked", async () => {
  mount();
  await act(async () => {});
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Keep this" } });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Нет прав" }, { status: 403 }));
  await tick();
  expect(screen.getByText(/Нет прав на сохранение/)).toBeTruthy();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  expect(screen.queryByRole("button", { name: "Повторить сохранение" })).toBeNull();
  expect(readDraft(draftKey("project", "main", "docs/a.mdx"))?.text).toBe("Keep this");
});
it("offers unsaved text after remount and only sends it after explicit restoration", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "Recovered edit" },
  });
  cleanup();
  mount();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  await tick();
  expect(requests).toHaveLength(0);
  await click("Восстановить текст");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "Recovered edit");
  await tick();
  expect(state.files[0]?.content).toBe("Recovered edit");
});
it("requires merging a recovered draft if its server base changed, including after another reload", async () => {
  const key = draftKey("project", "main", "docs/a.mdx");
  writeDraft(key, "My old edit", "Earlier base");
  mount();
  await click("Восстановить текст");
  expect(screen.queryByText("Текущая версия PushDocs")).toBeNull();
  await click("Две колонки");
  expect(screen.getByText("Текущая версия PushDocs")).toBeTruthy();
  await tick();
  expect(requests).toHaveLength(0);
  expect(readDraft(key)?.base).toBe("Earlier base");
  cleanup();
  mount();
  await click("Восстановить текст");
  await tick();
  expect(requests).toHaveLength(0);
  await click("Сохранить итог");
  expect(state.files[0]?.content).toBe("My old edit");
});
it("keeps text search results open after navigating and saves the previous file first", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "Save before opening" },
  });
  fireEvent.keyDown(window, { key: "F", ctrlKey: true, shiftKey: true });
  expect(document.activeElement).toBe(screen.getByLabelText("Поиск файлов"));
  fireEvent.change(screen.getByLabelText("Поиск файлов"), { target: { value: "Второй" } });
  await act(async () => {
    fireEvent.keyDown(screen.getByLabelText("Поиск файлов"), { key: "Enter" });
  });
  expect(state.files[0]?.content).toBe("Save before opening");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Второй");
  expect(screen.getByRole("region", { name: "Поиск по проекту" })).toBeTruthy();
  expect(screen.getByLabelText("Поиск файлов")).toHaveProperty("value", "Второй");
  expect(screen.getByRole("list").querySelector('[aria-current="page"]')).toBeTruthy();
});

it("edits multiple search results without repeating the query and refreshes matches while typing", async () => {
  for (const file of state.files.slice(0, 2)) file.content += "\nискомое";
  mount();
  await click("Поиск");
  const input = screen.getByLabelText("Поиск файлов");
  fireEvent.change(input, { target: { value: "искомое" } });
  const list = screen.getByRole("list", { name: "Результаты поиска" });
  expect(within(list).getAllByRole("button")).toHaveLength(2);
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "# Исправлено" },
  });
  expect(within(list).getAllByRole("button")).toHaveLength(1);
  await act(async () => fireEvent.click(within(list).getByRole("button")));
  expect(state.files[0]?.content).toBe("# Исправлено");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Второй\nискомое");
  expect(input).toHaveProperty("value", "искомое");
  expect(within(list).getAllByRole("button")).toHaveLength(1);
  await click("Файлы");
  await click("Поиск");
  expect(input).toHaveProperty("value", "искомое");
  expect(screen.getByRole("button", { name: "По тексту" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(within(list).getAllByRole("button")).toHaveLength(1);
});

it.each([false, true])(
  "searches the current buffer after autosave fails (unloaded articles: %s)",
  async (unloaded) => {
    if (unloaded)
      state.files = state.files.map((file) =>
        file.path === "docs/b.md" ? { ...file, content: "", loaded: false } : file,
      );
    mount();
    await act(async () => {});
    const text = "# Локально\n\nНовая фраза";
    fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: text } });
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await tick();
    expect(screen.getByRole("alert").textContent).toContain("Нет связи");
    expect(state.files[0]?.content).toBe("# Первый\n<Widget />");
    expect(readDraft(draftKey("project", "main", "docs/a.mdx"))?.text).toBe(text);

    await click("Поиск");
    const input = screen.getByLabelText("Поиск файлов");
    fireEvent.change(input, { target: { value: "Новая фраза" } });
    const list = screen.getByRole("list", { name: "Результаты поиска" });
    expect(within(list).getByRole("button").textContent).toContain("docs/a.mdx:3");
    await tick(180);
    expect(within(list).getByRole("button").textContent).toContain("Новая фраза");
    fireEvent.change(input, { target: { value: "Первый" } });
    expect(within(list).queryByRole("button")).toBeNull();
  },
);

it.each(["# Первый\n<Widget />", "Earlier base"])(
  "searches a local backup only after explicit restoration (base: %s)",
  async (base) => {
    writeDraft(
      draftKey("project", "main", "docs/a.mdx"),
      "# Черновик\nВосстановленная фраза",
      base,
    );
    mount();
    await click("Поиск");
    fireEvent.change(screen.getByLabelText("Поиск файлов"), {
      target: { value: "Восстановленная фраза" },
    });
    const list = screen.getByRole("list", { name: "Результаты поиска" });
    expect(within(list).queryByRole("button")).toBeNull();
    await click("Восстановить текст");
    expect(within(list).getByRole("button").textContent).toContain("docs/a.mdx:2");
    expect(within(list).getByRole("button").textContent).toContain("Восстановленная фраза");
    expect(requests).toHaveLength(0);
  },
);

it("keeps the search and current article when saving before navigation fails", async () => {
  mount();
  await click("Поиск");
  fireEvent.change(screen.getByLabelText("Поиск файлов"), { target: { value: "Второй" } });
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "My edit" } });
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
  await act(async () => fireEvent.keyDown(screen.getByLabelText("Поиск файлов"), { key: "Enter" }));
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "My edit");
  expect(screen.getByRole("tab", { name: "a.mdx" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByLabelText("Поиск файлов")).toHaveProperty("value", "Второй");
  expect(screen.getByRole("alert").textContent).toContain("Нет связи");
});
it("shows split preview for articles and only source/diff controls for configuration", async () => {
  mount();
  expect(screen.queryByRole("tab", { name: "Свойства" })).toBeNull();
  await click("Файл и просмотр рядом");
  expect(screen.getByLabelText("Исходник документа")).toBeTruthy();
  expect(screen.getByRole("article").textContent).toContain("Первый");
  await click("sidebars.js");
  expect(screen.queryByRole("tab", { name: "Свойства" })).toBeNull();
  expect(screen.queryByRole("tab", { name: "Просмотр" })).toBeNull();
  expect(screen.queryByRole("toolbar", { name: "Форматирование документа" })).toBeNull();
  expect(screen.getByRole("tab", { name: "Файл" })).toBeTruthy();
});
it("persists explorer width and can close other tabs then reopen the last one", async () => {
  mount();
  fireEvent.keyDown(screen.getByRole("separator", { name: "Ширина проводника" }), {
    key: "ArrowRight",
  });
  expect(localStorage.getItem("pushdocs:explorer-width")).toBe("300");
  await click("b.md");
  fireEvent.click(screen.getByLabelText("Действия с вкладками"));
  await click("Закрыть остальные вкладки");
  expect(screen.queryByRole("tab", { name: "a.mdx" })).toBeNull();
  await click("Вернуть закрытую вкладку");
  expect(screen.getByRole("tab", { name: "a.mdx" }).getAttribute("aria-selected")).toBe("true");
  cleanup();
  mount();
  expect(
    screen.getByRole("separator", { name: "Ширина проводника" }).getAttribute("aria-valuenow"),
  ).toBe("300");
});
it("renames a file in its own directory and stages the move atomically", async () => {
  mount();
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: "a.mdx" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: "Переименовать" }));
  });
  expect(screen.getByLabelText("Имя файла")).toHaveProperty("value", "a.mdx");
  fireEvent.change(screen.getByLabelText("Имя файла"), { target: { value: "renamed.mdx" } });
  await click("Применить");
  expect(requests[0]).toMatchObject({
    files: [
      { path: "docs/a.mdx", content: null },
      { path: "docs/renamed.mdx", content: "# Первый\n<Widget />", createOnly: true },
    ],
  });
  expect(screen.getByRole("tab", { name: "renamed.mdx" })).toBeTruthy();
});
it("restores open documents independently for each project branch", async () => {
  mount();
  await click("b.md");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Второй");
  cleanup();
  mount();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Второй");
  expect(screen.getByRole("tab", { name: "a.mdx" })).toBeTruthy();
  cleanup();
  render(<Workbench projectId="project" projectName="Docs" branch="docs/new" initial={state} />);
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "# Первый\n<Widget />",
  );
});
it("persists reordered tabs without saving or changing the active document", async () => {
  mount();
  await click("b.md");
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "Unsaved second file" },
  });
  const a = screen.getByRole("tab", { name: "a.mdx" });
  const b = screen.getByRole("tab", { name: "b.md" });
  const dataTransfer = { effectAllowed: "", setData: vi.fn(), setDragImage: vi.fn() };
  fireEvent.dragStart(b, { dataTransfer });
  fireEvent.drop(a, { dataTransfer });
  expect(
    screen.getByRole("tablist", { name: "Открытые документы" }).querySelectorAll('[role="tab"]')[0]
      ?.textContent,
  ).toContain("b.md");
  expect(b.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "Unsaved second file",
  );
  expect(requests).toHaveLength(0);
  cleanup();
  mount();
  expect(
    screen.getByRole("tablist", { name: "Открытые документы" }).querySelectorAll('[role="tab"]')[0]
      ?.textContent,
  ).toContain("b.md");
  expect(screen.getByRole("tab", { name: "b.md" }).getAttribute("aria-selected")).toBe("true");
});
it("keeps branch controls out of the document header", () => {
  mount();
  expect(screen.queryByRole("combobox", { name: "Текущая ветка" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Новая ветка" })).toBeNull();
});
it("refreshes Git data in the background and offers an explicit refresh in the editor", async () => {
  mocks.backgroundSync.mockResolvedValueOnce("background-job");
  mount();
  await act(async () => {});
  expect(mocks.backgroundSync).toHaveBeenCalledWith({ projectId: "project", branch: "main" });
  expect(mocks.status).toHaveBeenCalledWith("project", "background-job");
  expect(screen.getByRole("button", { name: "Обновить файлы" })).toBeTruthy();
});
it("closes tabs after saving", async () => {
  mount();
  await click("b.md");
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "# Edited" } });
  await click("Закрыть docs/b.md");
  expect(requests[0]).toMatchObject({ files: [{ path: "docs/b.md", content: "# Edited" }] });
  expect(screen.queryByRole("tab", { name: "b.md" })).toBeNull();
  expect(screen.getByRole("tab", { name: "a.mdx" }).getAttribute("aria-selected")).toBe("true");
  await click("Закрыть docs/a.mdx");
  expect(screen.queryByLabelText("Исходник документа")).toBeNull();
});
it("saves metadata edits through the same optimistic draft operation", async () => {
  state.files[0] = {
    ...state.files[0],
    content: "---\r\ntitle: Old # keep\r\n---\r\n<Widget />",
  } as WorkbenchState["files"][number];
  mount({ metadataTabEnabled: true });
  fireEvent.click(screen.getByRole("tab", { name: "Свойства" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Название страницы" }), {
    target: { value: "New" },
  });
  await tick();
  expect(requests[0]).toMatchObject({
    files: [{ path: "docs/a.mdx", content: '---\r\ntitle: "New" # keep\r\n---\r\n<Widget />' }],
  });
});
it("closes a background tab without switching the document and keeps an unsaved tab on failure", async () => {
  mount();
  await click("b.md");
  await click("Закрыть docs/a.mdx");
  expect(screen.getByRole("tab", { name: "b.md" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Unsaved" } });
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
  await click("Закрыть docs/b.md");
  expect(screen.getByRole("tab", { name: "b.md" })).toBeTruthy();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "Unsaved");
});
it("keeps untouched CRLF endings when editing through a browser textarea", async () => {
  const original = '# Original\r\n\r\n<Widget title="Exact" />\r\n&#x20;\r\n';
  state.files[0] = {
    ...state.files[0],
    content: original,
    baseContent: original,
  } as WorkbenchState["files"][number];
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: original.replace(/\r\n/g, "\n").replace("Original", "Changed") },
  });
  await tick();
  expect(requests[0]).toMatchObject({
    files: [{ path: "docs/a.mdx", content: original.replace("Original", "Changed") }],
  });
});
async function click(name: string) {
  await act(async () => {
    if (name === "Новая ветка") {
      window.dispatchEvent(
        new CustomEvent("pushdocs:branch-create", {
          cancelable: true,
          detail: { projectId: "project" },
        }),
      );
      return;
    }
    fireEvent.click(
      screen.queryByRole("button", { name }) ??
        screen.queryByRole("menuitem", { name }) ??
        screen.getByRole("treeitem", { name }),
    );
  });
}
async function tick(ms = 1200) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it.each(["md", "mdx"])(
  "inserts components into .%s without renaming the document",
  async (extension) => {
    const first = state.files[0];
    if (!first) throw new Error("Missing fixture");
    const path = `docs/a.${extension}`;
    Object.assign(first, { path, content: "# Original\r\nBody\r\n" });
    mount();
    const input = screen.getByLabelText("Исходник документа") as HTMLTextAreaElement;
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.click(screen.getByText("Компонент").closest("summary") as HTMLElement);
    expect(screen.getByRole("menuitem", { name: "Widget" })).toHaveProperty("disabled", false);
    await click("Widget");
    await tick();
    expect(requests).toEqual([
      expect.objectContaining({
        action: "files",
        files: [{ path, content: '# Original\r\nBody\r\n\r\n<Widget title="Hi" />\r\n' }],
      }),
    ]);
    expect(screen.getByRole("tab", { name: `a.${extension}` }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.queryByText("Преобразовать в .mdx")).toBeNull();
  },
);

it("opens an imported component registry as read-only", () => {
  const first = state.files[0];
  if (!first) throw new Error("Missing fixture");
  state.files = [
    {
      ...first,
      path: "src/theme/MDXComponents/index.tsx",
      content: "export default { DocMedia };",
    },
  ];
  mount();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
});

it("keeps MDX bytes on open and exposes technical files without filters", async () => {
  mount();
  await tick();
  expect(requests).toHaveLength(0);
  expect((screen.getByLabelText("Исходник документа") as HTMLTextAreaElement).value).toBe(
    state.files[0]?.content,
  );
  expect(screen.getByRole("treeitem", { name: "sidebars.js" })).toBeTruthy();
  expect(screen.queryByText("Фильтры документов")).toBeNull();
  expect(screen.queryByLabelText("Служебные файлы")).toBeNull();
});

it("loads the selected file body on demand without reloading the whole workbench", async () => {
  if (!state.files[1]) throw new Error("Missing fixture");
  state.files[1] = { ...state.files[1], content: "", baseContent: "", loaded: false };
  state.repositoryPaths.push("src/bad.ts");
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("path=docs%2Fb.md"))
      return Response.json({
        content: "# Loaded on demand",
        file: {
          ...state.files[1],
          content: "# Loaded on demand",
          baseContent: "# Loaded on demand",
          loaded: true,
        },
      });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  mount();
  await click("b.md");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Loaded on demand");
  expect(
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/workbench?")),
  ).toHaveLength(1);
});

it("autosaves once with optimistic revision and preserves component source", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "# Изменён\n<Widget />" },
  });
  await tick();
  await tick();
  expect(requests).toHaveLength(1);
  expect(state.files[0]?.content).toBe("# Изменён\n<Widget />");
  expect(screen.getByText("Черновик сохранён")).toBeTruthy();
});
it("saves before switching files and switches comment context", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "правка" } });
  await click("b.md");
  expect(requests).toHaveLength(1);
  expect(screen.getByText("Обсуждение docs/b.md")).toBeTruthy();
  expect((screen.getByLabelText("Исходник документа") as HTMLTextAreaElement).value).toBe(
    "# Второй",
  );
});
it("keeps local text and stops retrying after another editor saves", async () => {
  mount();
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: "Новая ревизия" }, { status: 409 }),
  );
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "мой текст" } });
  await tick();
  const alert = screen.getByRole("alert");
  expect(alert.querySelector("details")?.open).toBe(false);
  expect(alert.textContent).toContain("Новая ревизия");
  expect(alert.textContent).toContain("Текст остаётся в редакторе");
  expect(alert.querySelectorAll("button")).toHaveLength(2);
  await click("b.md");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "мой текст");
  const current = state.files[0];
  if (!current) throw new Error("Missing fixture");
  current.content = "чужой текст";
  state.revision = 8;
  await click("Проверить снова");
  await tick(5000);
  expect(requests).toHaveLength(0);
  expect(screen.getByText("чужой текст")).toBeTruthy();
  await click("Сохранить итог");
  expect(requests[0]).toMatchObject({ expectedRevision: 8 });
});
it("does not allow a reader to change files", async () => {
  state.role = "reader";
  mount();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  await click("Новая ветка");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByText("Компонент").closest("summary") as HTMLElement);
  expect(screen.getByRole("menuitem", { name: "Widget" })).toHaveProperty("disabled", true);
  await tick();
  expect(requests).toHaveLength(0);
});
it("creates and moves documents as atomic operations", async () => {
  mount();
  await click("Новый файл");
  fireEvent.change(screen.getByLabelText("Путь файла"), { target: { value: "docs/new.md" } });
  await click("Создать файл");
  expect(requests[0]).toMatchObject({ files: [{ path: "docs/new.md", createOnly: true }] });
  await click("Перенести");
  fireEvent.change(screen.getByLabelText("Путь файла"), { target: { value: "docs/moved.md" } });
  await click("Применить");
  expect(requests[1]).toMatchObject({
    files: [
      { path: "docs/new.md", content: null },
      { path: "docs/moved.md", createOnly: true },
    ],
  });
});
it("saves before navigating to changes or another branch", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "черновик" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: /^К изменениям/ }));
  });
  expect(state.files[0]?.content).toBe("черновик");
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/changes?branch=main");
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("pushdocs:branch-switch", {
        cancelable: true,
        detail: { projectId: "project", branch: "docs/new", href: "?branch=docs%2Fnew" },
      }),
    );
  });
  expect(mocks.push).toHaveBeenCalledWith("?branch=docs%2Fnew");
});

it("inserts formatting and components without rewriting the rest of MDX", async () => {
  mount();
  const input = screen.getByLabelText("Исходник документа") as HTMLTextAreaElement;
  input.setSelectionRange(2, 8);
  await click("Жирный");
  expect(input.value).toContain("**Первый**");
  fireEvent.click(screen.getByText("Компонент").closest("summary") as HTMLElement);
  await click("Widget");
  for (const name of ["Заголовок", "Таблица", "Примечание"]) await click(name);
  expect(input.value).toContain('<Widget title="Hi" />');
  expect(input.value).toContain("| Колонка | Колонка |");
  expect(input.value).toContain(":::tip");
  fireEvent.keyDown(input, { key: "Tab" });
  fireEvent.keyDown(input, { key: "s", ctrlKey: true });
  await tick();
  expect(requests.length).toBeGreaterThan(0);
});
it("previews replacements without editing or saving until confirmation", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Найти текст"), { target: { value: "Первый" } });
  fireEvent.change(screen.getByLabelText("Заменить на"), { target: { value: "Новый" } });
  await click("Просмотреть замены");
  expect(screen.getByRole("dialog", { name: "Предпросмотр замены" })).toBeTruthy();
  expect(screen.queryByText("После замены")).toBeNull();
  await click("Две колонки");
  expect(screen.getByText("После замены")).toBeTruthy();
  await tick();
  expect(requests).toHaveLength(0);
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "# Первый\n<Widget />",
  );
  await click("Отмена");
  expect(requests).toHaveLength(0);
  await click("Просмотреть замены");
  await click("Заменить все (1)");
  await tick();
  expect(requests[0]).toMatchObject({
    files: [{ path: "docs/a.mdx", content: "# Новый\n<Widget />" }],
  });
  fireEvent.click(screen.getByRole("tab", { name: "Просмотр" }));
  expect(screen.getByRole("heading", { name: "Новый" })).toBeTruthy();
});
it("previews MDX imports, admonitions, component children and repository images", () => {
  const file = state.files[0];
  if (!file) throw new Error("Missing fixture");
  file.content =
    "import SupportLink from '@site/src/components/SupportLink';\n\n# Архив\n\n:::tip Важно\nПодключить: <SupportLink>Напишите в поддержку</SupportLink>.\n:::\n\n![Архив](pathname:///img/archive.png)";
  state.repositoryPaths = ["docs/a.mdx", "static/img/archive.png"];
  mount();
  fireEvent.click(screen.getByRole("tab", { name: "Просмотр" }));
  const preview = screen.getByRole("article");
  expect(preview.textContent).not.toContain("import SupportLink");
  expect(preview.textContent).not.toContain(":::tip");
  expect(preview.textContent).not.toContain("<SupportLink>");
  expect(screen.getByRole("note").textContent).toContain("Важно");
  expect(screen.getByRole("img", { name: "Архив" }).getAttribute("src")).toContain(
    "path=static%2Fimg%2Farchive.png",
  );
});
it("marks a deletion without losing its original source", async () => {
  mount();
  await click("Удалить документ");
  await click("Подтвердить удаление");
  expect(requests[0]).toMatchObject({ files: [{ path: "docs/a.mdx", content: null }] });
  expect(screen.getByText(/Документ будет удалён/)).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  expect(screen.getByLabelText("Добавлено строк: 0")).toBeTruthy();
  expect(
    screen.getByLabelText("Сравнение изменений").querySelector('[data-kind="delete"]'),
  ).toBeTruthy();
  await click("Отменить удаление");
  expect(requests[1]).toMatchObject({ files: [{ path: "docs/a.mdx", revert: true }] });
});
it("creates a branch, handles provider errors, and allows closing the dialog", async () => {
  mount();
  await click("Новая ветка");
  expect(screen.getByRole("dialog").textContent).not.toContain("Ветка будет создана от коммита");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  expect(requests[0]).toMatchObject({ action: "branch", sha: "12345678", name: "docs/new" });
  expect(mocks.status).toHaveBeenCalledWith("project", "branch-job");
  await click("Закрыть");
  await click("Новая ветка");
  vi.mocked(fetch).mockRejectedValueOnce(new Error("Provider offline"));
  await click("Создать и перейти");
  expect(screen.getByRole("alert").textContent).toContain("Provider offline");
  await click("Закрыть");
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("shows a branch creation failure returned by the worker", async () => {
  mocks.status.mockResolvedValueOnce({ status: "failed", last_error: "Ветка уже существует" });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert").textContent).toContain("Ветка уже существует");
  expect(within(dialog).getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(mocks.push).not.toHaveBeenCalled();
});
it("keeps a failed branch import in its dialog and retries loading without recreating the branch", async () => {
  mocks.status.mockResolvedValueOnce({
    status: "failed",
    progress: "importing-documents",
    last_error: "Branch docs/new was not found",
  });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert").textContent).toContain("docs/new уже создана");
  expect(within(dialog).getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(mocks.push).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("pushdocs:branch:project")).toBe("main");
  mocks.start.mockResolvedValueOnce("import-job");
  mocks.status
    .mockResolvedValueOnce({
      status: "running",
      progress: "importing-documents",
      progressCounts: { completed: 12, total: 25 },
    })
    .mockResolvedValueOnce({ status: "done" });
  await click("Повторить загрузку");
  expect(mocks.start).toHaveBeenCalledWith({ projectId: "project", branch: "docs/new" });
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(dialog.textContent).toContain("12 из 25 файлов загружено");
  expect(mocks.push).not.toHaveBeenCalled();
  await tick(2000);
  expect(mocks.status).toHaveBeenLastCalledWith("project", "import-job");
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
  expect(screen.getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
});
it("refreshes an updated source branch and retries branch creation", async () => {
  mocks.start.mockResolvedValueOnce("sync-job");
  mocks.status
    .mockResolvedValueOnce({
      status: "failed",
      last_error: "Исходная ветка обновилась. Получите изменения и повторите создание.",
    })
    .mockImplementationOnce(async () => {
      state.sha = "new-head";
      return { status: "done" };
    })
    .mockResolvedValueOnce({ status: "done" });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  expect(mocks.start).toHaveBeenCalledWith({ projectId: "project", branch: "main" });
  expect(requests).toEqual([
    expect.objectContaining({ action: "branch", sha: "12345678", name: "docs/new" }),
    expect.objectContaining({ action: "branch", sha: "new-head", name: "docs/new" }),
  ]);
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
  expect(screen.getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
});
it("waits for branch import before opening its documents", async () => {
  mocks.status
    .mockResolvedValueOnce({
      status: "running",
      progress: "importing-documents",
      progressCounts: { completed: 0, total: 25 },
    })
    .mockResolvedValueOnce({ status: "done" });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  expect(screen.getByRole("dialog").textContent).toContain("Ветка создана. Загружаем файлы");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Закрыть" })).toHaveProperty("disabled", true);
  expect(mocks.push).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("pushdocs:branch:project")).toBe("main");
  await tick(2000);
  expect(sessionStorage.getItem("pushdocs:branch:project")).toBe("docs/new");
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
});
it("shows actual branch creation stages inside its dialog", async () => {
  mocks.status
    .mockResolvedValueOnce({ status: "queued", progress: null })
    .mockResolvedValueOnce({ status: "running", progress: "checking-source" })
    .mockResolvedValueOnce({ status: "running", progress: "creating-branch" })
    .mockResolvedValueOnce({
      status: "running",
      progress: "importing-documents",
      progressCounts: { completed: 12, total: 25 },
    })
    .mockResolvedValueOnce({
      status: "queued",
      last_error: "temporary failure",
      progress: "importing-documents",
    })
    .mockResolvedValueOnce({ status: "done" });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  expect(screen.getByRole("dialog").textContent).toContain("Ожидаем свободный обработчик");
  await tick(2000);
  expect(screen.getByRole("dialog").textContent).toContain("Проверяем исходную ветку");
  await tick(2000);
  expect(screen.getByRole("dialog").textContent).toContain("Создаём ветку в Git");
  await tick(2000);
  expect(screen.getByRole("dialog").textContent).toContain("Ветка создана. Загружаем файлы");
  expect(screen.getByRole("dialog").textContent).toContain("12 из 25 файлов загружено");
  expect(mocks.push).not.toHaveBeenCalled();
  await tick(2000);
  expect(screen.getByRole("dialog").textContent).toContain("Повторная попытка");
  await tick(2000);
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
});

it("keeps a slow branch import in its dialog beyond five minutes", async () => {
  mocks.status.mockResolvedValue({
    status: "running",
    progress: "importing-documents",
    progressCounts: { completed: 12, total: 25 },
  });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  await tick(302_000);
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(within(dialog).getByRole("status").textContent).toContain("12 из 25 файлов загружено");
  expect(mocks.push).not.toHaveBeenCalled();
  mocks.status.mockResolvedValue({ status: "done" });
  await tick(2000);
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
});

it("continues checking branch creation after a temporary polling failure", async () => {
  mocks.status
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ status: "done" });
  mount();
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
  expect(screen.getByRole("status").textContent).toContain("Нет связи");
  await tick(5000);
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
});

async function createWorkingBranch() {
  await click("Новая ветка");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/new" } });
  await click("Создать и перейти");
}

it.each([
  [BranchCreationStatusFailure.AccessDenied, "Нет доступа к проекту"],
  [BranchCreationStatusFailure.AuthenticationRequired, "Сессия истекла"],
])(
  "unblocks a permanent status failure without enqueuing a second branch: %s",
  async (error, message) => {
    state.ownerId = "actor";
    mocks.branchStatus.mockResolvedValue({ error });
    mount();
    await createWorkingBranch();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert").textContent).toContain(message);
    expect(screen.getByRole("button", { name: "Закрыть" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Проверить статус" })).toHaveProperty(
      "disabled",
      false,
    );
    await tick(60_000);
    expect(mocks.branchStatus).toHaveBeenCalledOnce();
    mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
    await click("Проверить статус");
    expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
    expect(mocks.push).not.toHaveBeenCalled();
    await click("Перейти в ветку");
    expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
  },
);

it("checks Git before discarding a missing job and allows creating another branch after reopening", async () => {
  state.ownerId = "actor";
  const scope = { ownerId: "actor", projectId: "project", sourceBranch: "main" };
  mocks.branchStatus.mockResolvedValue({ error: BranchCreationStatusFailure.NotFound });
  mount();
  await createWorkingBranch();
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", true);
  expect(branchCreationSessions.read(scope)?.jobId).toBe("branch-job");
  await click("Проверить ветку");
  expect(mocks.branchFreshness).toHaveBeenCalledExactlyOnceWith(
    "/api/projects/project/branch-freshness?branch=docs%2Fnew",
    expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }),
  );
  expect(branchCreationSessions.read(scope)).toBeUndefined();
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
  await click("Закрыть");
  await click("Новая ветка");
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
  expect(mocks.branchStatus).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/another" } });
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  await click("Создать и перейти");
  expect(
    requests.filter((request) => request.action === "branch").map((request) => request.name),
  ).toEqual(["docs/new", "docs/another"]);
});

it("recovers an existing Git branch through import even after closing and reopening the dialog", async () => {
  state.ownerId = "actor";
  mocks.branchFreshness.mockImplementation(async () =>
    Response.json({ remoteSha: "created-head" }),
  );
  mocks.branchStatus.mockResolvedValue({ error: BranchCreationStatusFailure.NotFound });
  mount();
  await createWorkingBranch();
  await click("Проверить ветку");
  expect(screen.getByRole("button", { name: "Повторить загрузку" })).toBeTruthy();
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", true);
  expect(mocks.start).not.toHaveBeenCalled();
  await click("Закрыть");
  await click("Новая ветка");
  await click("Проверить ветку");
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", true);
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  await click("Повторить загрузку");
  expect(mocks.start).toHaveBeenCalledExactlyOnceWith({ projectId: "project", branch: "docs/new" });
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
});

it("leaves recovery of an existing Git branch and allows creating another without importing it", async () => {
  state.ownerId = "actor";
  mocks.branchFreshness.mockImplementation(async () =>
    Response.json({ remoteSha: "created-head" }),
  );
  mocks.branchStatus.mockResolvedValue({ error: BranchCreationStatusFailure.NotFound });
  mount();
  await createWorkingBranch();
  await click("Проверить ветку");
  await click("Создать другую ветку");
  expect(
    branchCreationSessions.read({ ownerId: "actor", projectId: "project", sourceBranch: "main" }),
  ).toBeUndefined();
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
  await click("Закрыть");
  await click("Новая ветка");
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/");
  fireEvent.change(screen.getByLabelText("Имя ветки"), { target: { value: "docs/another" } });
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  await click("Создать и перейти");
  expect(
    requests.filter((request) => request.action === "branch").map((request) => request.name),
  ).toEqual(["docs/new", "docs/another"]);
  expect(mocks.start).not.toHaveBeenCalled();
});

it.each(["network", "http", "invalid"])(
  "retains missing-job recovery when checking Git fails: %s",
  async (failure) => {
    state.ownerId = "actor";
    mocks.branchStatus.mockResolvedValue({ error: BranchCreationStatusFailure.NotFound });
    if (failure === "network") mocks.branchFreshness.mockRejectedValueOnce(new Error("offline"));
    else
      mocks.branchFreshness.mockResolvedValueOnce(
        Response.json(failure === "http" ? { error: "Denied" } : {}, {
          status: failure === "http" ? 403 : 200,
        }),
      );
    mount();
    await createWorkingBranch();
    await click("Проверить ветку");
    expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toContain(
      "Не удалось проверить ветку в Git",
    );
    expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", true);
    expect(
      branchCreationSessions.read({ ownerId: "actor", projectId: "project", sourceBranch: "main" })
        ?.jobId,
    ).toBe("branch-job");
    expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
    await click("Проверить ветку");
    expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
  },
);

it("checks the source for a missing source-sync job without importing the proposed new branch", async () => {
  state.ownerId = "actor";
  branchCreationSessions.remember(
    { ownerId: "actor", projectId: "project", sourceBranch: "main" },
    {
      jobId: "source-sync",
      name: "docs/new",
      sourceBranch: "main",
      kind: BranchCreationOperationKind.SourceSync,
    },
  );
  mocks.branchStatus.mockResolvedValue({ error: BranchCreationStatusFailure.NotFound });
  mocks.branchFreshness.mockImplementation(async () => Response.json({ remoteSha: "source-head" }));
  mount();
  await act(async () => {});
  await click("Проверить ветку");
  expect(mocks.branchFreshness).toHaveBeenCalledWith(
    "/api/projects/project/branch-freshness?branch=main",
    expect.anything(),
  );
  expect(screen.getByRole("button", { name: "Создать и перейти" })).toBeTruthy();
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
  expect(mocks.start).not.toHaveBeenCalled();
});

it("ignores a late Git check after leaving and keeps the missing job recoverable", async () => {
  state.ownerId = "actor";
  mocks.branchStatus.mockResolvedValue({ error: BranchCreationStatusFailure.NotFound });
  let finish: ((response: Response) => void) | undefined;
  mocks.branchFreshness.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const view = mount();
  await createWorkingBranch();
  fireEvent.click(screen.getByRole("button", { name: "Проверить ветку" }));
  await act(async () => {});
  view.unmount();
  await act(async () => finish?.(Response.json({ remoteSha: null })));
  expect(
    branchCreationSessions.read({ ownerId: "actor", projectId: "project", sourceBranch: "main" })
      ?.jobId,
  ).toBe("branch-job");
  expect(mocks.push).not.toHaveBeenCalled();
});

it("stops a persistent connection failure and restores the same job after closing the modal", async () => {
  state.ownerId = "actor";
  mocks.branchStatus.mockRejectedValue(new Error("offline"));
  mount();
  await createWorkingBranch();
  await tick(60_000);
  expect(mocks.branchStatus).toHaveBeenCalledTimes(3);
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toContain(
    "Не удаётся проверить состояние операции",
  );
  await click("Закрыть");
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  await click("Новая ветка");
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(screen.getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
  expect(mocks.push).not.toHaveBeenCalled();
});

it("disposes scheduled creation polls when leaving the page", async () => {
  state.ownerId = "actor";
  mocks.branchStatus.mockResolvedValue({ job: { status: "running", progress: "creating-branch" } });
  const view = mount();
  await createWorkingBranch();
  expect(mocks.branchStatus).toHaveBeenCalledOnce();
  view.unmount();
  await tick(60_000);
  expect(mocks.branchStatus).toHaveBeenCalledOnce();
  expect(mocks.push).not.toHaveBeenCalled();
});

it("ignores late completion and restores progress after a page reload", async () => {
  state.ownerId = "actor";
  let finish: ((value: unknown) => void) | undefined;
  mocks.branchStatus.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = mount();
  await createWorkingBranch();
  view.unmount();
  await act(async () => finish?.({ job: { status: "done" } }));
  await tick(60_000);
  expect(mocks.push).not.toHaveBeenCalled();
  expect(mocks.branchStatus).toHaveBeenCalledOnce();
  branchCreationSessions.clear();
  mocks.branchStatus.mockResolvedValue({
    job: {
      status: "running",
      progress: "importing-documents",
      progressCounts: { completed: 19, total: 25 },
    },
  });
  mount();
  await act(async () => {});
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(screen.getByRole("dialog").textContent).toContain("19 из 25 файлов загружено");
  expect(screen.getByRole("button", { name: "Закрыть" })).toHaveProperty("disabled", true);
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  await tick(2000);
  expect(screen.getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
  expect(mocks.push).not.toHaveBeenCalled();
});

it("joins a late enqueue confirmation after quickly leaving and returning", async () => {
  state.ownerId = "actor";
  const originalFetch = fetch;
  let finish: ((value: Response) => void) | undefined;
  const enqueue = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn((url, options) => {
      if (typeof options?.body === "string" && JSON.parse(options.body).action === "branch")
        return enqueue();
      return originalFetch(url, options);
    }),
  );
  mocks.branchStatus.mockResolvedValue({ job: { status: "running", progress: "creating-branch" } });
  const view = mount();
  await createWorkingBranch();
  view.unmount();
  mount();
  await act(async () => finish?.(Response.json({ jobId: "late-job", name: "docs/new" })));
  expect(enqueue).toHaveBeenCalledOnce();
  expect(mocks.branchStatus).toHaveBeenCalledWith("project", "late-job");
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(mocks.push).not.toHaveBeenCalled();
});

it("restores a source refresh without automatically submitting creation again", async () => {
  state.ownerId = "actor";
  mocks.start.mockResolvedValue("source-job");
  let finish: ((value: unknown) => void) | undefined;
  mocks.branchStatus
    .mockResolvedValueOnce({
      job: {
        status: "failed",
        last_error: "Исходная ветка обновилась. Получите изменения и повторите создание.",
      },
    })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  const view = mount();
  await createWorkingBranch();
  expect(mocks.start).toHaveBeenCalledWith({ projectId: "project", branch: "main" });
  view.unmount();
  await act(async () => finish?.({ job: { status: "done" } }));
  state.sha = "new-head";
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  mount();
  await act(async () => {});
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Создать и перейти" })).toHaveProperty(
    "disabled",
    false,
  );
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(mocks.push).not.toHaveBeenCalled();
});

it("restores a failed import and retries loading instead of branch creation", async () => {
  state.ownerId = "actor";
  mocks.branchStatus.mockResolvedValue({
    job: { status: "failed", progress: "importing-documents", last_error: "Git unavailable" },
  });
  const view = mount();
  await createWorkingBranch();
  view.unmount();
  branchCreationSessions.clear();
  mount();
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Повторить загрузку" })).toBeTruthy();
  mocks.branchStatus.mockResolvedValue({ job: { status: "done" } });
  await click("Повторить загрузку");
  expect(mocks.start).toHaveBeenCalledWith({ projectId: "project", branch: "docs/new" });
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
});

it("restores a saved operation safely under StrictMode", async () => {
  state.ownerId = "actor";
  branchCreationSessions.remember(
    { ownerId: "actor", projectId: "project", sourceBranch: "main" },
    {
      jobId: "saved-job",
      name: "docs/new",
      sourceBranch: "main",
      kind: BranchCreationOperationKind.Create,
    },
  );
  mocks.branchStatus.mockResolvedValue({ job: { status: "running", progress: "creating-branch" } });
  render(
    <StrictMode>
      <Workbench
        projectId="project"
        projectName="Docs"
        branch="main"
        initial={structuredClone(state)}
      />
    </StrictMode>,
  );
  await act(async () => {});
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(mocks.branchStatus).toHaveBeenCalledOnce();
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(0);
  expect(mocks.push).not.toHaveBeenCalled();
});

it("acknowledges a completed operation only after its target branch is mounted", async () => {
  state.ownerId = "actor";
  const scope = { ownerId: "actor", projectId: "project", sourceBranch: "main" };
  branchCreationSessions.remember(scope, {
    jobId: "saved-job",
    name: "docs/new",
    sourceBranch: "main",
    kind: BranchCreationOperationKind.Create,
    ready: true,
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="docs/new"
      initial={structuredClone(state)}
    />,
  );
  await act(async () => {});
  expect(branchCreationSessions.read(scope)).toBeUndefined();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.branchStatus).not.toHaveBeenCalled();
});

it("keeps a ready modal until navigation happens and can retry the transition", async () => {
  state.ownerId = "actor";
  mount();
  await createWorkingBranch();
  expect(mocks.push).toHaveBeenCalledOnce();
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("Ветка docs/new готова");
  expect(within(dialog).getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
  expect(
    [...dialog.querySelectorAll("li[data-state]")].every(
      (step) => step.getAttribute("data-state") === "done",
    ),
  ).toBe(true);
  await click("Перейти в ветку");
  expect(mocks.push).toHaveBeenCalledTimes(2);
  expect(requests.filter((request) => request.action === "branch")).toHaveLength(1);
});

it("restores confirmed readiness without depending on the status service again", async () => {
  state.ownerId = "actor";
  branchCreationSessions.remember(
    { ownerId: "actor", projectId: "project", sourceBranch: "main" },
    {
      jobId: "saved-job",
      name: "docs/new",
      sourceBranch: "main",
      kind: BranchCreationOperationKind.Create,
      ready: true,
    },
  );
  branchCreationSessions.clear();
  mocks.branchStatus.mockRejectedValue(new Error("offline"));
  mount();
  await act(async () => {});
  expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/new");
  expect(screen.getByRole("button", { name: "Перейти в ветку" })).toHaveProperty("disabled", false);
  expect(mocks.branchStatus).not.toHaveBeenCalled();
  expect(mocks.push).not.toHaveBeenCalled();
  await click("Перейти в ветку");
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=docs%2Fnew");
  expect(mocks.branchStatus).not.toHaveBeenCalled();
});

it.each([BranchCreationOperationKind.Create, BranchCreationOperationKind.Import])(
  "allows another branch after reopening a ready %s operation",
  async (kind) => {
    state.ownerId = "actor";
    const scope = { ownerId: "actor", projectId: "project", sourceBranch: "main" };
    branchCreationSessions.remember(scope, {
      jobId: "saved-job",
      name: "docs/new",
      sourceBranch: "main",
      kind,
      ready: true,
    });
    branchCreationSessions.clear();
    mount();
    await act(async () => {});
    await click("Закрыть");
    await click("Новая ветка");
    expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Перейти в ветку" })).toBeTruthy();
    await click("Создать другую ветку");
    expect(branchCreationSessions.read(scope)).toBeUndefined();
    expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
    expect(screen.getByLabelText("Имя ветки")).toHaveProperty("value", "docs/");
    expect(screen.getByRole("button", { name: "Создать и перейти" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Ветка docs/new остаётся в Git");
    await click("Закрыть");
    await click("Новая ветка");
    expect(screen.getByLabelText("Имя ветки")).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByLabelText("Имя ветки"), {
      target: { value: "docs/another" },
    });
    await click("Создать и перейти");
    expect(
      requests.filter((request) => request.action === "branch").map((request) => request.name),
    ).toEqual(["docs/another"]);
    expect(mocks.start).not.toHaveBeenCalled();
  },
);

it("traps dialog focus and closes with Escape", async () => {
  mount();
  await click("Новый файл");
  const close = screen.getByRole("button", { name: "Закрыть" });
  expect(document.activeElement).toBe(screen.getByLabelText("Путь файла"));
  close.focus();
  fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(screen.getByText("Создать файл"));
  fireEvent.keyDown(document, { key: "Tab" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("shows an empty repository", () => {
  state.files = [];
  mount();
  expect(screen.getByText("Нет файлов")).toBeTruthy();
  expect(screen.getByText("Выберите или создайте документ")).toBeTruthy();
});
it("previews template files before applying them atomically", async () => {
  state.config.templates = [
    { id: "doc", label: "Документ", path: "docs/{slug}.md", content: "# {title}", companions: [] },
  ];
  mount();
  await click("Создать по шаблону");
  fireEvent.change(screen.getByRole("textbox", { name: "Заголовок" }), {
    target: { value: "Doc" },
  });
  fireEvent.change(screen.getByLabelText("Имя в URL"), { target: { value: "new" } });
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({
      files: [{ path: "docs/new.md", content: "# Doc" }],
      planDigest: "confirmed-plan",
    }),
  );
  await click("Показать план файлов");
  expect(screen.getByText("План изменений файлов")).toBeTruthy();
  await click("Применить весь план");
  expect(requests[0]).toMatchObject({
    action: "template",
    apply: true,
    planDigest: "confirmed-plan",
    values: { title: "Doc", slug: "new", locale: "ru" },
  });
});
it.each([
  ["DocMedia", "static/img/a.png", "/img/a.png", '<DocMedia src="a.png" alt="a.png" />'],
  ["Video", "static/video/a.mp4", "pathname:///video/a.mp4", '<Video src="/video/a.mp4" />'],
])(
  "opens the full media library from %s and inserts the selected component",
  async (component, path, assetUrl, snippet) => {
    const original = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (url, options) => {
      if (String(url).includes("/media?"))
        return Response.json({
          assets: [{ path, url: assetUrl, status: "clean", size: null, usages: [] }],
          role: "editor",
          revision: 3,
          status: "open",
          locale: "ru",
        });
      if (!original) throw new Error("Missing fixture");
      return original(url, options);
    });
    mount();
    await click(component);
    expect(screen.getByRole("heading", { name: `Вставить ${component}` })).toBeTruthy();
    expect(screen.getByLabelText("Загрузить файлы")).toHaveProperty("multiple", false);
    expect(screen.getByRole("dialog").querySelector(".media-toolbar")).toBeTruthy();
    expect(screen.queryByText("Настройки загрузки")).toBeNull();
    expect(screen.queryByRole("button", { name: "Вставить файл" })).toBeNull();
    await click(`Вставить ${path}`);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText("Исходник документа") as HTMLTextAreaElement).value).toContain(
      snippet,
    );
  },
);

it("offers generic Markdown attachments without DocMedia and keeps the folder field inside the modal", async () => {
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("/media?"))
      return Response.json({
        assets: [
          {
            path: "static/files/guide.pdf",
            url: "/files/guide.pdf",
            status: "clean",
            size: null,
            usages: [],
          },
        ],
        role: "editor",
        revision: 0,
        status: "open",
        locale: "ru",
        uploadDirectory: "static/img",
      });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  render(<Workbench projectId="project" projectName="Docs" branch="main" initial={state} />);
  expect(screen.queryByLabelText("Папка загрузки")).toBeNull();
  await click("Вставить вложение");
  expect(screen.getByRole("dialog").contains(screen.getByLabelText("Папка загрузки"))).toBe(true);
  expect(screen.getByLabelText("Папка загрузки")).toHaveProperty("value", "static/img");
  fireEvent.change(screen.getByLabelText("Найти файл"), { target: { value: "" } });
  await click("Вставить static/files/guide.pdf");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    expect.stringContaining("[guide.pdf](pathname:///files/guide.pdf)"),
  );
  expect(screen.queryByLabelText("Папка загрузки")).toBeNull();
});
it("keeps the selected document and branch when opening the files section", async () => {
  mount();
  const anchor = document.createElement("a");
  anchor.href = "/projects/project/files";
  document.body.append(anchor);
  await act(async () => {
    fireEvent.click(anchor);
  });
  expect(mocks.push).toHaveBeenCalledWith(
    "/projects/project/files?branch=main&document=docs%2Fa.mdx",
  );
  anchor.remove();
});
it("updates Git import availability through existing branch synchronization events", async () => {
  state.remoteHeadSha = state.sha;
  mount();
  await act(async () => {});
  expect(screen.queryByRole("button", { name: "Обновить файлы" })).toBeNull();
  expect(screen.getByText("Файлы актуальны")).toBeTruthy();
  state.remoteHeadSha = "new-head";
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("pushdocs:refresh", {
        detail: { type: "branch.synchronized", projectId: "project", payload: { branch: "main" } },
      }),
    );
  });
  expect(screen.getByRole("button", { name: "Обновить файлы" })).toHaveProperty("disabled", false);
  state.sha = "new-head";
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("pushdocs:refresh", {
        detail: { type: "branch.synchronized", projectId: "project", payload: { branch: "main" } },
      }),
    );
  });
  expect(screen.queryByRole("button", { name: "Обновить файлы" })).toBeNull();
  expect(screen.getByText("Файлы актуальны")).toBeTruthy();
  expect(mocks.freshness).toHaveBeenLastCalledWith(
    expect.objectContaining({ headSha: "new-head", remoteHeadSha: "new-head" }),
  );
});

it("refreshes a clean editor on events and silently retains unsaved typing", async () => {
  mount();
  const file = state.files[0];
  if (!file) throw new Error("Missing fixture");
  file.content = "внешняя правка";
  await act(async () => {
    window.dispatchEvent(new Event("pushdocs:refresh"));
  });
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "внешняя правка");
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "локальная правка" },
  });
  await act(async () => {
    window.dispatchEvent(new Event("pushdocs:refresh"));
  });
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "локальная правка");
  expect(screen.queryByText(/В ветке появились изменения/)).toBeNull();
});
it("avoids full workbench polling and reports a failed background status refresh", async () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  const original = vi.mocked(fetch).getMockImplementation();
  let failNext = true;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (failNext && String(url).includes("/file-statuses?")) {
      failNext = false;
      throw new Error("offline");
    }
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  mount();
  await act(async () => {});
  expect(screen.getByLabelText(/Не удалось получить изменения из Git/)).toBeTruthy();
  await tick(30_000);
  expect(
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/workbench?")),
  ).toHaveLength(0);
});
it("keeps typing entered while an earlier save is in flight", async () => {
  mount();
  let release: (response: Response) => void = () => undefined;
  vi.mocked(fetch).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "первая" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: /^К изменениям/ }));
  });
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "вторая" } });
  await act(async () => {
    if (!state.files[0]) throw new Error("Missing fixture");
    state.files[0].content = "первая";
    state.files[0].status = "modify";
    state.revision = 1;
    release(Response.json({ saved: true, changeSetId: "change", revision: 1 }));
  });
  expect(mocks.push).not.toHaveBeenCalled();
  await tick();
  expect(requests).toEqual([
    expect.objectContaining({ files: [{ path: "docs/a.mdx", content: "вторая" }] }),
  ]);
  expect(state.files[0]?.content).toBe("вторая");
});

it("protects unload and saves before sidebar navigation", async () => {
  mount();
  const clean = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(clean);
  expect(clean.defaultPrevented).toBe(false);
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "черновик" } });
  const dirty = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(dirty);
  expect(dirty.defaultPrevented).toBe(true);
  const anchor = document.createElement("a");
  anchor.href = "/projects/project/members";
  document.body.append(anchor);
  await act(async () => {
    fireEvent.click(anchor);
  });
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/members?branch=main");
  anchor.href = "/projects";
  await act(async () => {
    fireEvent.click(anchor);
  });
  expect(mocks.push).toHaveBeenCalledWith("/projects");
  anchor.remove();
  fireEvent.click(screen.getByText("Документы"), { ctrlKey: true });
});

it("opens document tabs and inserts a selected component immediately", async () => {
  mount();
  await click("b.md");
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: "a.mdx" }));
  });
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    state.files[0]?.content,
  );
  const componentMenu = screen.getByText("Компонент").closest("details") as HTMLDetailsElement;
  fireEvent.click(componentMenu.querySelector("summary") as HTMLElement);
  expect(screen.queryByLabelText("Компонент MDX")).toBeNull();
  expect(screen.queryByRole("button", { name: "Вставить компонент" })).toBeNull();
  await click("Widget");
  expect(componentMenu.open).toBe(false);
  expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
  await tick();
  expect(state.files[0]?.content).toContain('<Widget title="Hi" />');
});

it("keeps a failed operation visible and handles failed reload and events", async () => {
  mount();
  await click("Удалить документ");
  vi.mocked(fetch).mockRejectedValueOnce(new Error("mutation failed"));
  await click("Подтвердить удаление");
  expect(screen.getByRole("alert").textContent).toContain("mutation failed");
  await click("Закрыть");
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: "reload failed" }, { status: 500 }),
  );
  await click("Перечитать состояние");
  expect(screen.getByRole("alert").textContent).toContain("Нет связи с сервером");
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    window.dispatchEvent(new Event("pushdocs:refresh"));
  });
  expect(screen.getByText("Нет связи с сервером.")).toBeTruthy();
});

it("keeps a template dialog open when planning fails", async () => {
  state.config.templates = [
    { id: "t", label: "T", path: "docs/{slug}.md", content: "", companions: [] },
  ];
  mount();
  await click("Создать по шаблону");
  vi.mocked(fetch).mockRejectedValueOnce(new Error("template failed"));
  await act(async () => {
    fireEvent.submit(screen.getByRole("dialog").querySelector("form") as HTMLFormElement);
  });
  expect(screen.getByRole("alert").textContent).toContain("template failed");
  expect(screen.getByRole("dialog")).toBeTruthy();
});

it("hides internal project configuration from the file tree", () => {
  state.role = "admin";
  const content = JSON.stringify(state.config, null, 2);
  state.files.push({
    path: ".pushdocs/config.json",
    content,
    baseContent: content,
    title: "config.json",
    locale: "ru",
    version: "current",
    status: "clean",
  });
  mount();
  expect(screen.queryByText("Настройки файлов")).toBeNull();
  expect(screen.queryByRole("treeitem", { name: ".pushdocs" })).toBeNull();
  expect(screen.queryByRole("treeitem", { name: "config.json" })).toBeNull();
  expect(requests).toHaveLength(0);
});

function addProjectConfig() {
  const content = JSON.stringify(state.config);
  state.files.push({
    path: ".pushdocs/config.json",
    content,
    baseContent: content,
    title: "config.json",
    locale: "ru",
    version: "current",
    status: "clean",
  });
  return content;
}

it.each(["reader", "editor", "admin"])(
  "allows %s to show system folders and respects administrator-only config writes",
  async (role) => {
    state.role = role;
    addProjectConfig();
    mount();
    await click("Показывать системные файлы и папки");
    await click(".pushdocs");
    await click("config.json");
    expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
      "readOnly",
      role !== "admin",
    );
    if (role === "editor")
      expect(screen.getByText("Конфигурацию изменяет администратор проекта.")).toBeTruthy();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "config.json" }));
    for (const name of ["Переименовать", "Переместить"]) {
      expect(screen.getByRole("menuitem", { name })).toHaveProperty("disabled", role !== "admin");
    }
    expect(screen.getByRole("menuitem", { name: /Удалить файл/ })).toHaveProperty(
      "disabled",
      role !== "admin",
    );
    expect(requests).toHaveLength(0);
  },
);

it.each(["config.json", "sidebars.js"])(
  "finds hidden %s and preserves the active file and unsaved text while toggling visibility",
  async (fileName) => {
    state.role = "admin";
    state.config.fileExplorer.systemDirectories = [".pushdocs", "sidebars.js"];
    addProjectConfig();
    const path = fileName === "config.json" ? ".pushdocs/config.json" : fileName;
    const content = state.files.find((file) => file.path === path)?.content ?? "";
    mount();
    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    fireEvent.change(screen.getByLabelText("Поиск файлов"), { target: { value: fileName } });
    await act(async () =>
      fireEvent.keyDown(screen.getByLabelText("Поиск файлов"), { key: "Enter" }),
    );
    expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", content);
    await click("Файлы");
    expect(screen.queryByRole("treeitem", { name: ".pushdocs" })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: fileName })).toBeNull();
    const edited = `${content}\n`;
    fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: edited } });
    await click("Показывать системные файлы и папки");
    expect(screen.getByRole("treeitem", { name: fileName })).toBeTruthy();
    await click("Показывать системные файлы и папки");
    expect(screen.queryByRole("treeitem", { name: ".pushdocs" })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: fileName })).toBeNull();
    expect(screen.getByRole("tab", { name: fileName })).toBeTruthy();
    expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", edited);
    expect(requests).toHaveLength(0);
  },
);

it("applies system directory settings immediately after a successful config save", async () => {
  state.role = "admin";
  addProjectConfig();
  mount();
  await click("Показывать системные файлы и папки");
  await click(".pushdocs");
  await click("config.json");
  await click("Показывать системные файлы и папки");
  const content = JSON.stringify({
    ...state.config,
    fileExplorer: { systemDirectories: [".pushdocs", "docs", "sidebars.js"] },
  });
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: content } });
  expect(screen.getByRole("treeitem", { name: "docs" })).toBeTruthy();
  expect(screen.getByRole("treeitem", { name: "sidebars.js" })).toBeTruthy();
  await tick();
  expect(screen.queryByRole("treeitem", { name: "docs" })).toBeNull();
  expect(screen.queryByRole("treeitem", { name: "sidebars.js" })).toBeNull();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", content);
  expect(requests).toHaveLength(1);
  await click("Показывать системные файлы и папки");
  expect(screen.getByRole("treeitem", { name: "docs" })).toBeTruthy();
  expect(screen.getByRole("treeitem", { name: "sidebars.js" })).toBeTruthy();
});

it("keeps the previous folder settings when the server rejects a config save", async () => {
  state.role = "admin";
  addProjectConfig();
  mount();
  await click("Показывать системные файлы и папки");
  await click(".pushdocs");
  await click("config.json");
  await click("Показывать системные файлы и папки");
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: '{"version":1,' },
  });
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: "Некорректный JSON" }, { status: 400 }),
  );
  await tick();
  expect(screen.getByRole("alert").textContent).toContain("Некорректный JSON");
  expect(screen.getByRole("treeitem", { name: "docs" })).toBeTruthy();
  expect(screen.queryByRole("treeitem", { name: ".pushdocs" })).toBeNull();
});

it("opens repository source outside the import profile as read-only", async () => {
  state.repositoryPaths = ["src/app.ts", "logo.png"];
  mount();
  await click("src");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ content: "export const app = 1;" }));
  await click("app.ts");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "export const app = 1;",
  );
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  expect(requests).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Новый файл" })).toHaveProperty("disabled", false);
});
it("creates a folder inside the selected directory", async () => {
  mount();
  await click("Новая папка");
  expect(screen.getByLabelText("Путь папки")).toHaveProperty("value", "docs/new-folder");
  await click("Создать папку");
  expect(requests[0]).toMatchObject({
    action: "folder",
    path: "docs/new-folder",
    expectedRevision: 0,
  });
});
it("opens comments on demand and hides insertion tools outside source mode", async () => {
  mount();
  const panel = screen.getByText("Обсуждение docs/a.mdx").closest("aside");
  expect(panel?.hidden).toBe(true);
  await click("Комментарии");
  expect(panel?.hidden).toBe(false);
  await click("b.md");
  expect(screen.getByRole("complementary", { name: "Обсуждение документа" }).textContent).toContain(
    "Обсуждение docs/b.md",
  );
  await click("Закрыть комментарии");
  expect(panel?.hidden).toBe(true);
  fireEvent.click(screen.getByRole("tab", { name: "Просмотр" }));
  expect(screen.queryByRole("toolbar", { name: "Форматирование документа" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Файл" }));
  expect(screen.getByRole("toolbar", { name: "Форматирование документа" })).toBeTruthy();
});

it("dismisses secondary actions with Escape or an outside click", () => {
  mount();
  const trigger = screen.getByLabelText("Действия с документом");
  const menu = trigger.closest("details");
  fireEvent.click(trigger);
  expect(menu?.open).toBe(true);
  fireEvent.keyDown(document, { key: "Tab" });
  expect(menu?.open).toBe(true);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(menu?.open).toBe(false);
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.pointerDown(trigger);
  expect(menu?.open).toBe(true);
  fireEvent.pointerDown(screen.getByLabelText("Исходник документа"));
  expect(menu?.open).toBe(false);
});

it("shows committed changes and immediate unsaved edits in the tree and tabs", async () => {
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("/file-statuses?"))
      return Response.json({ sha: state.sha, statuses: { "docs/a.mdx": "add" } });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  mount();
  await tick(0);
  expect(screen.getByRole("treeitem", { name: "a.mdx" }).dataset.status).toBe("add");
  expect(screen.getByRole("tab", { name: "a.mdx" }).parentElement?.dataset.status).toBe("add");
  await click("b.md");
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Typing" } });
  expect(screen.getByRole("treeitem", { name: "b.md" }).dataset.status).toBe("modify");
  expect(requests).toHaveLength(0);
});

it.each([
  ["docmedia", "/img/a/new.png", "static/img/a/new.png"],
  ["docmedia", "pathname:///img/custom/new.png", "static/img/custom/new.png"],
  ["markdown", "/files/new.png", "static/files/new.png"],
  ["video", "/video/a/new.mp4", "static/video/a/new.mp4"],
  ["video", "pathname:///en/video/custom/new.mp4", "staticLocalized/en/video/custom/new.mp4"],
])(
  "saves the article and inserts an uploaded %s attachment",
  async (insertionMode, assetUrl, assetPath) => {
    const name = assetPath.split("/").at(-1) ?? "";
    const original = vi.mocked(fetch).getMockImplementation();
    if (!original) throw new Error("Missing fixture");
    vi.mocked(fetch).mockImplementation(async (url, options) => {
      if (String(url).includes("/media?"))
        return Response.json({
          assets: (state.uploads ?? []).map(({ path }) => ({
            path,
            url: assetUrl,
            status: "upload",
            size: 5,
            usages: [],
          })),
          uploadDirectory: insertionMode === "video" ? "static/video/a" : "static/img/a",
          revision: state.revision,
          role: "editor",
          status: "open",
          locale: "ru",
        });
      return original(url, options);
    });
    class UploadRequest extends EventTarget {
      upload = new EventTarget();
      status = 200;
      responseText = JSON.stringify({ path: assetPath });
      open(_method: string, url: string) {
        const query = new URL(url, "https://cms.test").searchParams;
        expect(query.get("branch")).toBe("main");
        expect(query.get("document")).toBe("docs/a.mdx");
        expect(query.get("revision")).toBe("1");
        expect(query.get("path")).toBe(assetPath);
        expect(query.has("destination")).toBe(false);
      }
      send() {
        state.uploads = [{ path: assetPath }];
        state.revision++;
        queueMicrotask(() => this.dispatchEvent(new Event("load")));
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", UploadRequest);
    mount();
    fireEvent.change(screen.getByLabelText("Исходник документа"), {
      target: { value: "# Unsaved article" },
    });
    await click(
      insertionMode === "video"
        ? "Video"
        : insertionMode === "docmedia"
          ? "DocMedia"
          : "Вставить вложение",
    );
    const directory = screen.getByLabelText("Папка загрузки");
    const initialDirectory = insertionMode === "video" ? "static/video/a" : "static/img/a";
    expect(directory).toHaveProperty("value", initialDirectory);
    expect(screen.getByLabelText("Найти файл")).toHaveProperty("value", initialDirectory);
    if (assetPath !== "static/img/a/new.png")
      fireEvent.change(directory, {
        target: { value: assetPath.slice(0, assetPath.lastIndexOf("/")) },
      });
    expect(requests[0]).toMatchObject({
      files: [{ path: "docs/a.mdx", content: "# Unsaved article" }],
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Загрузить файлы"), {
        target: { files: [new File(["media"], name)] },
      });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("treeitem", { name }).textContent).toContain("A");
    expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
      "value",
      expect.stringContaining(
        insertionMode === "docmedia"
          ? `<DocMedia src="${assetPath.slice("static/img/".length)}" alt="new.png" />`
          : insertionMode === "video"
            ? `<Video src="${assetUrl.replace(/^pathname:\/\//, "")}" />`
            : "![new.png](pathname:///files/new.png)",
      ),
    );
    const calls = vi.mocked(fetch).mock.calls.length;
    await click(name);
    expect(
      vi
        .mocked(fetch)
        .mock.calls.slice(calls)
        .some(([url]) => String(url).includes("workbench?") && String(url).includes("path=")),
    ).toBe(false);
    const preview =
      insertionMode === "video"
        ? screen.getByLabelText(`Видео ${name}`)
        : screen.getByRole("img", { name });
    expect(preview?.getAttribute("src")).toContain(
      `/assets?branch=main&path=${encodeURIComponent(assetPath)}`,
    );
  },
);
it("opens a replacement upload from the draft instead of downloading the old Git binary", async () => {
  state.repositoryPaths = ["logo.png"];
  state.uploads = [{ path: "logo.png" }];
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="logo.png"
    />,
  );
  expect(screen.getByRole("treeitem", { name: "logo.png" }).textContent).toContain("M");
  expect(screen.getByRole("link", { name: "Скачать файл" }).getAttribute("href")).toContain(
    "/assets?",
  );
  expect(
    vi
      .mocked(fetch)
      .mock.calls.some(
        ([url]) => String(url).includes("workbench?") && String(url).includes("path="),
      ),
  ).toBe(false);
});

it.each([false, true])(
  "opens MP4 with playback controls (draft replacement: %s)",
  async (draft) => {
    const path = "static/video/demo.mp4";
    state.repositoryPaths = [path];
    state.uploads = draft ? [{ path }] : [];
    vi.mocked(fetch).mockImplementation(async () => Response.json({ content: null }));
    await act(async () => {
      render(
        <Workbench
          projectId="project"
          projectName="Docs"
          branch="main"
          initial={state}
          initialPath={path}
        />,
      );
    });
    const video = screen.getByLabelText("Видео demo.mp4") as HTMLVideoElement;
    expect(video.controls).toBe(true);
    expect(video.getAttribute("src")).toBe(
      "/api/projects/project/assets?branch=main&path=static%2Fvideo%2Fdemo.mp4&revision=0",
    );
    expect(screen.getByRole("button", { name: "Заменить файл" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Скачать файл" })).toBeTruthy();
  },
);

it("saves the open draft before a dropped article and reveals its branch change", async () => {
  mount();
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Исходник документа"), {
      target: { value: "# My draft" },
    });
  });
  const file = new File(["# Uploaded\r\n"], "uploaded.md");
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => new TextEncoder().encode("# Uploaded\r\n").buffer,
  });
  await act(async () => {
    fireEvent.drop(screen.getByRole("treeitem", { name: "docs" }), {
      dataTransfer: { types: ["Files"], files: [file] },
    });
  });
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    expectedRevision: 0,
    files: [{ path: "docs/a.mdx", content: "# My draft" }],
  });
  expect(requests[1]).toMatchObject({
    branch: "main",
    expectedRevision: 1,
    files: [{ path: "docs/uploaded.md", content: "# Uploaded\r\n", createOnly: true }],
  });
  expect(screen.getByRole("treeitem", { name: "uploaded.md" }).dataset.status).toBe("add");
  expect((screen.getByLabelText("Исходник документа") as HTMLTextAreaElement).value).toBe(
    "# My draft",
  );
});

it("reports unavailable browser storage and can discard its recovery copy", async () => {
  writeDraft(draftKey("project", "main", "docs/a.mdx"), "Recovered", "# Первый\n<Widget />");
  mount();
  await click("Удалить резервную копию");
  expect(readDraft(draftKey("project", "main", "docs/a.mdx"))).toBeUndefined();

  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Unsaved" } });
  expect(screen.getByText(/Не удалось сохранить резервную копию/)).toBeTruthy();
  await click("Закрыть");
  expect(screen.queryByText(/Не удалось сохранить резервную копию/)).toBeNull();
  storage.mockRestore();
});

it("filters unrelated refresh events and refreshes status when the tab becomes visible", async () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  mount();
  await act(async () => {});
  const calls = vi.mocked(fetch).mock.calls.length;
  window.dispatchEvent(new CustomEvent("pushdocs:refresh", { detail: { projectId: "other" } }));
  window.dispatchEvent(
    new CustomEvent("pushdocs:refresh", { detail: { payload: { branch: "other" } } }),
  );
  window.dispatchEvent(
    new CustomEvent("pushdocs:refresh", {
      detail: { type: "files.staged", revision: 0 },
    }),
  );
  expect(vi.mocked(fetch).mock.calls).toHaveLength(calls);
  document.dispatchEvent(new Event("visibilitychange"));
  await act(async () => {});
  expect(
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("file-statuses")),
  ).toHaveLength(2);
});

it("loads the initially selected lazy file and rejects malformed file responses", async () => {
  if (!state.files[1]) throw new Error("Missing fixture");
  state.files[1] = { ...state.files[1], content: "", baseContent: "", loaded: false };
  state.repositoryPaths.push("src/bad.ts");
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("path=docs%2Fb.md"))
      return Response.json({
        content: "# Lazy",
        file: { ...state.files[1], content: "# Lazy", baseContent: "# Lazy", loaded: true },
      });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="docs/b.md"
    />,
  );
  await act(async () => {});
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Lazy");

  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ content: 42 }));
  await click("src");
  await click("bad.ts");
  expect(screen.getByRole("alert").textContent).toContain("Не удалось прочитать файл");
});

it("handles file actions, invalid renames, and navigator clipboard failures", async () => {
  const clipboard = vi.fn().mockRejectedValue(new Error("denied"));
  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
  mount();
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: "a.mdx" }));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Копировать путь" })));
  expect(screen.getByText("Путь файла: docs/a.mdx")).toBeTruthy();
  await click("Закрыть");

  await act(async () => fireEvent.contextMenu(screen.getByRole("treeitem", { name: "a.mdx" })));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Переименовать" })));
  fireEvent.change(screen.getByLabelText("Имя файла"), { target: { value: "nested/name.mdx" } });
  await click("Применить");
  expect(screen.getByRole("alert").textContent).toContain("без пути");
  fireEvent.change(screen.getByLabelText("Имя файла"), { target: { value: "a.mdx" } });
  await click("Применить");
  expect(screen.queryByRole("dialog")).toBeNull();

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Поиск" })));
  expect(document.activeElement).toBe(screen.getByLabelText("Поиск файлов"));
  fireEvent.keyDown(window, { key: "p", ctrlKey: true });
  expect(screen.getByRole("region", { name: "Поиск по проекту" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  await click("Файлы");
});

it("resizes the explorer with pointer controls", () => {
  mount();
  const separator = screen.getByRole("separator", { name: "Ширина проводника" });
  const captured = new Set<number>();
  separator.setPointerCapture = (id) => captured.add(id);
  separator.hasPointerCapture = (id) => captured.has(id);
  separator.releasePointerCapture = (id) => captured.delete(id);
  vi.spyOn(separator.parentElement as HTMLElement, "getBoundingClientRect").mockReturnValue({
    left: 20,
  } as DOMRect);
  fireEvent.keyDown(separator, { key: "Enter" });
  const pointer = (type: string, pointerId: number, clientX = 0) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      pointerId: { value: pointerId },
      clientX: { value: clientX },
    });
    fireEvent(separator, event);
  };
  pointer("pointerdown", 7);
  pointer("pointermove", 7, 470);
  expect(separator.getAttribute("aria-valuenow")).toBe("450");
  pointer("pointerup", 7);
  pointer("pointermove", 7, 500);
  expect(separator.getAttribute("aria-valuenow")).toBe("450");
});

it("finishes a queued background Git refresh without blocking the editor", async () => {
  mocks.backgroundSync.mockResolvedValueOnce("background-job");
  mocks.status
    .mockResolvedValueOnce({ status: "queued" })
    .mockResolvedValueOnce({ status: "done" });
  mount();
  await act(async () => {});
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "# Первый\n<Widget />",
  );
  await tick(2000);
  expect(mocks.status).toHaveBeenLastCalledWith("project", "background-job");
  expect(screen.queryByText(/Получаем изменения/)).toBeNull();
});

it("copies and replaces an uploaded attachment", async () => {
  state.repositoryPaths = ["static/img/logo.png"];
  state.uploads = [{ path: "static/img/logo.png" }];
  const clipboard = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("/media?"))
      return Response.json({
        assets: [],
        revision: 0,
        role: "editor",
        status: "open",
        locale: "ru",
      });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="static/img/logo.png"
    />,
  );
  await click("Копировать ссылку");
  expect(clipboard).toHaveBeenCalled();
  expect(screen.getByText("Ссылка скопирована")).toBeTruthy();
  await click("Заменить файл");
  expect(screen.getByRole("dialog")).toBeTruthy();
});

it("groups binary file actions and confirms deletion with a result dialog", async () => {
  state.repositoryPaths = ["static/img/photo.jpg"];
  state.uploads = [{ path: "static/img/photo.jpg" }];
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="static/img/photo.jpg"
    />,
  );

  const actions = screen.getByRole("button", { name: "Заменить файл" }).parentElement;
  expect(Array.from(actions?.children ?? []).map((item) => item.textContent?.trim())).toEqual([
    "Заменить файл",
    "Скачать файл",
    "Копировать ссылку",
    "Удалить файл",
  ]);
  expect(screen.queryByText("Только чтение")).toBeNull();
  expect(screen.getByRole("button", { name: "Удалить файл" }).className).toContain(
    "wb-danger-button",
  );

  await click("Удалить файл");
  expect(screen.getByRole("heading", { name: "Удалить файл" })).toBeTruthy();
  expect(screen.getByText(/будет помечен для удаления/)).toBeTruthy();
  expect(screen.getByText("Возможные ссылки в документах: 1.")).toBeTruthy();
  await click("Подтвердить удаление");
  expect(requests.at(-1)).toMatchObject({
    files: [{ path: "static/img/photo.jpg", content: null }],
  });
  expect(screen.getByRole("heading", { name: "Файл отмечен для удаления" })).toBeTruthy();
  expect(screen.getByText(/добавлен в изменения ветки/).textContent).toContain(
    "static/img/photo.jpg",
  );
  await click("Готово");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("reports invalid media configuration and an unsuccessful Git status response", async () => {
  state.config.media = { components: {}, images: { directory: "../{name}", publicUrl: "/img" } };
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("file-statuses"))
      return Response.json({ error: "comparison failed" }, { status: 500 });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  mount();
  await act(async () => {});
  expect(screen.getByLabelText(/Не удалось получить изменения из Git/)).toBeTruthy();
});

it.each([
  ["failed.md", { error: "read failed" }, 500, "read failed"],
  ["malformed.md", { content: 42 }, 200, "Не удалось прочитать файл"],
] as const)("reports a failed initial lazy load for %s", async (path, body, status, message) => {
  state.repositoryPaths = [path];
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes(`path=${encodeURIComponent(path)}`))
      return Response.json(body, { status });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath={path}
    />,
  );
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toContain(message);
});

it("loads a repository-only text file and ignores its late response after unmount", async () => {
  state.repositoryPaths = ["raw.md"];
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("path=raw.md")) return Response.json({ content: "# Raw" });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  const loaded = render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="raw.md"
    />,
  );
  await act(async () => {});
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Raw");
  loaded.unmount();

  let release: ((response: Response) => void) | undefined;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("path=raw.md"))
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  const late = render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="raw.md"
    />,
  );
  await act(async () => {});
  late.unmount();
  await act(async () => release?.(Response.json({ content: "late" })));
});

it("keeps the current dialog when the quick-open shortcut is pressed", async () => {
  mount();
  await click("Новая папка");
  expect(screen.getByRole("dialog").textContent).toContain("Новая папка");
  fireEvent.keyDown(window, { key: "p", ctrlKey: true });
  expect(screen.getByRole("dialog").textContent).toContain("Новая папка");
});

it("requires a successful save before mutating files or creating a branch", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Dirty" } });
  await click("Удалить документ");
  vi.mocked(fetch).mockRejectedValueOnce(new Error("save failed"));
  await click("Подтвердить удаление");
  expect(screen.getByRole("alert").textContent).toContain("Нет связи");
  expect(requests).toHaveLength(0);

  cleanup();
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Dirty" } });
  await click("Новая ветка");
  vi.mocked(fetch).mockRejectedValueOnce(new Error("save failed"));
  const branchForm = screen.getByRole("dialog").querySelector("form");
  expect(branchForm).toBeTruthy();
  await act(async () => fireEvent.submit(branchForm as HTMLFormElement));
  expect(mocks.push).not.toHaveBeenCalled();
});

it("enters merge mode when retry finds a third version", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), { target: { value: "Local" } });
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
  await tick();
  if (!state.files[0]) throw new Error("Missing fixture");
  state.files[0].content = "Remote";
  await click("Повторить сохранение");
  expect(screen.getByText("Автосохранение остановлено")).toBeTruthy();
});

it("renders reader, submitting, and empty workbench states", async () => {
  state.role = "reader";
  mount();
  expect(screen.getByText(/роль читателя/)).toBeTruthy();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  cleanup();

  state.role = "editor";
  state.status = "submitting";
  mount();
  expect(screen.getByText(/после завершения отправки/)).toBeTruthy();
  cleanup();

  state.status = "open";
  state.files = [];
  state.repositoryPaths = [];
  mount();
  expect(screen.getByRole("heading", { name: "Выберите или создайте документ" })).toBeTruthy();
});

it("renders local and remote deletions plus an uploaded non-image", async () => {
  if (!state.files[0]) throw new Error("Missing fixture");
  state.files[0].status = "delete";
  mount();
  expect(screen.getByText(/будет удалён при отправке/)).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  expect(screen.getByRole("region", { name: "Сравнение изменений" })).toBeTruthy();
  cleanup();

  state.files = [];
  state.repositoryPaths = ["remote.md"];
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("file-statuses"))
      return Response.json({ sha: "12345678", statuses: { "remote.md": "delete" } });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="remote.md"
    />,
  );
  await act(async () => {});
  expect(screen.getByText("Файл удалён в этой ветке.")).toBeTruthy();
  cleanup();

  state.files = [
    {
      path: "docs/a.md",
      title: "A",
      content: "# A",
      baseContent: "# A",
      locale: "ru",
      version: "current",
      status: "clean",
    },
  ];
  state.repositoryPaths = [];
  state.uploads = [{ path: "static/img/manual.pdf" }];
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="static/img/manual.pdf"
    />,
  );
  expect(screen.getByText("Скачать файл").getAttribute("href")).toContain("/assets?");
});

it("uses shared operations, receives live text and flushes them before switching documents", async () => {
  const Y = await import("yjs");
  state.collaboration = true;
  const originalFetch = vi.mocked(fetch).getMockImplementation();
  if (!originalFetch) throw new Error("Missing fetch fixture");
  const documents = new Map(
    state.files.map((file) => {
      const doc = new Y.Doc();
      doc.getText("source").insert(0, file.content);
      return [file.path, doc];
    }),
  );
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (!String(url).endsWith("/collaboration")) return originalFetch(url, options);
    const input = JSON.parse(String(options?.body));
    const doc = documents.get(input.path);
    if (!doc) throw new Error("Unknown document");
    if (input.update) {
      Y.applyUpdate(doc, Buffer.from(input.update, "base64"));
      state.revision++;
    }
    const file = state.files.find((file) => file.path === input.path);
    if (file) file.content = doc.getText("source").toString();
    return Response.json({
      epoch: input.path,
      content: doc.getText("source").toString(),
      revision: state.revision,
      vector: Buffer.from(Y.encodeStateVector(doc)).toString("base64"),
      update: Buffer.from(
        Y.encodeStateAsUpdate(doc, input.vector ? Buffer.from(input.vector, "base64") : undefined),
      ).toString("base64"),
    });
  });
  mount();
  await tick();
  const editor = screen.getByLabelText("Исходник документа");
  expect(editor).toHaveProperty("readOnly", false);
  fireEvent.change(editor, { target: { value: "Local\n# Первый\n<Widget />" } });
  const remote = documents.get("docs/a.mdx");
  remote?.getText("source").insert(remote.getText("source").length, "\nRemote");
  await tick();
  expect(editor).toHaveProperty("value", "Local\n# Первый\n<Widget />\nRemote");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.change(editor, { target: { value: "Final\nLocal\n# Первый\n<Widget />\nRemote" } });
  await click("b.md");
  await tick();
  expect(remote?.getText("source").toString()).toBe("Final\nLocal\n# Первый\n<Widget />\nRemote");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Второй");
  expect(requests.filter((request) => request.action === "files")).toHaveLength(0);
  for (const doc of documents.values()) doc.destroy();
});

it("shows the selected document's unread count in the comments button and caps its visual badge at 99+", () => {
  mocks.comments.mockReturnValue({ comments: [], unreadCount: 123, error: "", refresh: vi.fn() });
  mount();
  const button = screen.getByRole("button", { name: /Комментарии 123 непрочитанных/ });
  expect(button.textContent).toContain("99+");
  expect(mocks.comments).toHaveBeenCalledWith({
    projectId: "project",
    branch: "main",
    path: "docs/a.mdx",
    active: false,
  });
});

it("updates comment state through its own controller without reloading the editor for comment events", async () => {
  mount();
  await act(async () => {});
  vi.mocked(fetch).mockClear();
  await act(async () => {
    for (const type of ["comment.created", "comments.read"])
      window.dispatchEvent(
        new CustomEvent("pushdocs:refresh", {
          detail: {
            type,
            projectId: "project",
            payload: { branch: "main", documentPath: "docs/a.mdx" },
          },
        }),
      );
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "# Первый\n<Widget />",
  );
});

it("saves pending editor changes before a sidebar branch switch", async () => {
  mount();
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "unsaved before switching" },
  });
  const event = new CustomEvent("pushdocs:branch-switch", {
    cancelable: true,
    detail: {
      projectId: "project",
      branch: "release/2",
      href: "/projects/project/documents?branch=release%2F2",
    },
  });
  await act(async () => {
    window.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(state.files[0]?.content).toBe("unsaved before switching");
  expect(mocks.push).toHaveBeenCalledWith("/projects/project/documents?branch=release%2F2");
  expect(sessionStorage.getItem("pushdocs:branch:project")).toBe("release/2");
});
it("explains blocked deletion in the explorer before opening a confirmation", async () => {
  state.repositoryPaths = ["scripts/setup.sh"];
  render(<Workbench projectId="project" projectName="Docs" branch="main" initial={state} />);
  await act(async () => {
    fireEvent.click(screen.getByRole("treeitem", { name: "scripts" }));
  });
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: "setup.sh" }));
  const remove = screen.getByRole("menuitem", { name: /Удалить файл/ });
  expect(remove).toHaveProperty("disabled", true);
  expect(remove.title).toBe("Удаление запрещено настройками проекта");
  fireEvent.click(remove);
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("does not confirm media deletion while its usage check fails and offers a retry", async () => {
  state.uploads = [{ path: "static/img/photo.jpg" }];
  const original = vi.mocked(fetch).getMockImplementation();
  let fail = true;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("/media?") && fail)
      return Response.json({ error: "Offline" }, { status: 500 });
    return original?.(url, options) as Promise<Response>;
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={state}
      initialPath="static/img/photo.jpg"
    />,
  );
  await click("Удалить файл");
  expect(screen.getByRole("button", { name: "Подтвердить удаление" })).toHaveProperty(
    "disabled",
    true,
  );
  expect(requests).toHaveLength(0);
  fail = false;
  await click("Повторить проверку");
  expect(screen.getByText("Возможные ссылки в документах: 1.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Подтвердить удаление" })).toHaveProperty(
    "disabled",
    false,
  );
});
it.each(["static/img/photo.jpg", "docs/new.md"])(
  "removes an uncommitted file without a staged-deletion result or an open tab: %s",
  async (path) => {
    const image = path.endsWith(".jpg");
    if (image) state.uploads = [{ path }];
    else {
      const source = state.files[0];
      if (!source) throw new Error("Missing fixture");
      state.files.push({ ...source, path, content: "# New", baseContent: "", status: "add" });
    }
    const original = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (url, options) => {
      if (options?.body && JSON.parse(String(options.body)).files?.[0]?.content === null) {
        state.uploads = [];
        state.files = state.files.filter((file) => file.path !== path);
        state.revision++;
        return Response.json({ saved: true });
      }
      if (!original) throw new Error("Missing fixture");
      return original(url, options);
    });
    render(
      <Workbench
        projectId="project"
        projectName="Docs"
        branch="main"
        initial={state}
        initialPath={path}
      />,
    );
    await click(image ? "Удалить файл" : "Удалить документ");
    expect(screen.queryByText(/помечен для удаления|До отправки в Git/)).toBeNull();
    await click("Подтвердить удаление");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Файл удалён");
    expect(screen.queryByRole("treeitem", { name: path.split("/").at(-1) })).toBeNull();
    expect(screen.queryByRole("tab", { name: path.split("/").at(-1) })).toBeNull();
  },
);

it("reloads the selected document after an explicit Git refresh", async () => {
  mocks.start.mockResolvedValue("refresh-job");
  mocks.status.mockResolvedValue({ status: "done" });
  mount();
  await act(async () => {});
  const first = state.files[0];
  if (!first) throw new Error("Missing test document");
  first.content = "# Updated upstream";
  first.baseContent = "# Updated upstream";
  state.sha = "updated-head";
  await click("Обновить файлы");
  expect(mocks.start).toHaveBeenCalledWith({ projectId: "project", branch: "main" });
  expect(
    screen.getByRole("textbox", { name: "Исходник документа" }).getAttribute("readonly"),
  ).toBeNull();
  expect(
    (screen.getByRole("textbox", { name: "Исходник документа" }) as HTMLTextAreaElement).value,
  ).toBe("# Updated upstream");
});

it("places branch conflicts below the documents header while keeping the editor available", async () => {
  const view = render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={structuredClone(state)}
      branchConflictNotice={<p>Конфликтующие файлы: docs/a.mdx</p>}
    />,
  );
  await act(async () => {});
  const header = view.container.querySelector(".wb-header");
  expect(header?.nextElementSibling?.classList.contains("wb-branch-conflicts")).toBe(true);
  expect(header?.nextElementSibling?.textContent).toContain("docs/a.mdx");
  expect(screen.getByRole("textbox", { name: "Исходник документа" })).toBeTruthy();
});

it("invalidates read-only file contents after refreshing from Git", async () => {
  state.repositoryPaths = ["raw.md"];
  let contents = "# Before refresh";
  const original = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("path=raw.md")) return Response.json({ content: contents });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  render(
    <Workbench
      projectId="project"
      projectName="Docs"
      branch="main"
      initial={structuredClone(state)}
      initialPath="raw.md"
    />,
  );
  await act(async () => {});
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Before refresh");
  contents = "# Updated in Git";
  await click("Обновить файлы");
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Updated in Git");
});

it("saves pending text and pauses editing until Git refresh and document reload finish", async () => {
  let finish: ((job: { status: string }) => void) | undefined;
  mocks.status.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  mount();
  await act(async () => {});
  fireEvent.change(screen.getByLabelText("Исходник документа"), {
    target: { value: "Saved before Git refresh" },
  });
  await click("Обновить файлы");
  expect(requests[0]).toMatchObject({
    action: "files",
    files: [{ path: "docs/a.mdx", content: "Saved before Git refresh" }],
  });
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  expect(screen.getByText(/Обновляем ветку из Git. Редактирование/)).toBeTruthy();
  await act(async () => finish?.({ status: "done" }));
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", false);
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty(
    "value",
    "Saved before Git refresh",
  );
});

it("restores the Git lock after navigation and keeps the merge menu in place", async () => {
  mocks.freshness.mockReturnValue({ filesCurrent: false, includesDefaultBranch: false });
  let finish: ((job: { status: string }) => void) | undefined;
  mocks.status.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const props = {
    projectId: "project",
    projectName: "Docs",
    branch: "main",
    defaultBranch: "stable",
    initial: structuredClone(state),
  };
  const first = render(<Workbench {...props} />);
  await act(async () => {});
  await click("Обновить файлы");
  expect(screen.getByText("Обновить ветку…")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Обновить ветку" })).toHaveProperty("disabled", true);
  first.unmount();
  render(<Workbench {...props} />);
  await act(async () => {});
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", true);
  expect(screen.getByText("Обновить ветку…")).toBeTruthy();
  expect(mocks.start).toHaveBeenCalledOnce();
  await act(async () => finish?.({ status: "done" }));
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("readOnly", false);
});

it("does not replace the newly selected document with a late Git refresh response for another tab", async () => {
  mount();
  await act(async () => {});
  const original = vi.mocked(fetch).getMockImplementation();
  let finish: ((response: Response) => void) | undefined;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).includes("selected=docs%2Fa.mdx") && !options?.body)
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    if (!original) throw new Error("Missing fixture");
    return original(url, options);
  });
  await click("Обновить файлы");
  await click("b.md");
  const response = structuredClone(state);
  const first = response.files[0];
  if (!first) throw new Error("Missing test document");
  first.content = "# Late upstream version";
  await act(async () => finish?.(Response.json(response)));
  expect(screen.getByLabelText("Исходник документа")).toHaveProperty("value", "# Второй");
});

it("also blocks attachment changes and deletion reversal while the Git operation is running", async () => {
  mocks.status.mockReturnValue(new Promise(() => {}));
  const first = state.files[0];
  if (!first) throw new Error("Missing test document");
  first.status = "delete";
  state.uploads = [{ path: "photo.jpg" }];
  mount();
  await act(async () => {});
  await click("Обновить файлы");
  expect(screen.getByRole("button", { name: "Отменить удаление" })).toHaveProperty(
    "disabled",
    true,
  );
  await click("photo.jpg");
  expect(screen.getByRole("button", { name: "Заменить файл" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Удалить файл" })).toHaveProperty("disabled", true);
  expect(requests).toEqual([]);
});
