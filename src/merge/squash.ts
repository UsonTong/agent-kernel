import { withKernelGit } from '../handoff/git.js';

export interface SquashMergeQuery {
  repoPath: string;
  sourceCommit: string;
  targetCommit: string;
  tempRoot?: string;
}

export async function isSquashMerged(query: SquashMergeQuery): Promise<boolean> {
  return withKernelGit(query.tempRoot, async (git) => {
    const path = query.repoPath;
    const [source, target] = await Promise.all([git.commitOid(path, query.sourceCommit), git.commitOid(path, query.targetCommit)]);
    if (await git.isAncestor(path, source, target)) return true;
    const base = (await git.run(path, ['merge-base', source, target])).trim();
    const tree = (await git.run(path, ['rev-parse', `${source}^{tree}`])).trim();
    if (tree === (await git.run(path, ['rev-parse', `${base}^{tree}`])).trim()) return false;
    // Flatten the entire source branch into one patch with the fork point as its parent.
    const synthetic = (await git.run(path, ['commit-tree', tree, '-p', base, '-m', 'Compare flattened task patch'])).trim();
    const comparison = await git.run(path, ['cherry', target, synthetic, base]);
    return comparison.split(/\r?\n/).some((line) => line === `- ${synthetic}`);
  });
}
