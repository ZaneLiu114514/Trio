import { useEffect, useState } from 'react';
import type { TaskRun } from '../types/ipc';
import { publishableCommit } from '../../electron/core/workflowCatalog.ts';

type Action = 'export' | 'publish' | 'qq';

export function useDelivery(run: TaskRun | null) {
  const [busy, setBusy] = useState<Action>();
  const [banner, setBanner] = useState<{ id: string; ok: boolean; text: string }>();
  useEffect(() => { setBanner(undefined); }, [run?.id]);
  async function deliver(action: Action) {
    if (!run || busy) return;
    const id = run.id;
    setBusy(action);
    setBanner(undefined);
    try {
      if (action === 'publish') {
        const result = await window.aiHub.publishPr(id);
        if (result) setBanner({ id, ok: !!result.prUrl, text: result.prUrl
          ? '已推送分支并创建 PR ' + result.prUrl
          : '分支已推送至 origin，未确认 PR 创建成功，请在 GitHub 核对。' });
        return;
      }
      const bundle = await window.aiHub.exportPrBundle(id);
      if (action === 'qq') {
        const sent = await window.aiHub.sendQqPayload({
          message: '【Trio 交付】 ' + bundle.prTitle, filePaths: [bundle.reportFilePath, bundle.patchFilePath],
        });
        setBanner({ id, ok: sent.ok, text: sent.ok
          ? '已发送至「' + sent.target + '」（含 ' + sent.sentFiles.length + ' 个附件）'
          : 'QQ 投递失败：' + (sent.reason || sent.details || '请检查 QQ 手机推送配置') });
        return;
      }
      let copied = false;
      try {
        if (navigator.clipboard) { await navigator.clipboard.writeText(bundle.prMarkdown); copied = true; }
      } catch { /* The files are still available on disk. */ }
      setBanner({ id, ok: true, text: '已导出审计报告和补丁' + (copied ? '，已复制 Markdown' : '')
        + '。补丁路径 ' + bundle.patchFilePath });
    } catch (error) {
      setBanner({ id, ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(undefined);
    }
  }
  return { deliver, busy, canPublish: !!run && !!publishableCommit(run),
    deliveryBanner: banner && banner.id === run?.id ? banner : undefined };
}
