import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TaskRun } from '../electron/core/types.ts';

// Bundle the renderer in memory with a JSX factory that records actual button callbacks.
export async function renderDeliveryViews(run: TaskRun, activeTab: 'audit' | 'diff' = 'audit') {
  const require = createRequire(import.meta.url);
  const bundle = await build({
    stdin: {
      contents: [
        "export { ThreadTimeline } from './src/components/ThreadTimeline.tsx';",
        "export { InspectorDrawer } from './src/components/InspectorDrawer.tsx';",
      ].join('\n'),
      resolveDir: process.cwd(), loader: 'tsx',
    },
    platform: 'node', format: 'cjs', bundle: true, write: false,
    external: ['react', 'react-dom'], mainFields: ['module', 'main'], logLevel: 'silent',
    jsx: 'transform', jsxFactory: 'captureElement', jsxFragment: 'Fragment',
    tsconfigRaw: { compilerOptions: { jsx: 'react' } },
  });
  const load = new Function('module', 'exports', 'require', 'captureElement', 'Fragment', bundle.outputFiles[0].text);
  return ['ThreadTimeline', 'InspectorDrawer'].map(name => {
    const buttons = new Map<string, () => void>();
    function captureElement(type: string, attrs: { onClick?: () => void; disabled?: boolean }, ...children: ReactNode[]) {
      if (type === 'button' && attrs?.onClick && !attrs.disabled) {
        buttons.set(children.filter(child => typeof child === 'string').join('').trim(), attrs.onClick);
      }
      return createElement(type, attrs, ...children);
    }
    const mod = { exports: {} as Record<string, React.ComponentType<Record<string, unknown>>> };
    load(mod, mod.exports, require, captureElement, Fragment);
    const html = renderToStaticMarkup(createElement(mod.exports[name], { run, events: [], workflowName: 'Test',
      activeTab, repoPath: run.repoPath, graph: run.workflowGraph, maxAgentCallsPerRun: 8 }));
    return { html, buttons };
  });
}
