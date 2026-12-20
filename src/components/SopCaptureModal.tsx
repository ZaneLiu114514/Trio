import { useState } from 'react';
import { BookOpenCheck, X } from 'lucide-react';
import type { SopPlaybook } from '../types/ipc';

interface Props {
  draft: SopPlaybook;
  canPrefill: boolean;
  enabled: boolean;
  onClose: () => void;
  onSave: (options: { name: string; checks: number[] }, prefill: boolean) => Promise<void>;
}

export function SopCaptureModal({ draft, canPrefill, enabled, onClose, onSave }: Props) {
  const [name, setName] = useState(draft.name);
  const [checks, setChecks] = useState(() => draft.pitfallsAndGuards.map((_, index) => index));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const locked = saving || name.trim().length < 4;
  const save = async (prefill: boolean) => {
    setSaving(true);
    try {
      await onSave({ name: name.trim(), checks }, prefill);
    } catch (reason) {
      setError(String(reason));
      setSaving(false);
    }
  };
  return <div className="fixed inset-0 z-[100] grid place-items-center bg-black/65 p-5 backdrop-blur-sm"
    onKeyDown={event => { if (event.key === 'Escape' && !saving) onClose(); }}>
    <section role="dialog" aria-modal="true" aria-label="提炼为 SOP" data-sop-preview
      className="w-full max-w-[630px] max-h-[92vh] overflow-y-auto rounded-2xl border border-white/15 bg-[#16171c] text-zinc-100 shadow-2xl">
      <header className="flex items-start gap-3 px-6 pt-6 pb-4">
        <BookOpenCheck size={23} className="text-emerald-300" />
        <div className="flex-1"><h2 className="font-semibold text-lg leading-6">提炼为 SOP</h2>
          <p className="text-xs text-zinc-400 mt-1.5 break-words">{draft.description}</p></div>
        <button title="取消提炼" disabled={saving} onClick={onClose}><X size={19}/></button>
      </header>
      <div className="px-6 pb-5 space-y-4 text-sm">
        <label className="block">名称 · 下次可以直接输入这个名称
          <input data-sop-name autoFocus value={name} minLength={4} maxLength={80} placeholder="至少 4 个字"
            onChange={event => setName(event.target.value)} className="mt-2 w-full rounded-lg border border-white/15 bg-black/25 px-3 py-2.5 outline-none focus:border-emerald-300/60" />
        </label>
        <div><h3 className="mb-1.5 font-medium">历史步骤</h3>
          {draft.steps.map((step, index) => <p key={step.id} className="py-1 text-[13px] leading-5 text-zinc-300 break-words">
            {index + 1}. {step.action}{step.isDestructive && <span className="ml-1 text-amber-300">高危 · 不自动匹配</span>}
          </p>)}
        </div>
        {!!draft.pitfallsAndGuards.length && <div><h3 className="mb-2 font-medium">盲审与复审 · 下次重新检查</h3>
          <div className="grid gap-1.5">{draft.pitfallsAndGuards.map((item, index) => <label key={index}
            className="flex items-start gap-2.5 cursor-pointer rounded-lg bg-white/[0.045] p-2.5 text-[13px] leading-5 text-zinc-200">
            <input type="checkbox" checked={checks.includes(index)} className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-300"
              onChange={event => setChecks(event.target.checked ? [...checks, index] : checks.filter(value => value !== index))} />
            <span className="min-w-0 break-words">{item}</span>
          </label>)}</div>
        </div>}
        <p className="text-xs text-zinc-400 leading-5">{enabled ? '自动安排命中后，由 SOP 执行模型（默认 DeepSeek）处理，保留工作流复核与验收。手动选图或高风险任务不切换。' : '自动匹配已关闭。授权后可在设置中开启 SOP 自动匹配。'}</p>
        {error && <p role="alert" className="text-rose-300">{error}</p>}
      </div>
      <footer className="flex items-center justify-end gap-3 border-t border-white/10 px-6 py-4 text-sm">
        <button disabled={saving} className="mr-auto text-zinc-400" onClick={onClose}>取消</button>
        {enabled && canPrefill && !draft.steps.some(step => step.isDestructive) && <button data-sop-prefill disabled={locked}
          className="rounded-lg border border-white/15 px-3 py-2 disabled:opacity-40" onClick={() => void save(true)}>授权并填入新任务</button>}
        <button data-sop-save disabled={locked} onClick={() => void save(false)}
          className="rounded-lg bg-emerald-300 px-4 py-2 font-semibold text-zinc-950 disabled:opacity-40">保存并授权</button>
      </footer>
    </section>
  </div>;
}
