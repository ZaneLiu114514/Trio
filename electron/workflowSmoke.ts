import { BUILTIN_WORKFLOW_TEMPLATES } from './core/workflowGraph.ts';
import { describePackage } from './core/skillPackage.ts';
import { createServer } from 'node:http';
import type { WebContents } from 'electron';

export async function runWorkflowSmoke(contents: WebContents) {
  const requests: string[] = [];
  const checked: string[] = [];
  const fixture = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (req.url?.startsWith('/service/')) {
      const body = data && JSON.parse(data);
      if (req.headers.authorization !== 'Bearer model-service-fixture') return void res.writeHead(401).end();
      if (req.url === '/service/models') {
        res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({ data:[
          {id:'openai/sample', context_length:4096}, {id:'qwen/sample'}, {id:'qwen/other'},
        ] }));
        return;
      }
      if (body.tools || req.url !== '/service/chat/completions') return void res.writeHead(400).end();
      checked.push(body.model);
      res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({choices:[{message:{content:'TRIO_OK'}}]}));
      return;
    }
    const { method, id } = JSON.parse(data);
    requests.push(req.url + ':' + method);
    const result = method === 'tools/list'
      ? { tools: ['lookup', 'list_projects'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) } : {};
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  try {
    await new Promise<void>((resolve, reject) => fixture.once('error', reject).listen(0, '127.0.0.1', resolve));
    const address = fixture.address();
    if (!address || typeof address === 'string') throw new Error('Missing local fixture address');
    const result = await contents.executeJavaScript(workflowSmokeScript(address.port));
    if (checked.join(',') !== 'openai/sample,qwen/sample') throw new Error('Unexpected service probes');
    if (requests.join(',') !== '/docs:initialize,/docs:notifications/initialized,/docs:tools/list')
      throw new Error('Unexpected MCP discovery: ' + requests.join(','));
    return result;
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
}

/** Runs inside the packaged renderer with the real preload and an isolated smoke-test profile. */
function workflowSmokeScript(port: number): string {
  const demo = describePackage([{ path: 'SKILL.md', text: '# 可移植测试技能' },
    { path: 'scripts/verify.js', text: 'console.log("fixture-only")' },
    { path: 'package.json', text: '{"name":"fixture-only","version":"1.0.0"}' }]);
  return `(async () => {
    const start = performance.now();
    const stage = name => console.log('[SMOKE_STAGE] ' + name + ' ' + Math.round(performance.now() - start) + 'ms');
    const check = (condition, description) => {
      if (!condition) throw new Error('Workflow UI: ' + description);
    };
    const wait = async (test, description, attempts = 50) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const result = await test();
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      throw new Error('Workflow UI: ' + description);
    };
    const click = (selector, container = document) => {
      const button = container?.querySelector(selector);
      check(button && !button.disabled, 'missing or disabled ' + selector);
      button.click();
    };
    const clickText = (text, container) => {
      const button = [...(container?.querySelectorAll('button') ?? [])].find((item) => item.textContent.trim() === text);
      check(button && !button.disabled, 'missing or disabled ' + text);
      button.click();
    };
    const writeText = (field, value) => {
      check(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement, 'missing text field');
      const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const config = async () => (await window.aiHub.getConfig()).config;
    const graph = ${JSON.stringify(BUILTIN_WORKFLOW_TEMPLATES[0])};
    const alternate = ${JSON.stringify(BUILTIN_WORKFLOW_TEMPLATES.find((g) => g.id === 'tier1_1'))};
    const settings = () => document.querySelector('[role="dialog"][aria-label="Trio 设置"]');
    const canvas = () => document.querySelector('[data-workflow-canvas]');
    const composerMenu = () => document.querySelector('[data-workflow-switch-menu]');
    check(!document.querySelector('[data-titlebar-workflow-trigger], [data-workspace-view]'), 'titlebar view controls remain');
    const countNodes = () => canvas()?.querySelectorAll('[data-workflow-node]').length ?? 0;
    const editor = () => canvas()?.querySelector('.wf-editor-drawer');
    const switchMenu = () => canvas()?.querySelector('[data-node-switch-menu]');

    const welcome = () => document.querySelector('[data-welcome]');
    check(welcome() && document.querySelector('[data-start-practice]'), 'missing first launch or practice action');
    click('[data-skip-practice]');
    await wait(() => document.querySelector('[aria-label="查看 Token 用量与阶段耗时"]'), 'composer usage control missing after onboarding');
    const hub = () => document.querySelector('[data-model-hub]');
    check(document.querySelector('[data-add-model]'), 'missing daily connection action');
    click('[data-open-practice]');
    await wait(welcome, 'welcome cannot be reopened');
    click('button',welcome());
    await wait(hub, 'connection panel missing');
    writeText(hub().querySelector('input[type=url]'), 'http://127.0.0.1:${port}/service');
    await wait(() => hub().querySelector('input[type=url]').value.endsWith('/service'), 'service URL missing');
    writeText(hub().querySelector('input[type=password]'), 'model-service-fixture');
    await new Promise(resolve => setTimeout(resolve,40));
    clickText('测试连接并获取可用模型',hub());
    await wait(() => hub().innerText.includes('发现 3 个模型'), 'model discovery failed');
    writeText(hub().querySelector('input[placeholder="搜索可用模型"]'),'sample');
    await wait(() => hub().querySelectorAll('input[type=checkbox]').length === 2, 'model search failed');
    clickText('全选结果',hub());
    await wait(() => hub().innerText.includes('已选择 2 个模型'), 'model selection failed');
    clickText('测试所选模型',hub());
    await wait(() => hub().innerText.includes('连通测试完成'), 'selected model checks failed');
    check(hub().innerText.split('收到 TRIO_OK').length === 3, 'missing probe result');
    clickText('添加到 Trio',hub());
    await wait(() => !hub() && document.querySelector('[data-use-model]'), 'model shelf missing');
    const savedModels = await config();
    check(savedModels.modelLibrary.services.length === 1 && savedModels.customModels.filter(m => m.managed).length === 2,
      'multiple models should share one service');
    check(savedModels.workflowRouting === 'manual' && savedModels.activeWorkflowGraph.nodes.some(node =>
      node.kind === 'coder' && node.config.modelSpecId === savedModels.customModels[0].id),
      'onboarding did not select the newly connected model');
    click('[data-composer-workflow-trigger]');
    await wait(composerMenu,'missing workflow menu');
    click('[data-workflow-auto]',composerMenu());
    await wait(async () => (await config()).workflowRouting === 'auto','failed to return to automatic mode');
    clickText('管理全部', document.querySelector('[aria-label="我的模型"]'));
    await wait(() => hub()?.querySelector('[data-model-profile]'), 'model profile missing');
    check(hub().innerText.includes('4096') && hub().innerText.includes('还没有任务记录'), 'capability provenance missing');
    writeText(hub().querySelector('[placeholder="前端, 审阅"]'),'审阅');
    await new Promise(resolve => setTimeout(resolve,40));
    clickText('保存管理设置',hub());
    await wait(async () => !hub() && (await config()).modelLibrary.profiles[savedModels.customModels[0].id]?.manual?.specialties[0] === '审阅',
      'manual profile not saved');
    click('button[title="Trio 设置"]');
    stage('model services');
    await wait(settings, 'settings did not open');
    const tabIds = [...settings().querySelectorAll('[data-settings-tab]')].map((tab) => tab.dataset.settingsTab);
    check(tabIds.join(',') === 'channels,qq_push,mcp,models_system', 'unexpected settings tabs');
    check(![...settings().querySelectorAll('button')].some((item) => item.textContent.trim() === '模型与门禁') &&
      !settings().innerText.includes('7 节点模型编排矩阵'), 'legacy settings present');
    check(settings().querySelector('[data-settings-tab="channels"][aria-pressed="true"]') &&
      settings().innerText.includes('本地 CLI / SDK 路径'), 'channels tab is not the default');
    const checks = settings().querySelector('[aria-label="通道测试"]');
    check(checks && !checks.querySelector('[data-channel]') && typeof window.aiHub.cancelChannelTests === 'function',
      'connection tests should be collapsed and idle');
    click('[aria-expanded="false"]', checks);
    await wait(() => checks.querySelectorAll('[data-result="idle"]').length === 8, 'missing API or CLI channel tests');
    click('[data-channel="deepseek"]', checks);
    await wait(() => checks.querySelector('[data-channel="deepseek"][data-result="skipped"]') &&
      checks.querySelectorAll('[data-result="idle"]').length === 7, 'single offline test triggered other channels');
    // A hidden renderer may throttle timers past the first offline replies.
    // Observe the first committed batch state and cancel in the same microtask checkpoint.
    await new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (checks.querySelectorAll('[data-result="running"]').length !== 3 ||
            checks.querySelectorAll('[data-result="queued"]').length !== 5) return;
        observer.disconnect();
        clearTimeout(timer);
        resolve();
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error('Workflow UI: batch did not limit concurrency'));
      }, 5000);
      observer.observe(checks, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-result'] });
      clickText('一键测试全部通道', checks);
    });
    clickText('停止测试', checks);
    await wait(() => checks.querySelectorAll('[data-result="cancelled"]').length === 8, 'batch did not cancel');
    click('[data-channel="deepseek"]', checks);
    await wait(() => checks.querySelector('[data-channel="deepseek"][data-result="skipped"]') &&
      checks.querySelectorAll('[data-result="cancelled"]').length === 7, 'cancelled batch interfered with single retry');
    clickText('一键测试全部通道', checks);
    await wait(() => checks.querySelectorAll('[data-result="skipped"]').length === 8 && checks.innerText.includes('跳过 8'),
      'offline channel batch or summary failed');
    const keyField = settings().querySelector('input[placeholder="sk-..."]');
    const savedKey = (await config()).credentials.openaiApiKey;
    writeText(keyField, 'offline-test-draft');
    await wait(() => checks.querySelectorAll('[data-result="idle"]').length === 8, 'stale channel results after draft edit');
    click('[data-channel="openai"]', checks);
    await wait(() => checks.querySelector('[data-channel="openai"][data-result="skipped"]'), 'retest did not finish');
    check((await config()).credentials.openaiApiKey === savedKey, 'testing persisted draft credentials');
    writeText(keyField, savedKey);
    click('[aria-expanded="true"]', checks);
    const agyMode = settings().querySelector('select[aria-label="Antigravity 通道"]');
    check(settings().querySelector('#dsh-path') && settings().innerText.includes('DeepSeek Harness · dsh （自动检测）'), 'dsh auto detection missing');
    const agyPath = () => settings().querySelector('input[aria-label="Antigravity CLI 路径"]');
    const pythonPath = () => settings().querySelector('input[aria-label="Python 路径"]');
    check(agyMode?.value === 'auto' && agyPath() && pythonPath() && typeof window.aiHub.antigravity === 'function', 'missing Antigravity setup');
    for (const mode of ['sdk', 'cli', 'auto']) {
      agyMode.value = mode;
      agyMode.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(() => !!agyPath() === (mode !== 'sdk') && !!pythonPath() === (mode !== 'cli') &&
        settings().innerText.includes('安装 CLI') === (window.aiHub.supportsAgyInstall && mode !== 'sdk') &&
        !!settings().querySelector('[title="使用官方 CLI 登录 Google 账号"]') === (mode !== 'sdk'), 'wrong Antigravity fields: ' + mode);
    }
    writeText(settings().querySelector('input[placeholder="sk-..."]'), 'smoke-classifier-fixture');
    const routingPanel = settings().querySelector('[aria-label="模型通道优先级"]');
    check(routingPanel.querySelector('select').value === 'neon', 'route editor should open on Neon');
    clickText('添加 API', routingPanel);
    await wait(() => routingPanel.querySelector('[data-route-kind="api"]'), 'custom route missing');
    clickText('保存并刷新环境', settings());
    await wait(() => settings()?.querySelector('[role="alert"]')?.textContent.includes('密钥'), 'empty API allowed');
    const routeRow = routingPanel.querySelector('[data-route-kind="api"]');
    writeText(routeRow.querySelector('input[type="url"]'), 'https://test.invalid/v1');
    writeText(routeRow.querySelector('input[type="password"]'), 'offline-route-fixture');
    click('[aria-label="上移API #1"]', routingPanel);
    await wait(() => routingPanel.querySelectorAll('li')[1].dataset.routeKind === 'api', 'route reorder failed');
    click('[aria-label="移除默认 API"]', routingPanel);
    await wait(() => routingPanel.querySelectorAll('li').length === 2, 'route removal failed');
    clickText('测试此模型', routingPanel);
    await wait(() => routingPanel.querySelector('[data-model-probe="skipped"]'), 'model probe did not use offline guard');
    check(!(await config()).modelRoutes?.neon, 'testing saved a draft route');
    click('[data-settings-tab="qq_push"]', settings());
    await wait(() => settings()?.innerText.includes('启用任务通知与'), 'Notification settings did not render');
    click('[data-settings-tab="mcp"]', settings());
    await wait(() => settings()?.innerText.includes('已配置 MCP Servers'), 'MCP settings did not render');
    click('[data-settings-tab="models_system"]', settings());
    const updates = await wait(() => settings()?.querySelector('[aria-label="应用更新"]'), 'update panel missing');
    const state = await window.aiHub.updateApp('status');
    check(updates.innerText.includes('Trio v' + state.current) && state.automatic, 'update version or defaults missing');
    if (state.mode !== 'source') {
      click('input[type="checkbox"]', updates);
      await wait(async () => !(await window.aiHub.updateApp('status')).automatic, 'update toggle failed');
    }
    clickText('检查更新', updates);
    await wait(() => updates.innerText.includes('检查未完成'), 'offline check failure missing');
    const guardrails = await wait(() => settings()?.querySelector('[aria-label="全局运行安全护栏"]'), 'system guardrails did not render');
    const failover = [...guardrails.querySelectorAll('label')]
      .find((label) => label.textContent.includes('自动判断时允许切换至备选模型'))?.querySelector('input');
    check(failover?.checked, 'default failover checkbox missing');
    failover.click();
    await wait(async () => (await config()).defaultSwitches.enableAutoFailover === false, 'guardrail was not saved');
    const local = settings().querySelector('[data-local-settings]');
    const router = settings().querySelector('[aria-label="智能路由模型"]');
    check(router.value === 'neon' && router.querySelector('option[value="astra"]'), 'missing Neon default or Astra option');
    router.value = 'astra';
    router.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => settings()?.innerText.includes('可能产生 API 费用'), 'cloud disclosure missing');
    check(local, 'local model settings missing');
    clickText('LM Studio', local);
    await wait(() => local.querySelector('[aria-label="本地服务地址"]').value.endsWith(':1234/v1'), 'local provider not selected');
    writeText(local.querySelector('[aria-label="本地模型 ID"]'), 'smoke-local:7b');
    await wait(() => [...local.querySelectorAll('button')].find(item => item.textContent === '添加模型' && !item.disabled), 'local add disabled');
    clickText('添加模型', local);
    await wait(() => settings().innerText.includes('本地 · smoke-local:7b'), 'local spec missing');
    clickText('保存并刷新环境', settings());
    await wait(() => {
      const error = settings()?.querySelector('[data-save-error]');
      if (error) throw new Error('Settings validation: ' + error.textContent.slice(0,150));
      return !settings();
    }, 'settings did not close', 500);
    const localId = (await config()).customModels.find(model => model.vendor === 'local')?.id;
    check(localId?.startsWith('local:'), 'local model was not saved');
    check((await config()).routingModelId === 'astra', 'cloud router was not saved');
    check((await config()).modelRoutes.neon.map(item => item.kind).join(',') === 'cli,api', 'Neon order was not saved');

    const taskField = () => document.querySelector('textarea[aria-label="任务指令"]');
    stage('settings');
    writeText(taskField(), '修改按钮颜色');
    await wait(() => document.querySelector('[data-route-preview]')?.textContent.includes('单模型'), 'simple task not routed');
    check(document.querySelector('[data-route-preview]').textContent.includes('云端'), 'cloud preview missing');
    const criteria = document.querySelector('textarea[aria-label="验收条件"]');
    check(!criteria.closest('details').open, 'acceptance should be collapsed initially');
    criteria.closest('details').open = true;
    writeText(criteria, '需要确保支付权限不变');
    await wait(() => document.querySelector('[data-route-preview]')?.textContent.includes('三方全审'), 'acceptance did not affect preview');
    writeText(criteria, '');
    criteria.closest('details').open = false;
    writeText(taskField(), '重构支付权限');
    await wait(() => document.querySelector('[data-route-preview]')?.textContent.includes('三方全审'), 'high-risk task not routed');
    click('[data-composer-workflow-trigger]');
    await wait(composerMenu, 'route menu missing');
    click('[data-workflow-library]', composerMenu());
    const library = await wait(() => document.querySelector('[data-workflow-catalog]'), 'library did not open');
    check(library.querySelectorAll('[data-library-entry]').length === 7 && library.querySelector('[data-library-entry="frontend"]'), 'scenario list incomplete');
    writeText(library.querySelector('input'), '论文');
    await wait(() => library.querySelectorAll('[data-library-entry]').length === 1 && library.querySelector('[data-library-entry="reproduce"]'), 'workflow search failed');
    click('button[aria-label="关闭"]', library);
    await wait(() => !document.querySelector('[data-workflow-catalog]'), 'library did not close');

    click('[data-composer-workflow-trigger]');
    await wait(composerMenu, 'composer menu did not open');
    check(!canvas(), 'composer click opened the editor');
    clickText('零配额演练', composerMenu());
    await wait(async () => {
      const saved = await config();
      return saved.workflowRouting === 'auto' &&
        JSON.stringify(saved.activeWorkflowGraph) === JSON.stringify(savedModels.activeWorkflowGraph) &&
        Object.values(saved.defaultRoleBindings).every((binding) => binding.channel === 'dry_run_sim');
    }, 'automatic channel switch overwrote the previous manual workflow');
    await wait(() => !document.querySelector('[data-route-preview]')?.textContent.includes('云端'), 'simulation still advertises cloud classification');
    click('[data-composer-workflow-trigger]');
    await wait(() => !composerMenu(), 'menu did not close before pinning');
    clickText('固定当前流程', document.querySelector('[data-route-preview]'));
    await wait(async () => (await config()).workflowRouting === 'manual' && !document.querySelector('[data-route-preview]'), 'pinning did not disable routing');
    click('[data-composer-workflow-trigger]');
    await wait(composerMenu, 'manual composer menu missing');
    clickText('零配额演练', composerMenu());
    await wait(async () => {
      const saved = await config();
      const active = saved.activeWorkflowGraph;
      return active?.id === graph.id && active.nodes.every((node) =>
        node.kind === 'delivery_output' ? node.config.finalAuditorChannel === 'dry_run_sim' :
          !Object.hasOwn(node.config, 'modelSpecId') || node.config.channel === 'dry_run_sim') &&
        Object.values(saved.defaultRoleBindings).every((binding) => binding.channel === 'dry_run_sim');
    }, 'batch channel switch was not applied to graph and default bindings');
    const hover = (selector) => {
      const target = document.querySelector(selector);
      check(target, 'missing hover target ' + selector);
      target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    };
    const currentTier = () => composerMenu()?.querySelector('[data-tier-group][aria-current="true"]')?.dataset.tierGroup;
    let expectedTier = 'tier3';
    for (const [tier, partner, id] of [
      ['tier1', null, 'tier1_1'], ['tier2', 'astra', 'tier2_astra_3'], ['tier2', 'fable', 'tier2_fable_2'], ['tier3', null, graph.id],
    ]) {
      hover('[data-tier-group="' + tier + '"]');
      const fly = await wait(() => document.querySelector('[data-tier-flyout="' + tier + '"]'), 'tier menu did not open');
      check(currentTier() === expectedTier, 'hover changed the active workflow tier');
      if (partner) hover('[data-tier2-partner="' + partner + '"]');
      await wait(() => fly.querySelector('[data-workflow-template="' + id + '"]'), 'partner branches missing');
      check(fly.querySelectorAll('[data-workflow-template]').length === 3, 'expected all three execution branches');
      click('[data-workflow-template="' + id + '"]', fly);
      await wait(async () => !composerMenu() && (await config()).activeWorkflowGraph?.id === id, 'tier selection did not persist');
      check(!canvas(), 'template switch opened the editor');
      click('[data-composer-workflow-trigger]');
      await wait(composerMenu, 'composer menu did not reopen');
      expectedTier = tier;
      check(currentTier() === expectedTier, 'selected workflow tier was not marked current');
    }
    click('[data-open-workflow-editor]', composerMenu());
    await wait(() => countNodes() === graph.nodes.length, 'explicit canvas entry did not render nodes');
    const nodes = countNodes();
    const edges = canvas().querySelectorAll('svg [data-workflow-edge]').length;
    check(edges === graph.edges.length && !canvas().querySelector('.wf-parameters, .wf-editor-drawer'), 'canvas did not start compact');

    const planner = () => canvas().querySelector('[data-workflow-node="planner"]');
    const point = planner().querySelector('.wf-node-header').getBoundingClientRect();
    const pointer = (target, type, dx = 0, dy = 0) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 45, button: 0,
        clientX: point.left + 20 + dx, clientY: point.top + 12 + dy }));
    pointer(planner(), 'pointerdown');
    pointer(canvas(), 'pointerup', 2, 1);
    await wait(switchMenu, 'node click did not open the switch menu');
    check(!editor(), 'node click opened the parameter drawer');
    click('[data-node-model="' + localId + '"]', switchMenu());
    await wait(() => planner().querySelector('.wf-node-summary').textContent.includes('smoke-local'), 'local node binding missing');
    check(!switchMenu().innerText.includes('CLI/SDK'), 'local model exposed CLI channel');
    const otherModel = switchMenu().querySelector('[data-node-model][aria-pressed="false"]');
    check(otherModel, 'quick model list did not render');
    const modelName = otherModel.textContent.trim();
    otherModel.click();
    await wait(() => planner().querySelector('.wf-node-summary').textContent.includes(modelName), 'quick model switch did not update the node');
    check(!switchMenu().innerText.includes('CLI/SDK') && !switchMenu().innerText.includes('API 直连'), 'node exposed transport selection');
    clickText('按模型', switchMenu());
    await wait(() => planner().querySelector('.wf-node-summary').textContent.includes('按模型'), 'model mode missing');
    clickText('演练', switchMenu());
    await wait(() => planner().querySelector('.wf-node-summary').textContent.includes('演练'), 'simulation mode missing');
    clickText('max', switchMenu());
    await wait(() => planner().querySelector('.wf-node-summary').textContent.includes('max'), 'quick thinking switch did not update the node');
    click('[data-open-node-editor]', switchMenu());
    await wait(() => editor()?.querySelector('.wf-parameters'), 'explicit node editor did not open');
    const picker = [...editor().querySelectorAll('select')].find(el => el.lastElementChild?.textContent.includes('接入其他模型'));
    check(picker, 'inline model action missing');
    picker.value = picker.lastElementChild.value;
    picker.dispatchEvent(new Event('change', { bubbles:true }));
    await wait(hub,'inline service panel did not open');
    clickText('我的 AI 服务',hub());
    await wait(() => hub().querySelector('input[type=url]').value.endsWith('/service'), 'service reuse failed');
    writeText(hub().querySelector('textarea'),'inline-model');
    await wait(() => hub().innerText.includes('已选择 1 个模型'), 'manual ID missing');
    clickText('添加到 Trio',hub());
    await wait(() => !hub() && editor() && planner().querySelector('.wf-node-summary').textContent.includes('inline-model'),
      'inline model was not applied to current node');
    picker.value = otherModel.dataset.nodeModel;
    picker.dispatchEvent(new Event('change', {bubbles:true}));
    click('[data-close-node-editor]', editor());
    await wait(() => !editor(), 'the node editor did not close');
    const beforeDrag = planner().style.left;
    stage('inline model');
    pointer(planner(), 'pointerdown');
    pointer(canvas(), 'pointermove', 30, 18);
    pointer(canvas(), 'pointerup', 30, 18);
    await wait(() => planner().style.left !== beforeDrag, 'node drag did not move the card');
    check(!switchMenu() && !editor(), 'node drag opened the switch menu or editor');

    click('[data-canvas-design-trigger]', canvas());
    await wait(() => canvas()?.querySelector('[data-canvas-design-menu]'), 'design menu did not open');
    click('[data-design-edit-node]', canvas());
    await wait(() => editor()?.querySelector('.wf-parameters'), 'design menu editor did not open');
    click('[data-close-node-editor]', editor());
    await wait(() => !editor(), 'design menu editor did not close');
    click('[data-canvas-design-trigger]', canvas());
    await wait(() => canvas()?.querySelector('[data-canvas-design-menu]'), 'design menu did not reopen');
    click('[data-design-add-node]', canvas());
    await wait(() => canvas()?.querySelector('.wf-palette button'), 'design menu palette did not open');
    const headings = [...canvas().querySelectorAll('.wf-palette h3')].map((h) => h.textContent);
    check(headings.join(',') === '任务,人工交互,规划,执行,校验与审计,交付', 'unexpected or repeated palette categories: ' + headings);
    check(canvas().querySelector('.wf-palette').innerText.includes('人类节点'), 'human node missing from palette');
    click('.wf-palette button', canvas());
    await wait(() => countNodes() === nodes + 1, 'design menu did not add a node');
    click('[data-canvas-design-trigger]', canvas());
    await wait(() => canvas()?.querySelector('[data-canvas-design-menu]'), 'design menu did not open after creation');
    click('[data-design-delete-selection]', canvas());
    await wait(() => countNodes() === nodes, 'design menu did not delete the selected node');

    const design = async () => {
      click('[data-canvas-design-trigger]', canvas());
      return wait(() => canvas().querySelector('[data-canvas-design-menu]'), 'design menu missing');
    };
    await window.aiHub.saveConfig({ mcpServers: ['docs', 'projects'].map(id => ({
      id, name: id === 'docs' ? '文档检索' : '项目列表', transport: 'http', enabled: true,
      url: 'http://127.0.0.1:${port}/' + id,
    })) });
    click('[data-design-add-custom-node]', await design());
    const role = await wait(() => editor()?.querySelector('[data-node-execution-role]'), 'custom workbench missing');
    const portLabels = [...editor().querySelectorAll('[data-node-custom-input]')].map((input) => input.labels[0].textContent.trim());
    check(portLabels.join(',') === '任务,方案,指令,工作区,校验日志,审计结论,工具', 'incorrect dynamic input labels');
    const customCard = () => canvas().querySelector('[data-workflow-node="custom_agent"]');
    role.value = 'tool';
    role.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => editor()?.innerText.includes('按需工具节点由上游通过工具端口触发，无需输入端口'), 'tool role hint missing');
    check(!editor().querySelector('.wf-input-grid') && !customCard().querySelector('[data-wf-input]'), 'tool role exposed inputs');
    role.value = 'reviewer';
    role.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => customCard()?.querySelector('[data-wf-input="workspace"]'), 'reviewer sockets missing');
    click('[data-node-custom-input="task"]', editor());
    await wait(() => customCard()?.querySelector('[data-wf-input="task"]'), 'custom input did not appear');
    const libraryTitle = '终审专属节点';
    writeText([...editor().querySelectorAll('label')].find((label) => label.textContent === '节点名称').querySelector('input'), libraryTitle);
    await wait(() => customCard().innerText.includes(libraryTitle), 'custom node name was not updated');
    click('[data-node-skills] > summary', editor());
    for (const title of ['接口约定', '回归检查']) {
      click('[data-node-import-skill]', editor());
      writeText(await wait(() => editor().querySelector('[data-node-skill-text]'), 'skill input missing'), '# ' + title + '\\n仅用于审核');
      await wait(() => editor().querySelector('[data-node-bind-skill]:not(:disabled)'), 'skill did not become valid');
      click('[data-node-bind-skill]', editor());
      await wait(() => [...editor().querySelectorAll('.wf-access-picked')].some(row => row.textContent.includes(title)),
        'skill was not bound');
    }
    click('.wf-access-picked button[title="下移"]', editor());
    await wait(() => editor().querySelector('.wf-access-picked').textContent.includes('回归检查'), 'skills not reordered');
    click('[data-node-mcp] > summary', editor());
    const scope = editor().querySelector('[data-node-mcp-mode]');
    scope.value = 'pick';
    scope.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => editor().querySelector('[data-node-mcp-server="docs"]'), 'MCP server missing');
    click('[data-node-mcp-server="docs"]', editor());
    await wait(() => editor().querySelector('[data-node-probe]'), 'scoped probe missing');
    click('[data-node-probe]', editor());
    await wait(() => editor().querySelector('[data-node-mcp-tool="lookup"]'), 'tool discovery failed');
    click('[data-node-mcp-tool="lookup"]', editor());
    await wait(() => customCard().innerText.includes('1 个工具'), 'MCP summary missing');
    const panel = editor().querySelector('[data-node-access]');
    check(panel.scrollWidth <= panel.clientWidth + 1 && !panel.innerText.includes('127.0.0.1'), 'access panel overflow or raw URL');
    panel.scrollIntoView({ block: 'center' });
    click('[data-save-custom-node]', editor());
    const savedNode = await wait(async () => (await config()).savedCustomNodes?.find((n) =>
      n.config.executionRole === 'reviewer' && n.config.customInputs?.includes('task')), 'node library was not saved');
    check(!savedNode.config.allowMcpTools && savedNode.config.skillRefs?.length === 2 && savedNode.config.mcpBindings?.length === 1 &&
      savedNode.config.mcpBindings[0].tools.join(',') === 'lookup', 'node access missing from library');
    click('[data-share-single-node]', editor());
    await wait(() => document.querySelector('.wf-modal')?.innerText.includes('TRIONODE1'), 'node share dialog missing');
    const single = await window.aiHub.exportWorkflowNode(savedNode);
    const clean = (await window.aiHub.importWorkflowNode({ raw:single.shareCode })).node.config;
    check(!clean.skillRefs && !clean.allowMcpTools && !clean.mcpBindings && clean.rebindSkills && clean.rebindMcp,
      'node share retained local access');
    check(single.shareCode.startsWith('TRIONODE1:') && (await window.aiHub.importWorkflowNode({ raw: single.json })).node?.id === savedNode.id,
      'node share codec failed');
    const portable = await window.aiHub.exportWorkflowNode(savedNode, { includeResources:true });
    const incoming = JSON.parse(portable.json);
    check(incoming.resources.servers.length === 1 && incoming.resources.servers[0].url === 'http://127.0.0.1:${port}/docs'
      && incoming.resources.skills.length === 2, 'portable export lost endpoint or includes unrelated servers');
    const demo = ${JSON.stringify(demo)};
    incoming.resources.skills.push(demo);
    incoming.bindings[0].skillRefs.push({ digest:demo.digest, scripts:['scripts/verify.js'] });
    const nodeQq = await window.aiHub.pushWorkflowNodeToQq(savedNode);
    check(nodeQq.ok && nodeQq.details === 'mock_captured' && nodeQq.sentFiles[0].endsWith('.trio-node.json'), 'node QQ attachment failed');
    click('button[title="关闭"]', document.querySelector('.wf-modal'));
    click('[data-close-node-editor]', editor());
    click('[data-design-add-node]', await design());
    const search = await wait(() => canvas().querySelector('.wf-palette input'), 'palette search missing');
    writeText(search, ' ' + libraryTitle + ' ');
    const palette = search.closest('.wf-palette');
    await wait(() => palette.querySelector('.wf-library-item') && !palette.innerText.includes('架构规划节点'), 'library-only search failed');
    check(!palette.innerText.includes('没有匹配的节点'), 'empty state visible alongside matching library item');
    writeText(search, '没有这种节点-v999');
    await wait(() => palette.innerText.includes('没有匹配的节点') && !palette.querySelector('.wf-library-item'), 'missing empty state');
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(() => !canvas().querySelector('.wf-palette'), 'palette did not close');
    click('[data-design-import-node]', await design());
    writeText(await wait(() => document.querySelector('.wf-modal textarea'), 'node import dialog missing'), single.shareCode);
    await wait(() => document.querySelector('.wf-modal .wf-primary:not(:disabled)'), 'node paste disabled');
    click('.wf-modal .wf-primary');
    await wait(() => !document.querySelector('.wf-modal') && countNodes() === nodes + 2, 'node import did not append');
    click('[data-canvas-toggle-split]', canvas());
    await wait(() => document.querySelector('[data-composer-workflow-trigger]') && countNodes() === nodes + 2, 'split view missing');
    click('[data-canvas-toggle-split]', canvas());
    await wait(() => !document.querySelector('[data-composer-workflow-trigger]') && canvas(), 'full canvas missing');
    for (const raw of [single.json, single.shareCode]) {
      const count = countNodes();
      const transfer = new DataTransfer();
      transfer.items.add(new File([raw], 'renamed.json', { type: 'application/json' }));
      canvas().dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      await wait(() => countNodes() === count + 1, 'renamed node drop did not append exactly one node');
      check([...canvas().querySelectorAll('[data-workflow-node]')].at(-1).innerText.includes(libraryTitle), 'dropped node contents changed');
    }
    const beforePortableCount = countNodes();
    const dropBundle = new DataTransfer();
    dropBundle.items.add(new File([JSON.stringify(incoming)], 'portable.json', { type:'application/json' }));
    canvas().dispatchEvent(new DragEvent('drop', { dataTransfer:dropBundle, bubbles:true, cancelable:true }));
    const preview = await wait(() => document.querySelector('.wf-share-preview'), 'resource preview missing');
    const trust = document.querySelector('[data-share-trust]');
    check(!trust.checked && !document.querySelector('[data-share-install]') && preview.textContent.includes('scripts/verify.js')
      && preview.textContent.includes('lookup') && countNodes() === beforePortableCount, 'preview did not isolate permissions');
    check(!(await window.aiHub.nodeCatalog('')).skills.some(item => item.digest === demo.digest), 'preview imported local files');
    const dialog = document.querySelector('.wf-modal');
    check(dialog.scrollWidth <= dialog.clientWidth + 1, 'share preview overflow');
    click('[data-share-trust]', dialog);
    await wait(() => dialog.querySelector('[data-share-install]'), 'missing install option');
    click('[data-share-install]', dialog);
    click('.wf-primary', dialog);
    await wait(() => countNodes() === beforePortableCount + 1 && !document.querySelector('.wf-modal'), 'portable node not restored');
    check((await window.aiHub.nodeCatalog('')).skills.some(item => item.digest === demo.digest && !item.installed),
      'deferred install did not persist');
    click('button[title="保存工作流"]', canvas());
    await wait(async () => {
      const saved = await config();
      return saved.savedWorkflowGraphs.some((g) => g.id === saved.activeWorkflowGraph?.id);
    }, 'custom workflow was not saved');
    const sharedConfig = await config();
    const lastNode = sharedConfig.activeWorkflowGraph.nodes.at(-1);
    check(lastNode.config.skillRefs?.at(-1)?.scripts?.[0] === 'scripts/verify.js' &&
      lastNode.config.mcpBindings?.[0]?.tools?.join(',') === 'lookup' && sharedConfig.mcpServers.length === 2,
      'node bindings or existing servers changed');
    const withResources = await window.aiHub.exportWorkflowPackage(sharedConfig.activeWorkflowGraph, { includeResources:true });
    const reloaded = await window.aiHub.importWorkflowPackage({ raw: withResources.shareCode, enableSharedAccess:true });
    check(reloaded.graph.nodes.at(-1).config.skillRefs?.length === 3 && !reloaded.graph.nodes.at(-1).config.rebindSkills,
      'portable workflow did not restore from code');
    const bundle = await window.aiHub.exportWorkflowPackage(graph);
    const code = await window.aiHub.importWorkflowPackage({ raw: bundle.shareCode });
    const json = await window.aiHub.importWorkflowPackage({ raw: bundle.json });
    const qq = await window.aiHub.pushWorkflowToQq(graph);
    const share = bundle.shareCode.startsWith('TRIO1:') && code.graph?.id === graph.id
      && json.graph?.nodes.length === nodes && json.graph?.edges.length === edges;
    const qqFile = qq.ok && qq.details === 'mock_captured' && qq.sentFiles[0]?.endsWith('.trio.json');
    check(share && qqFile, 'share package or QQ mock did not round trip');

    click('[data-canvas-back]', canvas());
    await wait(() => !canvas(), 'dialogue view did not close the canvas');
    click('[data-composer-workflow-trigger]');
    await wait(composerMenu, 'composer menu did not reopen');
    check(currentTier() === 'custom', 'saved custom workflow tier was not marked current');
    clickText('一键导出分享...', composerMenu());
    const shareDialog = await wait(() => document.querySelector('.wf-modal'), 'global share dialog did not open');
    check(!canvas() && getComputedStyle(shareDialog.parentElement).position === 'fixed', 'share is not a global overlay');
    click('button[title="关闭"]', shareDialog);
    click('[data-composer-workflow-trigger]');
    clickText('导入工作流...', await wait(composerMenu, 'composer menu did not reopen'));
    const importDialog = await wait(() => document.querySelector('.wf-modal textarea'), 'global import dialog did not open');
    const alternateBundle = await window.aiHub.exportWorkflowPackage(alternate);
    writeText(importDialog, alternateBundle.shareCode);
    await wait(() => [...document.querySelectorAll('.wf-modal button')].some((item) =>
      item.textContent.trim() === '导入粘贴内容' && !item.disabled), 'paste import is disabled');
    clickText('导入粘贴内容', document.querySelector('.wf-modal'));
    const imported = await wait(async () => {
      const active = (await config()).activeWorkflowGraph;
      return active?.name === alternate.name && active.id !== alternate.id && active;
    }, 'imported graph was not activated');
    check(!canvas(), 'import switched away from the dialogue view');

    click('[data-composer-workflow-trigger]');
    click('[data-open-workflow-editor]', await wait(composerMenu, 'missing editor after import'));
    await wait(() => countNodes() === alternate.nodes.length, 'imported canvas did not open');
    const deliveryEdge = imported.edges.findIndex(edge => edge.target === 'delivery');
    pointer(canvas().querySelectorAll('.wf-wire-hit')[deliveryEdge], 'pointerdown');
    click('[data-insert-human]', await design());
    const promptField = await wait(() => editor()?.querySelector('[data-human-prompt]'), 'human editor missing');
    check(countNodes() === alternate.nodes.length + 1 &&
      canvas().querySelectorAll('[data-workflow-edge]').length === alternate.edges.length + 1 &&
      !editor().innerText.includes('后置校验命令'), 'human insertion changed the wrong edges or enabled commands');
    writeText(promptField, '确认本轮文件变更');
    await wait(() => canvas().querySelector('[data-workflow-node="human_input"]').textContent.includes('确认本轮文件变更'),
      'human prompt not reflected in the graph');
    click('[data-close-node-editor]', editor());
    click('button[title="保存工作流"]', canvas());
    await wait(async () => (await config()).activeWorkflowGraph?.nodes.some(n => n.config.humanPrompt === '确认本轮文件变更'),
      'human prompt did not persist');
    click('[data-canvas-back]', canvas());
    await wait(() => !canvas(), 'could not return to dialogue');

    const instruction = '[SIM_SLOW_TURN] 烟雾验收：从对话启动已选节点工作流';
    writeText(document.querySelector('textarea[aria-label="任务指令"]'), instruction);
    await wait(() => document.querySelector('[data-launch-draft-workflow]:not(:disabled)'), 'dialogue launch disabled');
    click('[data-launch-draft-workflow]');
    const stopButton = await wait(() => document.querySelector('button[aria-label="停止任务"]'), 'stop button missing', 500);
    const composer = stopButton.closest('[aria-label="对话输入框"]');
    const draft = composer?.querySelector('textarea');
    check(draft && !composer.querySelector('[aria-label="加入队列"]'), 'stop did not replace empty composer send');
    writeText(draft, '保留未发送的草稿');
    await wait(() => composer.querySelector('[aria-label="加入队列"]:not(:disabled)') &&
      composer.querySelector('[aria-label="停止任务"]') && composer.innerText.includes('立即插话'), 'stop conflicts with queue actions');
    click('button[aria-label="停止任务"]', composer);
    await wait(() => !composer.querySelector('[aria-label="停止任务"]') &&
      document.querySelector('header')?.innerText.includes('继续'), 'stop did not pause the workflow');
    check(draft.value === '保留未发送的草稿', 'stop discarded the draft');
    writeText(draft, '');
    const launched = await new Promise((resolve, reject) => {
      let lastStatus = 'awaiting creation';
      let answered = false;
      const stop = window.aiHub.onRunUpdated((run) => {
        if (run.instruction !== instruction) return;
        lastStatus = run.status + ' · ' + run.statusMessage;
        if (run.status === 'waiting_human_input' && !answered) {
          answered = true;
          (async () => {
            const form = await wait(() => document.querySelector('[data-human-input]'), 'human input card missing');
            check(form.innerText.includes('确认本轮文件变更') && form.querySelector('[data-human-submit]').disabled &&
              form.querySelector('details').textContent.includes('本轮文件变更'), 'human confirmation missing context or required reply');
            writeText(form.querySelector('textarea'), '确认交付');
            await wait(() => !form.querySelector('[data-human-submit]').disabled, 'human submit disabled');
            click('[data-human-submit]', form);
          })().catch(error => { clearTimeout(timer); stop(); reject(error); });
        } else if (run.status === 'ready_to_merge' || run.status === 'completed_merged') {
          clearTimeout(timer); stop(); resolve(run);
        } else if (['failed', 'waiting_plan_approval', 'waiting_human_arbitration', 'paused'].includes(run.status)) {
          clearTimeout(timer); stop(); reject(new Error('Dialogue graph stopped: ' + lastStatus));
        }
      });
      const timer = setTimeout(() => {
        stop(); reject(new Error('Dialogue graph timed out: ' + lastStatus));
      }, 60000);
      clickText('继续', document.querySelector('header'));
    });
    check(launched.executionMode === 'workflow_graph' && launched.workflowGraph?.id === imported.id &&
      launched.nodeStates?.coder?.status === 'passed' && launched.status === 'ready_to_merge', 'dialogue did not run the selected graph');
    await wait(() => document.querySelector('[data-thread-workflow-trigger]'), 'timeline workflow badge missing');
    click('[data-thread-workflow-trigger]');
    const human = launched.workflowGraph.nodes.find(n => n.kind === 'human_input');
    check(launched.nodeStates[human.id]?.summary === '确认交付' && !launched.nodeStates[human.id].calls,
      'human reply missing or used model calls');
    await wait(() => countNodes() === alternate.nodes.length + 1, 'timeline badge did not open the monitor');
    click('[data-workflow-node="coder"]', canvas());
    await wait(() => canvas()?.querySelector('.wf-details'), 'readonly node did not show runtime details');
    check(!editor() && !switchMenu(), 'readonly node opened an editing control');

    const fixture = await window.aiHub.createRun({
      instruction: '[SIM_PRIMARY_429] 烟雾验收：交付失败', repoPath: launched.repoPath,
      topology: launched.topology, switches: launched.switches, roleBindings: launched.roleBindings,
      workflowGraph: launched.workflowGraph,
    });
    const attention = await wait(() => [...document.querySelectorAll('main button')].find(button =>
      button.innerText.includes('点击处理') && button.innerText.includes('烟雾验收')), 'missing pending task', 250);
    attention.click();
    const card = await wait(() => document.querySelector('main section [role="alert"]')?.closest('section'), 'missing failure card');
    const remember = card.querySelector('input[type="checkbox"]');
    stage('dialogue');
    check(remember && !remember.checked && card.innerText.includes('自动判断') && card.innerText.includes('重试原模型'),
      'unsafe default or missing action');
    remember.click();
    await wait(() => remember.checked, 'remember choice disabled');
    clickText('暂停任务', card);
    await wait(async () => (await window.aiHub.getRun(fixture.id)).status === 'paused' &&
      await window.aiHub.getFailurePolicy(fixture.repoPath) === 'pause' && !card.isConnected, 'pause did not persist');
    click('header button[aria-label^="项目设置与记忆"]');
    const policy = await wait(() => document.querySelector('select[aria-label="模型交付失败时"]:not(:disabled)'), 'project policy unavailable');
    check(policy.value === 'pause', 'saved policy not shown');
    policy.value = 'ask';
    policy.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(async () => await window.aiHub.getFailurePolicy(fixture.repoPath) === 'ask', 'reset did not persist');

    return { modelServices:true, tierCatalog: true, customNodeShare: true, canvasNavigation: true, settingsTabs: tabIds.length, nodes, edges, share, split: true, qqFile, drag: true, nodeEditor: true, dialogueRun: true };
  })()`;
}
