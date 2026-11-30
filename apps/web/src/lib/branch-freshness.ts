import type { BranchUpdateStrategy } from "@pushdocs/contracts";

export interface BranchFreshness {
  remoteSha: string | null;
  defaultBranch: string;
  defaultHeadSha: string | null;
  includesDefaultBranch: boolean | null;
  conflictReference?: string | null;
  conflictUpdate?: {
    reviewId: string;
    expectedHeadSha: string;
    expectedStrategy: BranchUpdateStrategy;
  };
  updateInProgress?: boolean;
}

export function branchFreshnessHref(projectId: string, branch: string) {
  return `/api/projects/${projectId}/branch-freshness?${new URLSearchParams({ branch })}`;
}
