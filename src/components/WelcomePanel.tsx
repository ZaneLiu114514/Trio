import type { AccessPage } from './ModelAccess';
import { ArrowRight, FolderGit2, Play, Plug, Terminal, HardDrive } from 'lucide-react';

interface WelcomeProps {
  busy: boolean;
  onStart: () => void;
  onConnect: (page: AccessPage) => void;
  onOpen: () => void;
  onSkip: () => void;
}

export function WelcomePanel({ busy, onStart, onConnect, onOpen, onSkip }: WelcomeProps) {
  const choices = [
    { title:'接入 API', note:'官方接口、第三方中转或自托管服务', Icon:Plug, run:() => onConnect('api') },
    { title:'使用本地 CLI', note:'连接已安装的编程客户端', Icon:Terminal, run:() => onConnect('cli') },
    { title:'接入本地模型', note:'Ollama、LM Studio、vLLM 等', Icon:HardDrive, run:() => onConnect('local') },
    { title:busy ? '正在创建练习项目…' : '立即体验', note:'无需密钥，跟着示例完成一次修复', Icon:Play, run:onStart },
  ];
  return <section data-welcome className="flex h-full overflow-y-auto p-6">
    <div className="m-auto w-full max-w-xl space-y-6">
      <header className="space-y-3 text-center">
        <div className="text-xs font-semibold tracking-[.25em] text-emerald-300">TRIO</div>
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-100">让不同的 AI 各尽其能</h1>
        <p className="text-sm text-zinc-400">连接你的模型，开始第一次多模型协作</p>
      </header>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {choices.map(({title,note,Icon,run},i) => <button key={i} type="button" disabled={busy}
          data-start-practice={i === 3 ? '' : undefined} onClick={run}
          className={'group rounded-2xl border p-5 text-left transition-colors hover:border-emerald-300/50 disabled:opacity-50 '
            + (i === 0 ? 'border-emerald-300/25 bg-emerald-300/[0.06]' : 'border-white/10 bg-white/[0.025]')}>
          <span className="mb-4 flex items-center justify-between"><Icon size={20} className="text-emerald-300"/>
            <ArrowRight size={15} className="text-zinc-600 group-hover:text-emerald-300"/></span>
          <strong className="text-base font-medium text-white">{title}</strong>
          <span className="mt-1 block text-xs text-zinc-400">{note}</span>
        </button>)}
      </div>
      <div className="flex items-center justify-center gap-6 text-sm">
        <button type="button" disabled={busy} className="flex items-center gap-2 text-zinc-200 hover:text-emerald-300" onClick={onOpen}><FolderGit2 size={15}/>打开已有项目</button>
        <button type="button" data-skip-practice disabled={busy} className="text-zinc-400 hover:text-white" onClick={onSkip}>跳过</button>
      </div>
      <p className="text-center text-xs text-zinc-500">演练需要本机 Git，使用模拟回复，在独立练习项目中修改和检查文件。</p>
    </div>
  </section>;
}
