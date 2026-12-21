import type { SkillFile } from './workflowGraph.ts';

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
export const ignored = /^(?:\.|node_modules$|__pycache__$|venv$|dist$|build$|coverage$)/i;
export const maxSize = 1_500_000;

export function validFile(name: string) {
  const manifest = /(?:^|\/)(?:package(?:-lock)?\.json|requirements\.txt)$/i.test(name);
  const supportedManifest = /^(?:scripts\/)?(?:package(?:-lock)?\.json|requirements\.txt)$/i.test(name);
  return name.length <= 180 && supported.test(name) && (!manifest || supportedManifest) && name.split('/').length <= 9 &&
    name.split('/').every(part => part && !ignored.test(part) && !/[ .]$|[\\:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(part) &&
      !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9]|conversation-notes|credentials|secrets?)(?:\.|$)/i.test(part));
}

export function validSkillScript(name: string): boolean {
  return validFile(name) && script.test(name);
}

export function validateFiles(input: unknown): SkillFile[] {
  if (!Array.isArray(input) || !input.length || input.length > 100) throw new Error('技能目录需包含 1 至 100 个支持的文件。');
  const seen = new Set<string>();
  let size = 0;
  return input.map(file => {
    if (typeof file?.path !== 'string' || typeof file.text !== 'string' || !validFile(file.path) ||
        file.text.includes('\0') || seen.has(file.path.normalize().toLowerCase())) throw new Error('技能文件路径、格式无效或重名。');
    seen.add(file.path.normalize().toLowerCase());
    size += new TextEncoder().encode(file.text).length;
    if (size > maxSize) throw new Error('单份技能文件合计不可超过 1.5 MB。');
    if (sensitive.test(file.text) || /(?:^|\/)\.env\b/i.test(file.path))
      throw new Error('技能文件可能含明文凭据，请先移除。');
    return { path: file.path as string, text: file.text as string };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function describeSkillFiles(input: unknown) {
  const files = validateFiles(input);
  const { name, markdown } = parseSkillText(files.find(f => f.path === 'SKILL.md')?.text ?? '');
  const entries = files.map(f => f.path).filter(p => script.test(p));
  const dependencies = files.map(f => f.path).filter(p => /^(?:scripts\/)?(?:requirements\.txt|package\.json)$/.test(p));
  if (files.some(file => file.path.endsWith('package-lock.json') && !dependencies.includes(file.path.replace('package-lock.json','package.json'))))
    throw new Error('请为 package-lock.json 提供同目录的 package.json。');
  return { name, markdown, files, entries, dependencies };
}
