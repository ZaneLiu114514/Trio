import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileDown,
  FileUp,
  Plus,
  Save,
  ShieldAlert,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type {
  SopEvolutionStage,
  SopLibraryEdit,
  SopPhaseStep,
  SopPlaybook,
  SopScheduleConfig,
} from '../types/ipc';

interface SopLibraryModalProps {
  sops: SopPlaybook[];
  onUpsertSop: (edit: SopLibraryEdit) => Promise<void>;
  onDeleteSop: (sopId: string) => Promise<void>;
  onExportSkill: (sopId: string) => Promise<string>;
  onImportSkill: (markdown: string) => Promise<void>;
  onClose: () => void;
}

const INPUT_CLS =
  'w-full px-2.5 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-white/[0.22]';

const STAGE_BADGE: Record<SopEvolutionStage, { label: string; cls: string }> = {
  candidate: {
    label: 'CANDIDATE',
    cls: 'bg-white/[0.05] text-zinc-400 border-white/[0.08]',
  },
  captured: {
    label: 'CAPTURED',
    cls: 'bg-sky-500/10 text-sky-300 border-sky-500/25',
  },
  fix: {
    label: 'FIX',
    cls: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25',
  },
  derived: {
    label: 'DERIVED',
    cls: 'bg-white/[0.08] text-zinc-200 border-white/[0.14]',
  },
};

const INTERVAL_PRESETS: Array<{ mins: number; label: string }> = [
  { mins: 15, label: '15 分' },
  { mins: 30, label: '30 分' },
  { mins: 60, label: '60 分' },
  { mins: 360, label: '6 小时' },
  { mins: 1440, label: '24 小时' },
];

function formatScheduleTime(iso?: string): string {
  if (!iso) return '尚未触发';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const SopSchedulePanel: React.FC<{
  sop: SopPlaybook;
  onSave: (schedule: SopScheduleConfig) => Promise<void>;
}> = ({ sop, onSave }) => {
  const existing = sop.schedule;
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState<boolean>(Boolean(existing?.enabled));
  const [intervalMinutes, setIntervalMinutes] = useState<number>(
    Math.max(1, Number(existing?.intervalMinutes || 60)),
  );
  const [defaultInstruction, setDefaultInstruction] = useState<string>(
    existing?.defaultInstruction || `执行定时巡检 SOP：${sop.name}`,
  );
  const [targetRepoPath, setTargetRepoPath] = useState<string>(existing?.targetRepoPath || '');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    setSaveError('');
    setEnabled(Boolean(sop.schedule?.enabled));
    setIntervalMinutes(Math.max(1, Number(sop.schedule?.intervalMinutes || 60)));
    setDefaultInstruction(sop.schedule?.defaultInstruction || `执行定时巡检 SOP：${sop.name}`);
    setTargetRepoPath(sop.schedule?.targetRepoPath || '');
  }, [sop.id, sop.name, sop.schedule?.enabled, sop.schedule?.intervalMinutes,
    sop.schedule?.defaultInstruction, sop.schedule?.targetRepoPath]);

  const handleSave = async () => {
    const mins = Math.max(1, Math.floor(Number(intervalMinutes) || 60));
    const instr = defaultInstruction.trim();
    if (enabled && !instr) return;
    setSaving(true);
    setSavedNotice(false);
    setSaveError('');
    try {
      await onSave({
        enabled,
        intervalMinutes: mins,
        defaultInstruction: instr,
        targetRepoPath: targetRepoPath.trim() || undefined,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pt-2 border-t border-white/[0.05]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 py-1 text-left text-[11.5px] text-zinc-300 hover:text-zinc-100 transition-colors"
      >
        <span className="inline-flex items-center gap-1.5">
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
          )}
          <Clock className="w-3 h-3 text-zinc-400" />
          <span>⏰ 定时后台巡检</span>
          {sop.schedule?.enabled && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-emerald-500/10 border border-emerald-500/25 text-[10px] font-mono-code text-emerald-300">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              每 {sop.schedule.intervalMinutes} 分钟
            </span>
          )}
        </span>
        {sop.schedule?.enabled && sop.schedule.nextTriggerAt && (
          <span className="text-[10px] font-mono-code text-zinc-500">
            下次: {formatScheduleTime(sop.schedule.nextTriggerAt)}
          </span>
        )}
      </button>

      {open && (
        <div className="mt-2 rounded-xl bg-[#141418] border border-white/[0.07] p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="text-[11.5px] text-zinc-300">启用后台定时调度（最小化托盘期间持续运行）</div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              onClick={() => setEnabled((v) => !v)}
              className={`relative w-8 h-[18px] rounded-full transition-colors shrink-0 ${
                enabled ? 'bg-zinc-200' : 'bg-white/[0.12]'
              }`}
            >
              <span
                className={`block w-3.5 h-3.5 rounded-full transition-transform ${
                  enabled ? 'translate-x-[16px] bg-zinc-950' : 'translate-x-[2px] bg-zinc-400'
                }`}
              />
            </button>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10.5px] text-zinc-500">触发周期（分钟）</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {INTERVAL_PRESETS.map((p) => (
                <button
                  key={p.mins}
                  type="button"
                  onClick={() => setIntervalMinutes(p.mins)}
                  className={`px-2 py-1 rounded-md text-[11px] font-mono-code border transition-colors ${
                    intervalMinutes === p.mins
                      ? 'bg-white/[0.12] border-white/[0.2] text-zinc-100'
                      : 'bg-[#0d0d0f] border-white/[0.07] text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <div className="inline-flex items-center gap-1 ml-1">
                <input
                  type="number"
                  min={1}
                  max={43200}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(Math.max(1, Number(e.target.value) || 1))}
                  className="w-20 px-2 py-1 rounded-md text-[11px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.22]"
                />
                <span className="text-[10.5px] text-zinc-500">分钟</span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div>
              <label className="block text-[10.5px] text-zinc-500 mb-1">
                默认巡检指令 {enabled ? '*' : ''}
              </label>
              <input
                type="text"
                value={defaultInstruction}
                onChange={(e) => setDefaultInstruction(e.target.value)}
                placeholder="每次定时触发时下发的任务描述..."
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-[10.5px] text-zinc-500 mb-1">
                {sop.projectKey ? '原项目仓库路径（留空时根据任务记录查找）' : '目标仓库路径（可选，留空走默认运维工作区）'}
              </label>
              <input
                type="text"
                value={targetRepoPath}
                onChange={(e) => setTargetRepoPath(e.target.value)}
                placeholder="例如: C:\Code\my-app"
                className={`${INPUT_CLS} font-mono-code`}
              />
            </div>
          </div>

          {saveError && <div role="alert" className="text-xs text-rose-300">{saveError}</div>}
          {(enabled || sop.schedule?.lastTriggeredAt || sop.schedule?.nextTriggerAt) && (
            <div className="flex items-center gap-4 flex-wrap text-[10.5px] font-mono-code text-zinc-500 pt-0.5">
              <span>上次触发：{formatScheduleTime(sop.schedule?.lastTriggeredAt)}</span>
              <span>
                下次触发：
                {enabled
                  ? sop.schedule?.nextTriggerAt
                    ? formatScheduleTime(sop.schedule.nextTriggerAt)
                    : '保存后按周期排期'
                  : '已暂停'}
              </span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-0.5">
            {savedNotice && (
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
                <Check className="w-3 h-3" />
                定时配置已保存
              </span>
            )}
            <button
              type="button"
              disabled={saving || (enabled && !defaultInstruction.trim())}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-[11.5px] font-medium bg-zinc-100 hover:bg-white disabled:opacity-40 text-zinc-950 transition-colors"
            >
              <Save className="w-3 h-3" />
              {saving ? '保存中...' : '保存定时配置'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export const SopLibraryModal: React.FC<SopLibraryModalProps> = ({
  sops,
  onUpsertSop,
  onDeleteSop,
  onExportSkill,
  onImportSkill,
  onClose,
}) => {
  const [mode, setMode] = useState<'none' | 'create' | 'import'>('none');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [importMarkdown, setImportMarkdown] = useState('');
  const [importing, setImporting] = useState(false);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [keywordsText, setKeywordsText] = useState('');
  const [normalStepTitle, setNormalStepTitle] = useState('按规范生成代码与校验单测');
  const [destructiveStepTitle, setDestructiveStepTitle] = useState('');
  const [guardText, setGuardText] = useState('');

  const [libraryError, setLibraryError] = useState('');
  const handleToggleAuthorized = async (sop: SopPlaybook) => {
    setLibraryError('');
    try { await onUpsertSop({ kind: 'authorization', sop, enabled: !sop.authorizedForDeepseek }); }
    catch (error) { setLibraryError(String(error)); }
  };

  const handleExport = async (sopId: string) => {
    const md = await onExportSkill(sopId);
    try {
      await navigator.clipboard.writeText(md);
    } catch {
      // Fallback if clipboard unavailable
    }
    setCopiedId(sopId);
    setTimeout(() => setCopiedId((prev) => (prev === sopId ? null : prev)), 2000);
  };

  const handleImportSubmit = async () => {
    if (!importMarkdown.trim() || importing) return;
    setImporting(true);
    try {
      await onImportSkill(importMarkdown);
      setImportMarkdown('');
      setMode('none');
    } finally {
      setImporting(false);
    }
  };

  const handleCreateCustomSop = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    const now = new Date().toISOString();
    const keywords = keywordsText
      .split(/[,，\s]+/)
      .map((k) => k.trim())
      .filter(Boolean);

    const steps: SopPhaseStep[] = [
      {
        id: 'step-1',
        title: normalStepTitle.trim() || '执行标准自动化步骤',
        action: description.trim() || trimmedName,
        isDestructive: false,
      },
    ];
    if (destructiveStepTitle.trim()) {
      steps.push({
        id: 'step-2',
        title: destructiveStepTitle.trim(),
        action: '经 Astra 高危/不可逆步骤前置审计放行后安全执行',
        isDestructive: true,
      });
    }

    const guards = guardText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const newSop: SopPlaybook = {
      id: `sop-custom-${Date.now().toString(36)}`,
      version: 1,
      evolutionStage: 'captured',
      name: trimmedName,
      fingerprint: `custom:${trimmedName.toLowerCase().replace(/\s+/g, '-')}`,
      keywords: keywords.length > 0 ? keywords : [trimmedName],
      description: description.trim() || trimmedName,
      authorizedForDeepseek: true,
      occurrenceCount: 1,
      ignoredByUser: false,
      slots: [],
      steps,
      pitfallsAndGuards: guards,
      stats: {
        successCount: 0,
        failCount: 0,
        savedFlagshipCalls: 0,
      },
      recentTraces: [],
      createdAt: now,
      updatedAt: now,
    };

    setLibraryError('');
    try { await onUpsertSop({ kind: 'create', sop: newSop }); }
    catch (error) { setLibraryError(String(error)); return; }
    setName('');
    setDescription('');
    setKeywordsText('');
    setDestructiveStepTitle('');
    setGuardText('');
    setMode('none');
  };

  const authorizedCount = sops.filter((s) => s.authorizedForDeepseek && !s.ignoredByUser).length;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-2xl bg-[#141418] border border-white/[0.1] shadow-2xl overflow-hidden flex flex-col max-h-[86vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.07] flex items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Zap className="w-4 h-4 text-zinc-200" />
              <h2 className="text-[14px] font-semibold text-zinc-100">
                通用 SOP 技能库 (SKILL.md 兼容)
              </h2>
              <span className="px-2 py-0.5 rounded-md bg-white/[0.06] text-[10.5px] font-mono-code text-zinc-400">
                已授权 {authorizedCount} / 共 {sops.length}
              </span>
            </div>
            <p className="text-[11.5px] text-zinc-500 mt-0.5">
              项目提炼的 SOP 可在原项目自动匹配。新建和导入的通用 SOP 可设定时任务，授权的安全步骤还可手动绑定到工作流节点。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-100 hover:bg-white/[0.06]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {libraryError && <div role="alert" className="px-5 py-2 text-xs text-red-300">{libraryError}</div>}
        {/* Universal Top Action Bar */}
        <div className="px-5 py-3 border-b border-white/[0.06] bg-[#101014] flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setMode((m) => (m === 'create' ? 'none' : 'create'))}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium transition-colors ${
              mode === 'create'
                ? 'bg-white text-zinc-950'
                : 'bg-zinc-100 hover:bg-white text-zinc-950'
            }`}
          >
            <Plus className="w-3.5 h-3.5" />
            新建通用 SOP
          </button>

          <button
            type="button"
            onClick={() => setMode((m) => (m === 'import' ? 'none' : 'import'))}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium border transition-colors ${
              mode === 'import'
                ? 'bg-white/[0.12] border-white/[0.2] text-zinc-100'
                : 'bg-white/[0.04] hover:bg-white/[0.09] border-white/[0.08] text-zinc-200'
            }`}
          >
            <FileUp className="w-3.5 h-3.5" />
            导入 SKILL.md
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3.5">
          {/* Import SKILL.md Panel */}
          {mode === 'import' && (
            <div className="rounded-xl bg-[#0e0e11] border border-white/[0.1] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-zinc-100">
                  粘贴标准 SKILL.md 剧本内容（支持 YAML frontmatter 与 Markdown 章节）
                </span>
                <button
                  type="button"
                  onClick={() => setMode('none')}
                  className="p-0.5 text-zinc-500 hover:text-zinc-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <textarea
                rows={7}
                value={importMarkdown}
                onChange={(e) => setImportMarkdown(e.target.value)}
                placeholder={'---\nname: 业务模块 CRUD 与单测 SOP\ndescription: 按统一契约生成模块接口与校验单测\nversion: 1\nstage: captured\n---\n\n## 标准步骤\n1. **[常规步骤]** 生成控制器与参数校验单测\n2. **[高危/不可逆 · 需前置审计]** 推送变更并发布版本'}
                className="w-full px-3 py-2 rounded-lg text-[11.5px] font-mono-code bg-[#0a0a0c] border border-white/[0.08] text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-white/[0.22] resize-y"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMode('none')}
                  className="px-3 py-1 rounded-lg text-[11.5px] text-zinc-400 hover:text-zinc-200"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!importMarkdown.trim() || importing}
                  onClick={() => void handleImportSubmit()}
                  className="px-3.5 py-1 rounded-lg text-[11.5px] font-medium bg-zinc-100 hover:bg-white disabled:opacity-40 text-zinc-950"
                >
                  {importing ? '导入中...' : '解析并加入 SOP 库'}
                </button>
              </div>
            </div>
          )}

          {/* Create Universal SOP Panel */}
          {mode === 'create' && (
            <div className="rounded-xl bg-[#0e0e11] border border-white/[0.1] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-zinc-100">新建通用 SOP 剧本</span>
                <button
                  type="button"
                  onClick={() => setMode('none')}
                  className="p-0.5 text-zinc-500 hover:text-zinc-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">SOP 名称 *</label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="如：新增业务模块接口与参数校验单测 / 版本打包与 Changelog 发布"
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    传统任务匹配关键词（自动安排不使用）
                  </label>
                  <input
                    type="text"
                    value={keywordsText}
                    onChange={(e) => setKeywordsText(e.target.value)}
                    placeholder="REST, CRUD, 控制器, 单测, changelog"
                    className={INPUT_CLS}
                  />
                </div>
              </div>
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">执行流程与交付要求</label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="描述 DeepSeek 需要执行的通用步骤、输入参数与验收标准"
                  className={INPUT_CLS}
                />
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">常规执行步骤</label>
                  <input
                    type="text"
                    value={normalStepTitle}
                    onChange={(e) => setNormalStepTitle(e.target.value)}
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    高危/不可逆步骤（可选，填写则自动挂载 Astra 前置审计）
                  </label>
                  <input
                    type="text"
                    value={destructiveStepTitle}
                    onChange={(e) => setDestructiveStepTitle(e.target.value)}
                    placeholder="如：git push 发布线上 / 数据库结构变更 / 清理旧资源"
                    className={INPUT_CLS}
                  />
                </div>
              </div>
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">
                  防坑护栏（可选，每行一条，执行时自动注入提示词）
                </label>
                <textarea
                  rows={2}
                  value={guardText}
                  onChange={(e) => setGuardText(e.target.value)}
                  placeholder="例如：所有数值输入必须做空值与有限性校验，禁止遗留 TODO 占位代码"
                  className={`${INPUT_CLS} resize-none`}
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMode('none')}
                  className="px-3 py-1 rounded-lg text-[11.5px] text-zinc-400 hover:text-zinc-200"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!name.trim()}
                  onClick={() => void handleCreateCustomSop()}
                  className="px-3.5 py-1 rounded-lg text-[11.5px] font-medium bg-zinc-100 hover:bg-white disabled:opacity-40 text-zinc-950"
                >
                  保存并授权 DeepSeek
                </button>
              </div>
            </div>
          )}

          {/* SOP List */}
          {sops.length === 0 ? (
            <div className="py-12 px-6 text-center text-[12.5px] text-zinc-400 space-y-2 leading-relaxed max-w-lg mx-auto">
              <div className="text-zinc-200 font-medium">暂无沉淀的 SOP 剧本</div>
              <p className="text-[12px] text-zinc-500">
                从通过的节点任务提炼步骤和审查检查点，授权后在原项目的自动安排中输入 SOP 名称复用。也可以导入或新建{' '}
                <span className="font-mono-code text-zinc-300">SKILL.md</span> 规范剧本。
              </p>
            </div>
          ) : (
            sops.map((sop) => {
              const stage = STAGE_BADGE[sop.evolutionStage] || STAGE_BADGE.captured;
              const stats = sop.stats || { successCount: 0, failCount: 0, savedFlagshipCalls: 0 };

              return (
                <div
                  key={sop.id}
                  className="rounded-xl bg-[#0f0f13] border border-white/[0.07] p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[13px] font-semibold text-zinc-100">{sop.name}</span>
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.07] text-[10px] font-mono-code text-zinc-300">
                          v{sop.version}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[9.5px] font-mono-code font-medium ${stage.cls}`}
                        >
                          {stage.label}
                        </span>
                        <span className="text-[10.5px] text-zinc-500">
                          已省旗舰调用 {stats.savedFlagshipCalls} 次 · 成功 {stats.successCount} 次
                          {stats.failCount > 0 ? ` · 升级修复 ${stats.failCount} 次` : ''}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-zinc-400 leading-relaxed">
                        {sop.description}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleExport(sop.id)}
                        title="导出为 SKILL.md 并复制到剪贴板"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.07] text-zinc-300 transition-colors"
                      >
                        {copiedId === sop.id ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" />
                            <span className="text-emerald-300">已复制</span>
                          </>
                        ) : (
                          <>
                            <FileDown className="w-3 h-3 text-zinc-400" />
                            <span>导出 SKILL.md</span>
                          </>
                        )}
                      </button>

                      <div
                        onClick={() => void handleToggleAuthorized(sop)}
                        className="inline-flex items-center gap-1.5 cursor-pointer select-none"
                      >
                        <span className="text-[11px] text-zinc-400">DeepSeek 接管</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={sop.authorizedForDeepseek}
                          className={`relative w-8 h-[18px] rounded-full transition-colors ${
                            sop.authorizedForDeepseek ? 'bg-zinc-200' : 'bg-white/[0.12]'
                          }`}
                        >
                          <span
                            className={`block w-3.5 h-3.5 rounded-full transition-transform ${
                              sop.authorizedForDeepseek
                                ? 'translate-x-[16px] bg-zinc-950'
                                : 'translate-x-[2px] bg-zinc-400'
                            }`}
                          />
                        </button>
                      </div>

                      <button
                        type="button"
                        title="删除 SOP"
                        onClick={() => void onDeleteSop(sop.id)}
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06]"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Extracted Variable Slots */}
                  {sop.slots.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[10.5px] text-zinc-500">参数槽位:</span>
                      {sop.slots.map((sl) => (
                        <span
                          key={sl.key}
                          title={sl.description || sl.label}
                          className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.07] font-mono-code text-[10.5px] text-zinc-300"
                        >
                          {`{{${sl.key}}}`}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Step Preview */}
                  <div className="space-y-1.5 pt-2 border-t border-white/[0.05]">
                    {sop.steps.map((step, idx) => (
                      <div
                        key={step.id}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#141418] border border-white/[0.05] text-[11.5px]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono-code text-[10.5px] text-zinc-500 shrink-0">
                            {idx + 1}.
                          </span>
                          <span className="text-zinc-200 truncate">{step.title}</span>
                        </div>
                        {step.isDestructive && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/25 text-[10px] font-medium text-amber-300 shrink-0">
                            <ShieldAlert className="w-3 h-3" />
                            🛡️ 高危步骤前置审计
                          </span>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* Historical Pitfalls & Guards */}
                  {sop.pitfallsAndGuards && sop.pitfallsAndGuards.length > 0 && (
                    <div className="pt-2 border-t border-white/[0.05] space-y-1">
                      <div className="text-[10.5px] text-zinc-500 flex items-center gap-1">
                        <Copy className="w-2.5 h-2.5" />
                        历史防坑护栏 ({sop.pitfallsAndGuards.length})
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                      {sop.pitfallsAndGuards.map((guard, i) => (
                          <span
                            key={i}
                            className="px-2 py-0.5 rounded-md bg-white/[0.03] border border-white/[0.06] text-[10.5px] text-zinc-400 max-w-full break-words"
                          >
                            {guard}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Collapsible Cron Schedule Panel */}
                  <SopSchedulePanel
                    sop={sop}
                    onSave={(schedule) => onUpsertSop({ kind: 'schedule', sop, schedule })}
                  />
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-white/[0.06] flex items-center justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.08] hover:bg-white/[0.14] text-zinc-100"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
};
