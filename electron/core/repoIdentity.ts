import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// Let the filesystem resolve case, Unicode spelling and directory aliases.
// A JavaScript case fold can collapse two different directories on Windows.
function directoryName(directory: string) {
  const actual = fs.realpathSync.native(directory);
  if (process.platform === 'win32') {
    // Keep a newly created folder's key stable only when the filesystem
    // confirms that the lowercase spelling points to the same directory.
    const folded = foldAscii(actual);
    try { if (fs.realpathSync.native(folded) === actual) return folded; }
    catch { /* No lowercase alias on this volume. */ }
  }
  return actual;
}

const foldAscii = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

export function repositoryKey(repoPath: string): string {
  let current = path.resolve(repoPath);
  const tail: string[] = [];
  // Settings can be edited before the directory exists. Resolve its real
  // parent and only fold ASCII in the missing Windows suffix.
  for (;;) {
    try { return 'v2:' + path.join(directoryName(current), ...tail); }
    catch {
      if (path.dirname(current) === current) return 'v2:' + path.join(current, ...tail);
      const part = path.basename(current);
      tail.unshift(process.platform === 'win32' ? foldAscii(part) : part);
      current = path.dirname(current);
    }
  }
}

const digest = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

export function sopProjectKey(repoPath: string): string {
  return digest(repoPath.trim() ? repositoryKey(repoPath) : 'v2:');
}

// Old rules and policies were stored under lossy path keys. Migrate only
// unambiguous ownership. Retain the original rows for manual recovery.
export function migrateRepositoryKeys(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM kv_settings WHERE key = 'repository_keys_v2'").get()) return;
  const paths = new Set((db.prepare('SELECT DISTINCT repo_path FROM task_runs').all() as { repo_path: string }[])
    .map(row => row.repo_path));
  const last = db.prepare("SELECT json_extract(value, '$.lastRepoPath') AS repo FROM kv_settings WHERE key = 'app_config' AND json_valid(value)").get();
  if (typeof last?.repo === 'string') paths.add(last.repo);
  // The user may have saved settings before starting the first task. Include
  // the old path itself only if the filesystem can still resolve it.
  const settings = db.prepare(`SELECT repo_path AS repo FROM repo_memories
    UNION SELECT substr(key, length('delivery_failure:') + 1) FROM kv_settings WHERE key GLOB 'delivery_failure:*'`);
  for (const row of settings.all()) {
    if (typeof row.repo === 'string' && path.isAbsolute(row.repo) && fs.existsSync(row.repo)) paths.add(row.repo);
  }
  const memories = new Map<string, string | null>();
  const policies = new Map<string, string | null>();
  const record = (keys: Map<string, string | null>, old: string, key: string) => {
    keys.set(old, !keys.has(old) || keys.get(old) === key ? key : null);
  };
  for (const repo of paths) {
    if (!repo || !path.isAbsolute(repo)) continue;
    const resolved = path.resolve(repo);
    const key = repositoryKey(resolved);
    record(memories, resolved.replace(/[\\/]+$/, '').toLowerCase(), key);
    record(policies, process.platform === 'win32' ? resolved.toLowerCase() : resolved, key);
  }
  const memory = db.prepare('INSERT OR IGNORE INTO repo_memories SELECT ?, updated_at, rules_json FROM repo_memories WHERE repo_path = ?');
  const policy = db.prepare('INSERT OR IGNORE INTO kv_settings SELECT ?, value FROM kv_settings WHERE key = ?');
  const projects = new Map<string, string>();
  const sop = db.prepare("UPDATE sop_playbooks SET payload_json = json_set(payload_json, '$.projectKey', ?) WHERE id = ?");
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [old, key] of memories) if (key) memory.run(key, old);
    for (const [old, key] of policies) {
      if (!key) continue;
      policy.run('delivery_failure:' + key, 'delivery_failure:' + old);
      projects.set(digest(old), digest(key));
    }
    for (const row of db.prepare("SELECT id, json_extract(payload_json, '$.projectKey') AS project FROM sop_playbooks WHERE json_valid(payload_json)").all()) {
      const key = typeof row.project === 'string' && projects.get(row.project);
      if (key) sop.run(key, row.id);
    }
    db.prepare("INSERT OR IGNORE INTO kv_settings (key, value) VALUES ('repository_keys_v2', '1')").run();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
