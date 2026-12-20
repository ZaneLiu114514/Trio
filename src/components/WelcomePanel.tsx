import { ArrowRight, FolderGit2, Play, SlidersHorizontal } from 'lucide-react';

interface WelcomeProps {
  busy: boolean;
  onStart: () => void;
  onConnect: () => void;
  onOpen: () => void;
  onSkip: () => void;
}

export function WelcomePanel({ busy, onStart, onConnect, onOpen, onSkip }: WelcomeProps) {
  return <section data-welcome className="flex h-full overflow-y-auto p-6">
    <div className="m-auto w-full max-w-lg space-y-5">
      <div className="text-xs font-semibold tracking-widest text-emerald-300">TRIO　/　新手体验</div>
      <h1 className="text-2xl font-semibold text-zinc-100">从一次小修复，认识你的 AI 团队</h1>
      <p className="text-sm leading-6 text-zinc-400">项目列表空了，平均优先级却显示 NaN。看看 Trio 怎么拆解问题、修改代码，最后由你检查结果。</p>
      <div className="space-y-4 rounded-2xl border border-emerald-300/20 bg-emerald-300/5 p-5">
        <ol className="flex flex-wrap items-center gap-3 text-sm text-zinc-200">
          <li>1　看分工</li><li>2　查改动</li><li>3　确认交付</li>
        </ol>
        <button type="button" data-start-practice onClick={onStart} disabled={busy}
          className="flex items-center gap-2 rounded-lg bg-emerald-300 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-200 disabled:opacity-50">
          <Play size={15} />{busy ? '正在创建练习项目…' : '立即体验'}</button>
        <p className="text-xs leading-5 text-zinc-400">需要本机 Git。模型回答为模拟，文件改动和检查都在独立练习项目内完成。无需密钥，不消耗模型额度。</p>
      </div>
      <div className="flex flex-wrap gap-5 text-sm text-zinc-300">
        <button type="button" disabled={busy} className="flex items-center gap-2 hover:text-white" onClick={onConnect}><SlidersHorizontal size={15} />连接我的 AI</button>
        <button type="button" disabled={busy} className="flex items-center gap-2 hover:text-white" onClick={onOpen}><FolderGit2 size={15} />打开已有项目</button>
        <button type="button" data-skip-practice disabled={busy} className="ml-auto flex items-center gap-1 text-zinc-400 hover:text-white" onClick={onSkip}>跳过<ArrowRight size={14} /></button>
      </div>
    </div>
  </section>;
}
