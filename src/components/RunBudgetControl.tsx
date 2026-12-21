const limits = [8, 12, 16, 24, 36, 48, 64, 96];

export function RunBudgetControl({ value, used, onChange }: {
  value: number; used?: number; onChange: (value: number) => void;
}) {
  const options = limits.includes(value) ? limits : [...limits, value].sort((a, b) => a - b);
  return (
    <label className="flex items-center justify-between gap-3 text-[12px]">
      <span title="每次模型 API 请求、CLI 或 SDK 调用都计一次，包括重试和工具结果回传。客户端内部请求和实际费用以服务商为准。">单任务模型调用上限
        {used !== undefined && <span className="ml-2 text-[11px] text-zinc-400">已用 {used} 次</span>}
      </span>
      <select value={value} onChange={(event) => onChange(Number(event.target.value))}
        className="rounded-md border border-white/10 bg-[#141418] px-2 py-1 text-zinc-200">
        {options.map((limit) => <option key={limit} value={limit}>{limit} 次</option>)}
      </select>
    </label>
  );
}
