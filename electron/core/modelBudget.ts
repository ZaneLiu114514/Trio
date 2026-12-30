import { estimateTokens } from './drivers/usage.ts';
import { resolveRoutes } from './routingModels.ts';
import type { AppPersistedConfig } from './db.ts';
import type { ModelSpec } from './types.ts';
import type { WorkflowGraph } from './workflowGraph.ts';

/** One pass over the preview, excluding tools, cached context and retries. Unknown prices are never free. */
export function modelBudget(graph: WorkflowGraph, task: string, models: ModelSpec[], config: AppPersistedConfig, router?: ModelSpec) {
  const input = estimateTokens(task);
  const output = 1000;
  const ids = graph.nodes.flatMap(node => {
    if (node.bypassed) return [];
    const final = node.kind === 'delivery_output';
    if ((final ? node.config.finalAuditorChannel : node.config.channel) === 'dry_run_sim') return [];
    const id = final ? node.config.enableFinalAudit && node.config.finalAuditorModelSpecId : node.config.modelSpecId;
    return id ? [id] : [];
  });
  if (router) ids.unshift(router.id);
  let priced = 0;
  let amount = 0;
  for (const id of ids) {
    const model = models.find(m => m.id === id);
    if (!model) continue;
    const [route] = resolveRoutes(model,config.credentials,config.modelRoutes,config.modelLibrary);
    if (route?.kind !== 'api') continue;
    const source = config.modelRoutes?.[id]?.find(entry => entry.kind === 'service' && entry.modelId === route.deployment
      && config.modelLibrary?.services.some(service => service.id === entry.serviceId && service.baseUrl === route.base));
    const price = source?.kind === 'service' ? source.declared : undefined;
    const manual = config.modelLibrary?.profiles[id]?.manual;
    const inputPrice = manual?.inputPrice ?? price?.inputPrice;
    const outputPrice = manual?.outputPrice ?? price?.outputPrice;
    if (inputPrice === undefined || outputPrice === undefined) continue;
    amount += (input * inputPrice + output * outputPrice) / 1e6;
    priced++;
  }
  return { priced, total:ids.length, amount, input, output };
}
