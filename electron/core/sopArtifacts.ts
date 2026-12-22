import fs from 'node:fs';
import path from 'node:path';
import type { SopPhaseStep } from './types.ts';

export function describeSopStep(step: SopPhaseStep) {
  const files = step.artifactCheckPaths;
  return '[' + step.title + '] ' + step.action + (files?.length ? '（需校验非空文件 ' + files.join('、') + '）' : '');
}

// Do not trust a model's summary as a substitute for local evidence. Keep the
// version only in memory to detect changes while an asynchronous audit runs.
export function inspectSopArtifacts(worktree: string, steps: SopPhaseStep[]) {
  const paths = new Set(steps.flatMap(step => step.artifactCheckPaths ?? []));
  const missing: string[] = [], verified: string[] = [], versions: string[] = [];
  const root = fs.realpathSync.native(worktree);
  for (const file of paths) {
    if (!file || path.win32.parse(file).root || file.split(/[\\/]/).includes('..')) {
      missing.push(file);
      continue;
    }
    try {
      const candidate = path.resolve(root, file);
      const actual = fs.realpathSync.native(candidate);
      if (actual.startsWith(root + path.sep)) {
        const stat = fs.lstatSync(candidate, { bigint: true });
        if (stat.isFile() && stat.size > 0n) {
          verified.push(file + ' (' + stat.size + ' bytes)');
          versions.push([file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'));
          continue;
        }
      }
    } catch { /* A missing or unreadable file cannot satisfy the step. */ }
    missing.push(file);
  }
  const report = !paths.size ? '未声明固定产物路径，请根据步骤和执行日志核验。'
    : missing.length ? 'MISSING_ARTIFACT 缺失、为空或不是工作树内的普通文件 ' + missing.join('、')
    : 'ALL_ARTIFACTS_OK ' + verified.join('、');
  return { ok: !missing.length, report, version: JSON.stringify([missing, versions]) };
}

export function compareSopArtifacts(before: ReturnType<typeof inspectSopArtifacts>, after: ReturnType<typeof inspectSopArtifacts>) {
  const changed = before.version !== after.version;
  return { ok: before.ok && after.ok && !changed,
    report: changed ? '审核期间产物发生变化，请重新核对。' + after.report : after.report };
}
