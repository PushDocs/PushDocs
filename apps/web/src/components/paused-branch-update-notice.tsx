"use client";

import { BranchUpdateStrategy } from "@pushdocs/contracts";
import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState } from "react";
import { cancelRebaseUpdateAction } from "@/app/conflict-actions";
import { projectChangesHref } from "@/lib/project-paths";
import { BranchNotice } from "./branch-notice";
import { conflictInspectionStore } from "./conflict-inspection";
import {
  branchConflictLabels,
  branchUpdateCancelLabels,
  rebaseCancelLabels,
} from "./git-operation-labels";
import { GitOperationKind, gitOperationKey, gitOperationStore } from "./git-operation-store";

export function PausedBranchUpdateNotice({
  projectId,
  reviewId,
  branch,
  operationId,
  conflictId,
  strategy,
  canResolve,
  canWrite,
}: {
  projectId: string;
  reviewId: string;
  branch: string;
  operationId: string;
  conflictId: string;
  strategy: BranchUpdateStrategy;
  canResolve: boolean;
  canWrite: boolean;
}) {
  const router = useRouter();
  const isRebase = strategy === BranchUpdateStrategy.Rebase;
  const label = isRebase ? "Приостановленный rebase" : "Приостановленное обновление";
  const cancelLabels = isRebase ? rebaseCancelLabels : branchUpdateCancelLabels;
  const [error, cancel, pending] = useActionState(async () => {
    if (!canWrite) return "";
    try {
      await cancelRebaseUpdateAction(projectId, operationId, conflictId);
      conflictInspectionStore.invalidate(projectId, reviewId);
      const key = gitOperationKey(projectId, branch, GitOperationKind.UpdateBranch);
      const task = gitOperationStore.getSnapshot(key);
      if (task?.jobId === operationId) gitOperationStore.acknowledge(key, task);
      router.refresh();
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : cancelLabels.error;
    }
  }, "");

  return (
    <BranchNotice
      label={label}
      title={
        canResolve
          ? branchConflictLabels.title
          : isRebase
            ? "Rebase приостановлен"
            : "Обновление приостановлено"
      }
      action={
        <>
          {canResolve && canWrite && !pending ? (
            <Link
              className="pd-button pd-button--primary"
              href={projectChangesHref(projectId, { branch, resolve: reviewId })}
            >
              {branchConflictLabels.action}
            </Link>
          ) : null}
          <form action={cancel}>
            <button
              className="pd-button pd-button--secondary"
              type="submit"
              disabled={!canWrite || pending}
              aria-busy={pending}
            >
              {pending ? <LoaderCircle className="spin" aria-hidden size={15} /> : null}
              {pending ? cancelLabels.busy : cancelLabels.idle}
            </button>
          </form>
        </>
      }
      message={
        error ? (
          <p role="alert">{error}</p>
        ) : !canResolve ? (
          <p>
            {isRebase
              ? "Отмените rebase, чтобы продолжить работу с веткой."
              : "PR / MR закрыт или недоступен. Отмените обновление, чтобы продолжить работу с веткой."}
          </p>
        ) : undefined
      }
    />
  );
}
