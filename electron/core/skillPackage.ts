import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HubDatabase } from './db.ts';
import type { NodeSkill, SkillFile } from './workflowGraph.ts';

import { describeSkillFiles, ignored, maxSize, validFile, validateFiles } from './skillFiles.ts';
export { parseSkillText, sensitive, validateFiles } from './skillFiles.ts';

export async function readSkillDirectory(root: string) {
  const files: SkillFile[] = [];
  const dir = await fs.promises.realpath(root);
  let bytes = 0;
  async function visit(prefix: string) {
    for (const item of await fs.promises.readdir(path.join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + item.name;
      if (ignored.test(item.name) || item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (/^(scripts|assets|references|templates)(\/|$)/.test(name) && name.split('/').length < 9) await visit(name + '/');
      } else if (item.isFile() && validFile(name)) {
        const absolute = path.join(dir, name);
        const stat = await fs.promises.lstat(absolute);
        if (!stat.isFile() || stat.nlink > 1 || !((await fs.promises.realpath(absolute)).startsWith(dir + path.sep)))
          throw new Error('技能目录中包含外部链接。');
        bytes += stat.size;
        if (bytes > maxSize || files.length >= 100) throw new Error('技能超过 100 个文件或 1.5 MB。');
        const text = new TextDecoder('utf-8', { fatal:true }).decode(await fs.promises.readFile(absolute));
        files.push({ path:name, text });
      }
    }
  }
  await visit('');
  return validateFiles(files);
}

export function describePackage(input: unknown) {
  const { name, markdown, files, entries, dependencies } = describeSkillFiles(input);
  const payload = JSON.stringify(files);
  const digest = createHash('sha256').update(payload).digest('hex');
  return { name, markdown, files, entries, dependencies, digest };
}

export function runtimePath(db: HubDatabase, id: string, digest: string) {
  if (!/^pkg-[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('无效的 Skill 版本。');
  return path.join(db.skillRoot, id + '-' + digest.slice(0, 12));
}

export function skillPackages(db: HubDatabase, id?: string): NodeSkill[] {
  return db.skillPackages(id).map(row => {
    const skill = describePackage(JSON.parse(row.payload));
    if (row.digest !== skill.digest) throw new Error('本机 Skill 文件内容已变更，请重新导入。');
    const runtime = runtimePath(db, row.id, row.digest);
    const installed = !skill.dependencies.length || fs.existsSync(path.join(runtime, '.ready-' + row.digest));
    return { ...skill, source: 'directory', id: row.id, installed };
  });
}

export function importSkillPackage(db: HubDatabase, input: unknown): NodeSkill {
  const pkg = describePackage(input);
  const id = db.addSkillPackage(pkg.digest, JSON.stringify(pkg.files));
  return skillPackages(db, id)[0];
}
