// factory:* labels (spec section 4, RF2, RF3; plan 004, RQ-2). The Factory creates the labels it
// uses when a repository is enabled and again at every reconciliation, if they are missing. A
// label that already exists is never changed: the repository owner may recolor or describe it.

import { recordAudit } from '../agent/audit.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient, Label } from './client.ts';
import type { RepositoryRow } from './repos.ts';

export const LABELS = {
  triaged: 'factory:triaged',
  needsInfo: 'factory:needs-info',
  ready: 'factory:ready',
  rejected: 'factory:rejected',
  planning: 'factory:planning',
  planReview: 'factory:plan-review',
  planApproved: 'factory:plan-approved',
  sensitive: 'factory:sensitive',
  p0: 'factory:p0',
  p1: 'factory:p1',
  p2: 'factory:p2',
  p3: 'factory:p3',
} as const;

export type FactoryLabel = (typeof LABELS)[keyof typeof LABELS];

/** Labels of this stage, with fixed color and description (texts in English, like the interface). */
export const FACTORY_LABELS: readonly Label[] = [
  { name: LABELS.triaged, color: 'c5def5', description: 'Factory: triaged, waiting for human validation' },
  { name: LABELS.needsInfo, color: 'fbca04', description: 'Factory: more information is needed before work can start' },
  { name: LABELS.ready, color: '0e8a16', description: 'Factory: validated by a human, ready for planning' },
  { name: LABELS.rejected, color: 'cfd3d7', description: 'Factory: will not be done (the issue is not closed automatically)' },
  { name: LABELS.planning, color: 'bfd4f2', description: 'Factory: a plan is being written for this issue' },
  { name: LABELS.planReview, color: '5319e7', description: 'Factory: plan pull request open, waiting for human review' },
  { name: LABELS.planApproved, color: '0052cc', description: 'Factory: plan approved by merging its pull request' },
  { name: LABELS.sensitive, color: 'd93f0b', description: 'Factory: sensitive change, only a human can remove this label' },
  { name: LABELS.p0, color: 'b60205', description: 'Factory priority band P0 (highest)' },
  { name: LABELS.p1, color: 'd93f0b', description: 'Factory priority band P1' },
  { name: LABELS.p2, color: 'fbca04', description: 'Factory priority band P2' },
  { name: LABELS.p3, color: 'c2e0c6', description: 'Factory priority band P3 (lowest)' },
];

/** Creates the missing factory:* labels of the repository. Returns the names created. */
export async function ensureLabels(pool: Pool, client: GitHubClient, repo: RepositoryRow): Promise<string[]> {
  const existing = new Set((await client.listRepoLabels(repo.installation_id, repo.owner, repo.name)).map((l) => l.name.toLowerCase()));
  const created: string[] = [];
  for (const label of FACTORY_LABELS) {
    if (existing.has(label.name)) continue;
    // false = created by someone else in the meantime; nothing to do.
    if (await client.createLabel(repo.installation_id, repo.owner, repo.name, label)) {
      created.push(label.name);
      await recordAudit(pool, {
        actor: 'system',
        action: 'github.write.label_created',
        repo: `${repo.owner}/${repo.name}`,
        details: { label: label.name },
      });
    }
  }
  return created;
}
