// Sentinel — out-of-band permission & approval gate for side-effecting tools.
import { CONFIG, saveRuntimeSettings, tr } from './config.js';
import { readJson, updateJson, uid, logActivity } from './storage.js';
import { broadcast, pushNotification } from './notifications.js';
import { pluginToolHasSideEffects } from './plugins.js';
import { lastBrowserPage, hostOf } from './browser-page.js';

// In-memory live waiters for pending approvals: id -> { resolve, timer }
const pendingWaiters = new Map();
// Session-scoped approvals (reset on server restart)
const sessionApprovedKeys = new Set();

const isJobCheck = (toolName, args) => (toolName === 'run_python' && args.job && !args.code)
  || (toolName === 'run_on_machine' && ((args.list || !args.machine) || (args.job && !args.command))) // listing machines or checking a job runs nothing
  || ((toolName === 'run_powershell' || toolName === 'run_shell') && args.job && !args.command);

export function getPolicyKey(toolName, args = {}) {
  if (toolName.startsWith('mcp_') || toolName === 'connect_mcp') return 'mcp_tool';
  if (toolName === 'edit_file') return 'write_file'; // same permission as writing
  if (toolName === 'http_request') {
    const method = String(args.method || 'GET').toUpperCase();
    return method === 'GET' || method === 'HEAD' ? 'http_request_read' : 'http_request_write';
  }
  if (toolName === 'update_settings' && args.sentinel) return 'update_sentinel'; // the AI changing its own guard rails
  if (toolName === 'update_settings' && (args.persona || args.assistantName !== undefined)) return 'update_persona';
  return toolName;
}

export function getPolicy(toolName, args = {}) {
  if (!CONFIG.sentinel.enabled) return 'allow';
  if (isJobCheck(toolName, args)) return 'allow'; // checking or stopping a background job runs nothing new
  const key = getPolicyKey(toolName, args);
  const policies = CONFIG.sentinel.policies || {};
  if (key === 'update_persona') return policies.update_persona || 'ask'; // more specific than update_settings
  if (key === 'update_sentinel') return policies.update_sentinel === 'deny' ? 'deny' : 'ask'; // never silent
  if (policies[toolName]) return policies[toolName];
  if (policies[key]) return policies[key];
  if (toolName.startsWith('plugin_') && pluginToolHasSideEffects(toolName)) return policies.plugin_tool || 'ask';
  return 'allow';
}

// Browser tools (Playwright MCP): say what it will do, and on which site — "the Settings tab" isn't enough when two
// tabs are titled Settings.
const BROWSER_TOOL = /^mcp_.*(browser|playwright).*_(browser_[a-z_]+)$/i;
function summarizeBrowser(tool, args = {}) {
  const q = (s, n = 80) => `“${String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)}”`;
  const el = args.element ? q(args.element, 60) : tr('an element', '要素');
  let what;
  switch (tool) {
    case 'browser_navigate': what = tr(`Open ${args.url || '?'}`, `${args.url || '?'} を開く`); break;
    case 'browser_navigate_back': what = tr('Go back', '前のページに戻る'); break;
    case 'browser_click': what = tr(`${args.doubleClick ? 'Double-click' : 'Click'} ${el}`, `${el} を${args.doubleClick ? 'ダブルクリック' : 'クリック'}`); break;
    case 'browser_type': what = tr(`Type ${q(args.text)} into ${el}${args.submit ? ' and submit' : ''}`, `${el} に ${q(args.text)} を入力${args.submit ? 'して送信' : ''}`); break;
    case 'browser_fill_form': {
      const f = Array.isArray(args.fields) ? args.fields : [];
      const names = f.map((x) => x?.name).filter(Boolean).slice(0, 4).join(', ');
      what = tr(`Fill in ${f.length} field${f.length === 1 ? '' : 's'}${names ? `: ${names}` : ''}`, `${f.length} 項目を入力${names ? `：${names}` : ''}`);
      break;
    }
    case 'browser_select_option': what = tr(`Choose ${q([].concat(args.values || []).join(', '))} in ${el}`, `${el} で ${q([].concat(args.values || []).join(', '))} を選ぶ`); break;
    case 'browser_press_key': what = tr(`Press ${args.key || '?'}`, `${args.key || '?'} キーを押す`); break;
    case 'browser_file_upload': { const n = [].concat(args.paths || []).length; what = tr(`Upload ${n} file${n === 1 ? '' : 's'}`, `ファイルを ${n} 件アップロード`); break; }
    case 'browser_handle_dialog': what = args.accept ? tr('Accept a dialog', 'ダイアログで OK を押す') : tr('Dismiss a dialog', 'ダイアログを閉じる'); break;
    case 'browser_drag': what = tr(`Drag ${q(args.startElement, 40)} to ${q(args.endElement, 40)}`, `${q(args.startElement, 40)} を ${q(args.endElement, 40)} へドラッグ`); break;
    case 'browser_evaluate': what = tr('Run a script on the page', 'ページでスクリプトを実行'); break;
    case 'browser_tabs': what = tr(`Tabs: ${args.action || '?'}${args.index !== undefined ? ` #${args.index}` : ''}`, `タブ操作：${args.action || '?'}${args.index !== undefined ? ` #${args.index}` : ''}`); break;
    default: what = `${tool}(${JSON.stringify(args).slice(0, 100)})`;
  }
  const page = lastBrowserPage();
  if (!page) return tr(`Browser: ${what}`, `ブラウザ：${what}`);
  const where = `${hostOf(page.url)}${page.title ? ` — ${q(page.title, 50)}` : ''}`;
  return tr(`Browser on ${where}: ${what}`, `ブラウザ（${where}）：${what}`);
}

export function summarizeAction(toolName, args = {}) {
  const b = toolName.match(BROWSER_TOOL);
  if (b) return summarizeBrowser(b[2], args);
  switch (toolName) {
    case 'send_email':
      return `Send email to ${args.to || '?'} — "${String(args.subject || '').slice(0, 80)}"`;
    case 'update_settings':
      if (args.persona || args.assistantName !== undefined) {
        const p = args.persona || {};
        return `Change personality${args.assistantName ? ` (name: ${args.assistantName})` : ''}: ${p.preset || ''}${p.custom ? ` — "${String(p.custom).slice(0, 120)}"` : ''}`;
      }
      return `Update Pond settings: ${Object.keys(args).join(', ')}`;
    case 'save_skill':
      return `Save skill "${args.name || '?'}" — ${String(args.description || '').slice(0, 100)}${args.from_artifact_id ? ` (+ template from artifact ${args.from_artifact_id})` : ''}`;
    case 'delete_skill':
      return `Delete skill "${args.name || '?'}"`;
    case 'install_skill':
      return `${args.list ? 'List' : 'Install'} skill${args.skill ? ` "${args.skill}"` : 's'} from GitHub: ${String(args.source || '?').slice(0, 120)}`;
    case 'write_file':
      return `Write file "${args.path || '?'}" (${String(args.content || '').length} chars)`;
    case 'edit_file': {
      const n = Array.isArray(args.edits) && args.edits.length ? args.edits.length : 1;
      return `Edit file "${args.path || '?'}" (${n} change${n === 1 ? '' : 's'})`;
    }
    case 'http_request':
      return `${String(args.method || 'POST').toUpperCase()} ${String(args.url || '').slice(0, 120)}`;
    case 'run_on_machine': {
      const lines = String(args.command || '').trim().split('\n');
      return `Run shell on ${args.machine || '?'}${args.background === true ? ' in the background' : ''} (${lines.length} line${lines.length === 1 ? '' : 's'}): ${(lines[0] || '').slice(0, 80)}`;
    }
    case 'run_python':
    case 'run_powershell':
    case 'run_shell': {
      const lines = String((toolName === 'run_python' ? args.code : args.command) || '').trim().split('\n');
      const first = (lines[0] || '').slice(0, 80);
      const what = { run_python: 'Python', run_powershell: 'PowerShell', run_shell: 'shell' }[toolName];
      const where = toolName === 'run_python' && args.machine ? ` on ${args.machine}` : toolName === 'run_powershell' && CONFIG.hostMachine ? ` on ${CONFIG.hostMachine}` : '';
      return `Run ${what} script${where}${args.background === true ? ' in the background' : ''} (${lines.length} line${lines.length === 1 ? '' : 's'}): ${first}`;
    }
    default:
      return `Run tool ${toolName}(${JSON.stringify(args).slice(0, 120)})`;
  }
}

export async function listApprovals() {
  const list = await readJson('approvals.json', []);
  return Array.isArray(list) ? list : [];
}

export async function listPendingApprovals() {
  const list = await listApprovals();
  return list.filter((a) => a.status === 'pending');
}

export async function requestApproval(toolName, args = {}, context = {}) {
  const policyKey = getPolicyKey(toolName, args);
  const policy = getPolicy(toolName, args);

  if (policy === 'allow') return { allowed: true };
  if (policy === 'deny') {
    await logActivity({
      kind: 'sentinel',
      level: 'warn',
      title: `Blocked ${toolName}`,
      detail: `Denied by Sentinel policy (${policyKey})`,
    });
    return { allowed: false, reason: `Blocked by Sentinel policy: "${policyKey}" is set to deny.` };
  }
  if (sessionApprovedKeys.has(policyKey) || sessionApprovedKeys.has(toolName)) {
    return { allowed: true, scope: 'session' };
  }

  const approval = {
    id: uid(),
    tool: toolName,
    policyKey,
    summary: summarizeAction(toolName, args),
    args,
    source: context.source || 'chat', // chat | proactive | job | task | subagent
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  const timeoutMs = Math.max(30, CONFIG.sentinel.approvalTimeoutSec || 300) * 1000;
  // Wait for the answer before anyone can see the question: sending the notifications takes a moment, and an answer
  // given in that moment used to be lost, leaving the tool waiting until the timeout.
  const answer = new Promise((resolve) => {
    const timer = setTimeout(async () => {
      pendingWaiters.delete(approval.id);
      await updateJson('approvals.json', [], (list) =>
        (Array.isArray(list) ? list : []).map((a) =>
          a.id === approval.id && a.status === 'pending'
            ? { ...a, status: 'expired', decidedAt: new Date().toISOString() }
            : a
        )
      );
      broadcast({ type: 'approval_resolved', id: approval.id, status: 'expired' });
      resolve({ allowed: false, reason: 'Approval request timed out before user responded.' });
    }, timeoutMs);

    pendingWaiters.set(approval.id, { resolve, timer, approval });
  });

  await updateJson('approvals.json', [], (list) => {
    const arr = Array.isArray(list) ? list : [];
    arr.unshift(approval);
    return arr.slice(0, 100);
  });

  await logActivity({
    kind: 'sentinel',
    level: 'warn',
    title: `Approval requested: ${toolName}`,
    detail: approval.summary,
    meta: { approvalId: approval.id },
  });

  broadcast({ type: 'approval_required', approval });
  await pushNotification({
    title: tr(`🛡️ Approval needed — ${CONFIG.assistantName}`, `🛡️ 承認が必要です — ${CONFIG.assistantName}`),
    body: approval.summary,
    urgency: 'critical',
    category: 'approval',
    tag: `approval-${approval.id}`,
    meta: { approvalId: approval.id, tool: toolName },
  });

  return answer;
}

export async function decideApproval(id, decision) {
  // decision: approve_once | approve_session | approve_always | deny
  const waiter = pendingWaiters.get(id);
  const approvals = await listApprovals();
  const target = waiter?.approval || approvals.find((a) => a.id === id);
  if (!target) return { ok: false, error: 'Approval not found' };

  const approved = decision !== 'deny';
  const status = approved ? 'approved' : 'denied';

  if (decision === 'approve_session') {
    sessionApprovedKeys.add(target.policyKey);
  } else if (decision === 'approve_always') {
    sessionApprovedKeys.add(target.policyKey);
    await saveRuntimeSettings({ sentinel: { policies: { [target.policyKey]: 'allow' } } });
  }

  await updateJson('approvals.json', [], (list) =>
    (Array.isArray(list) ? list : []).map((a) =>
      a.id === id ? { ...a, status, decision, decidedAt: new Date().toISOString() } : a
    )
  );

  await logActivity({
    kind: 'sentinel',
    level: approved ? 'info' : 'warn',
    title: `Sentinel ${status}: ${target.tool}`,
    detail: `${target.summary} (${decision})`,
  });

  broadcast({ type: 'approval_resolved', id, status, decision });

  if (waiter) {
    clearTimeout(waiter.timer);
    pendingWaiters.delete(id);
    waiter.resolve(
      approved
        ? { allowed: true, decision }
        : { allowed: false, reason: 'User denied this action via Sentinel.' }
    );
  }

  return { ok: true, id, status, decision };
}
