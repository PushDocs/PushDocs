import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const helper = fileURLToPath(new URL("../src/private_tree.py", import.meta.url));
export const privateTreeCleanupIdentity = { uid: 65534, gid: 65534 } as const;
export const defaultPreviewCacheMaxMb = 8192;
export const privateTreeCopyBudget = defaultPreviewCacheMaxMb * 1024 * 1024;

export async function privateTreeOperation(
  operation:
    | "copy-caches"
    | "preserve-times"
    | "remove"
    | "clear-package-cache"
    | "clear-webpack-cache"
    | "remove-file"
    | "prepare-cleanup"
    | "clear",
  source: string,
  destination?: string,
  identity?: { uid: number; gid: number },
  copyBudgetBytes = privateTreeCopyBudget,
): Promise<{ complete: boolean; bytes: number }> {
  const { stdout } = await execute(
    "python3",
    [
      helper,
      operation,
      source,
      ...(operation === "prepare-cleanup"
        ? [String(privateTreeCleanupIdentity.uid), String(privateTreeCleanupIdentity.gid)]
        : destination
          ? [destination, String(copyBudgetBytes)]
          : []),
    ],
    {
      env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
      timeout: 10 * 60_000,
      maxBuffer: 1024 * 1024,
      ...(process.platform === "linux" && process.getuid?.() === 0 && identity ? identity : {}),
    },
  );
  return JSON.parse(stdout);
}

type OverlayEntry = { filename: string; content: Buffer | null };

export async function writeRuntimeOverlay(
  workspace: string,
  { uid, gid }: { uid: number; gid: number },
  entries: AsyncIterable<OverlayEntry>,
): Promise<void> {
  if (uid <= 0 || gid <= 0) throw new Error("Обновление требует изолированного пользователя");
  const operation = execute("python3", ["-I", helper, "apply-overlay", workspace], {
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
    timeout: 30_000,
    killSignal: "SIGKILL",
    ...(process.platform === "linux" && process.getuid?.() === 0 ? { uid, gid } : {}),
  });
  async function* input() {
    for await (const { filename, content } of entries) {
      yield `${JSON.stringify({ filename, size: content?.length ?? null })}\n`;
      if (content?.length) yield content;
    }
  }

  const stdin = operation.child.stdin;
  if (!stdin) {
    await operation;
    throw new Error("Не удалось открыть канал обновления файлов предпросмотра");
  }
  const [result, sent] = await Promise.allSettled([operation, pipeline(input(), stdin)]);
  if (result.status === "rejected") throw result.reason;
  if (sent.status === "rejected") throw sent.reason;
}
