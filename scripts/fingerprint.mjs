import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(args, cwd, env = process.env) {
    return execFileSync('git', args, {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
}

function tryGit(args, cwd, env = process.env) {
    try {
        return git(args, cwd, env);
    } catch {
        return null;
    }
}

/**
 * Inspects the Git repository containing `cwd` and returns canonical state
 * including the working-tree canonical SHA (`treeHash`), or `null` if not in a repo.
 */
export function getGitState(cwd = process.cwd()) {
    const rawTopLevel = tryGit(['rev-parse', '--show-toplevel'], cwd);
    const rawGitDir = tryGit(['rev-parse', '--git-dir'], cwd);
    if (!rawTopLevel || !rawGitDir) return null;

    const root = path.resolve(rawTopLevel);
    const gitDir = path.resolve(cwd, rawGitDir);
    const head = tryGit(['rev-parse', 'HEAD'], root) || 'UNBORN';
    const headTree = head === 'UNBORN' ? null : tryGit(['rev-parse', 'HEAD^{tree}'], root);
    const statusOut = tryGit(['status', '--porcelain'], root) ?? '';
    const dirty = statusOut.length > 0;

    if (!dirty && headTree) {
        return { root, gitDir, head, headTree, treeHash: headTree, dirty: false };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-idx-'));
    const tmpIndex = path.join(tmpDir, 'index');
    let treeHash;
    try {
        const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
        git(['add', '-A'], root, env);
        treeHash = git(['write-tree'], root, env);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    return { root, gitDir, head, headTree, treeHash, dirty };
}
