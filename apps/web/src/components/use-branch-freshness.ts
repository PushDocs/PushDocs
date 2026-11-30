"use client";

import { domainEvents } from "@pushdocs/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { type BranchFreshness, branchFreshnessHref } from "@/lib/branch-freshness";
import { realtimeEvents } from "@/lib/realtime-events";

export function useBranchFreshness({
  projectId,
  branch,
  headSha,
  remoteHeadSha,
  defaultBranch,
  enabled = true,
}: {
  projectId: string;
  branch: string;
  headSha?: string;
  remoteHeadSha?: string | null;
  defaultBranch?: string;
  enabled?: boolean;
}) {
  const scope = JSON.stringify([projectId, branch, headSha, remoteHeadSha, defaultBranch, enabled]);
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const controller = useRef<AbortController | null>(null);
  const [snapshot, setSnapshot] = useState<{
    scope: string;
    checking: boolean;
    data: BranchFreshness | null;
  }>();
  const refresh = useCallback(async () => {
    if (!enabled || !headSha || activeScope.current !== scope) return;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setSnapshot({ scope, checking: true, data: null });
    let data: BranchFreshness | null = null;
    try {
      const response = await fetch(branchFreshnessHref(projectId, branch), {
        cache: "no-store",
        signal: request.signal,
      });
      if (response.ok) data = await response.json();
    } catch {
      // Unknown freshness exposes a check action, never a claim that the branch is current.
    }
    if (!request.signal.aborted && activeScope.current === scope)
      setSnapshot({ scope, checking: false, data });
  }, [projectId, branch, headSha, scope, enabled]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const onSynchronize = (event: Event) => {
      const detail = event instanceof CustomEvent ? event.detail : undefined;
      if (
        detail?.type === domainEvents.branchSynchronized &&
        detail.projectId === projectId &&
        (detail.payload?.branch === branch || detail.payload?.branch === defaultBranch)
      )
        void refresh();
    };
    window.addEventListener(realtimeEvents.refresh, onSynchronize);
    return () => {
      controller.current?.abort();
      window.removeEventListener(realtimeEvents.refresh, onSynchronize);
    };
  }, [projectId, branch, defaultBranch, enabled, refresh]);

  const current = snapshot?.scope === scope ? snapshot : undefined;
  const data = current?.data;
  return {
    remoteMissing: enabled && data?.remoteSha === null,
    filesCurrent:
      enabled && headSha && typeof data?.remoteSha === "string" && data.remoteSha
        ? data.remoteSha === headSha
        : null,
    includesDefaultBranch:
      enabled && typeof data?.includesDefaultBranch === "boolean"
        ? data.includesDefaultBranch
        : null,
    defaultBranch: data?.defaultBranch ?? defaultBranch,
    checking: current?.checking ?? false,
    conflictReference: data?.conflictReference ?? null,
    conflictUpdate: data?.conflictUpdate,
    updateInProgress: data?.updateInProgress ?? false,
    refresh,
  };
}
