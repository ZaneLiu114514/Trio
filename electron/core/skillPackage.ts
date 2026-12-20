import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HubDatabase } from './db.ts';
import type { NodeSkill, SkillFile } from './workflowGraph.ts';

export const sensitive = /(?:-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}|Bearer\s+[\w.+/=-]{12,}|(?:password|api[_-]?key|token|secret|密码|密钥)["']?\s*[:=：]\s*["']?[\w+./=-]{8,})/i;

export function parseSkillText(text: string) {
  if (typeof text !== 'string' || text.length > 32_000 || !text.trim() || text.includes('\0'))
    throw new Error('请导入 1 至 32,000 字符的 Markdown 文本。');
  const markdown = text.replace(/\r\n?/g, '\n').trim();
  if (sensitive.test(markdown)) throw new Error('Skill 可能含明文凭据，请移除后再导入。');
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(markdown);
  const body = markdown.slice(front?.[0].length ?? 0).trim();
  if (!body) throw new Error('Skill 缺少正文。');
  const title = /^name:[ \t]*(.+)$/im.exec(front?.[1] ?? '')?.[1].trim().replace(/^['"]|['"]$/g, '')
    || /^#+[ \t]+(.+)$/m.exec(body)?.[1] || body.split('\n')[0];
  const name = title.trim().slice(0, 100);
  return { name, markdown };
}

const script = /^scripts\/.+\.(?:py|js|mjs|cjs|ps1|sh)$/i;
const supported = /^(?:SKILL\.md|package(?:-lock)?\.json|requirements\.txt|(?:scripts|references|assets|templates)\/.+\.(?:py|js|mjs|cjs|ps1|sh|txt|md|json|ya?ml|csv|tsv|toml|css|html|svg|j2))$/;
const ignored = /^(?:\.|node_modules$|__pycache__$|venv$|dist$|build$|coverage$)/i;
const maxSize = 1_500_000;

function validFile(name: string) {
  const manifest = /(?:^|\/)(?:package(?:-lock)?\.json|requirements\.txt)$/i.test(name);
  const supportedManifest = /^(?:scripts\/)?(?:package(?:-lock)?\.json|requirements\.txt)$/i.test(name);
  return name.length <= 180 && supported.test(name) && (!manifest || supportedManifest) && name.split('/').length <= 9 &&
    name.split('/').every(part => part && !ignored.test(part) && !/[ .]$|[\\:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(part) &&
      !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9]|conversation-notes|credentials|secrets?)(?:\.|$)/i.test(part));
}

export function validateFiles(input: unknown): SkillFile[] {
  if (!Array.isArray(input) || !input.length || input.length > 100) throw new Error('技能目录需包含 1 至 100 个支持的文件。');
  const seen = new Set<string>();
  let size = 0;
  return input.map(file => {
    if (typeof file?.path !== 'string' || typeof file.text !== 'string' || !validFile(file.path) ||
        file.text.includes('\0') || seen.has(file.path.normalize().toLowerCase())) throw new Error('技能文件路径、格式无效或重名。');
    seen.add(file.path.normalize().toLowerCase());
    size += Buffer.byteLength(file.text);
    if (size > maxSize) throw new Error('单份技能文件合计不可超过 1.5 MB。');
    if (sensitive.test(file.text) || /(?:^|\/)\.env\b/i.test(file.path))
      throw new Error('技能文件可能含明文凭据，请先移除。');
    return { path: file.path as string, text: file.text as string };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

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
  const files = validateFiles(input);
  const { name, markdown } = parseSkillText(files.find(f => f.path === 'SKILL.md')?.text ?? '');
  const entries = files.map(f => f.path).filter(p => script.test(p));
  const dependencies = files.map(f => f.path).filter(p => /^(?:scripts\/)?(?:requirements\.txt|package\.json)$/.test(p));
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
