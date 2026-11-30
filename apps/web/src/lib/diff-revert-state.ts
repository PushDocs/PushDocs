import {
  buildTextDiff,
  type DiffLine,
  prepareDiffRevert,
  type RevertEdit,
} from "@/components/text-diff";

export type { RevertEdit } from "@/components/text-diff";
export interface RevertedBlock {
  id: string;
  index: number;
  start: number;
  end: number;
}
export const revertConflictMessage =
  "Фрагмент изменился. Не удалось вернуть изменения без потери более свежих правок.";
// Inverse edits are measured in the result of the canonical rollback, including
// empty ranges for removed additions. No second diff can relocate blank lines.
export function revertEdits(lines: DiffLine[], selectedIds: number[]): RevertEdit[] {
  return prepareDiffRevert(lines, selectedIds).edits;
}

export function textEdits(from: string, to: string): RevertEdit[] {
  const diff = buildTextDiff(from, to);
  if (!diff) throw new Error(revertConflictMessage);
  return revertEdits(
    diff.lines,
    diff.lines.filter((line) => line.kind !== "context").map((line) => line.id),
  );
}

export function moveRevertRange(range: { start: number; end: number }, changes: RevertEdit[]) {
  let shift = 0;
  for (const change of changes) {
    const overlaps =
      range.start === range.end && change.start === change.end
        ? range.start === change.start
        : range.start === range.end
          ? change.start < range.start && change.end > range.start
          : change.start === change.end
            ? change.start > range.start && change.start < range.end
            : change.start < range.end && change.end > range.start;
    if (overlaps) return undefined;
    if (change.end <= range.start) shift += change.text.length - (change.end - change.start);
  }
  return { start: range.start + shift, end: range.end + shift };
}

export function applyRevertEdits(
  after: string | null,
  current: string | null,
  priorExists: boolean,
  edits: RevertEdit[],
) {
  if ((after === null && current !== null) || (!priorExists && after !== current))
    throw new Error(revertConflictMessage);
  const source = after ?? "";
  const value = current ?? "";
  const changes = source === value ? [] : textEdits(source, value);
  const moved = edits.map((edit) => {
    const range = moveRevertRange(edit, changes);
    if (!range || source.slice(edit.start, edit.end) !== value.slice(range.start, range.end))
      throw new Error(revertConflictMessage);
    return { ...range, text: edit.text };
  });
  let result = value;
  for (const edit of moved.sort((a, b) => b.start - a.start))
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return priorExists ? result : null;
}
