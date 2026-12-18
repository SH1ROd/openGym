/* Session manager & Pi Agent factory for openGym.
 * Uses @mariozechner/pi-agent-core + @mariozechner/pi-ai (DeepSeek / OpenAI-compatible).
 */
import fs from 'node:fs';
import path from 'node:path';
import { Agent } from '@mariozechner/pi-agent-core';
import { getModel } from '@mariozechner/pi-ai';
import { createMemoryTools, loadOpenGymMcpTools, readUserMemory } from './mcp-tools.js';
import { createRepoTools, createWorkspaceTools } from './workspace-tools.js';

const MAX_STORED_MESSAGES = 60;

export function getConfig() {
  return {
    port: Number(process.env.PI_AGENT_PORT || 3200),
    dataDir: process.env.DATA_DIR || path.resolve(process.cwd(), 'data'),
    repoDir: (process.env.REPO_DIR || '').trim(),
    apiUrl: (process.env.OPENGYM_API_URL || 'http://api:3000').replace(/\/+$/, ''),
    mcpUrl: process.env.OPENGYM_MCP_URL || 'http://mcp:3100/mcp',
    mcpToken: (process.env.OPENGYM_MCP_TOKEN || '').trim(),
    llmApiKey: (process.env.PI_LLM_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim(),
    llmBaseUrl: (process.env.PI_LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    llmModel: (process.env.PI_LLM_MODEL || 'deepseek-flash').trim(),
    llmThinking: (process.env.PI_LLM_THINKING || 'high').trim().toLowerCase(),
    systemPromptExtra: (process.env.PI_SYSTEM_PROMPT_EXTRA || '').trim(),
  };
}

export function resolveModel(cfg) {
  const isDeepSeek = cfg.llmBaseUrl.includes('deepseek.com');
  if (isDeepSeek) {
    try {
      const m = getModel('deepseek', cfg.llmModel);
      if (m) return { ...m, baseUrl: cfg.llmBaseUrl };
    } catch {
      // fall through to DeepSeek V4 / custom definition
    }
    const isV4 = /flash|v4|reasoner|r1/i.test(cfg.llmModel);
    return {
      id: cfg.llmModel,
      name: cfg.llmModel,
      api: 'openai-completions',
      provider: 'deepseek',
      baseUrl: cfg.llmBaseUrl,
      compat: {
        requiresReasoningContentOnAssistantMessages: true,
        thinkingFormat: 'deepseek',
      },
      reasoning: isV4,
      thinkingLevelMap: { minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max' },
      input: ['text'],
      cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
      contextWindow: isV4 ? 1000000 : 64000,
      maxTokens: isV4 ? 65536 : 8192,
    };
  }
  return {
    id: cfg.llmModel,
    name: cfg.llmModel,
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: cfg.llmBaseUrl,
    reasoning: /reasoner|r1|thinking/i.test(cfg.llmModel),
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

function sessionFile(dataDir, uid) {
  const safeUid = String(uid || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(dataDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safeUid}.json`);
}

export function loadTranscript(dataDir, uid) {
  try {
    const raw = fs.readFileSync(sessionFile(dataDir, uid), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return [];
  }
}

export function saveTranscript(dataDir, uid, messages) {
  const trimmed = Array.isArray(messages) ? messages.slice(-MAX_STORED_MESSAGES) : [];
  fs.writeFileSync(
    sessionFile(dataDir, uid),
    JSON.stringify({ updatedAt: new Date().toISOString(), messages: trimmed }, null, 2),
    'utf8'
  );
}

export function clearTranscript(dataDir, uid) {
  try {
    fs.unlinkSync(sessionFile(dataDir, uid));
  } catch {
    // ignore if absent
  }
}

/**
 * Convert Pi Agent raw transcript into compact UI-friendly chat items.
 */
export function toUiMessages(messages) {
  const out = [];
  for (const m of messages || []) {
    if (m.role === 'user') {
      const text = typeof m.content === 'string'
        ? m.content
        : (m.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
      if (text.trim()) out.push({ role: 'user', text: text.trim(), timestamp: m.timestamp });
    } else if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const text = blocks.filter(c => c.type === 'text').map(c => c.text).join('');
      const thinking = blocks.filter(c => c.type === 'thinking').map(c => c.thinking).join('');
      const tools = blocks
        .filter(c => c.type === 'toolCall')
        .map(c => ({ id: c.id, name: c.name, args: c.arguments }));
      if (text.trim() || tools.length) {
        out.push({
          role: 'assistant',
          text: text.trim(),
          ...(thinking.trim() ? { thinking: thinking.trim() } : {}),
          ...(tools.length ? { tools } : {}),
          timestamp: m.timestamp,
        });
      }
    }
  }
  return out;
}

function buildSystemPrompt(dataDir, uid, extra) {
  const memory = readUserMemory(dataDir, uid);
  const today = new Date().toISOString().slice(0, 10);
  return [
    '你是 openGym 里的专属 AI 私教（由 Pi Agent 驱动），可以直接通过工具读写用户的真实健身数据。',
    `今天日期：${today}。`,
    '',
    '工作准则：',
    '1. 回答简洁、口语化、像懂训练的真人私教，重点给结论和可执行建议。',
    '2. 凡是涉及用户的课表、历史训练、1RM、体重、围度、肌群均衡度，优先调用工具查询真实数据，不要凭空猜测。',
    '3. 用户口述完成了训练或体重记录时，先用 search_exercises / list_routines 等确认动作与参数，再调用 log_workout / log_bodyweight 写入，完成后简明汇报记录结果。',
    '4. 修改课表（update_routine / create_routine）前，先读取当前课表确认细节；删除课表（delete_routine）前必须明确向用户二次确认。',
    '5. 当用户提到长期伤病、器械限制、训练偏好或目标变化时，主动调用 save_memory 记住；需要整理长文（饮食日志、训练周报、个性化规则）时，可用 write_note / read_note / list_notes 在个人工作区自由读写。',
    '6. 当工具返回异常报错（例如 "no synced state yet"）或用户询问 openGym 的内部机制/算法/同步规则时，不要凭空猜测！优先调用 search_repo / read_repo_file 查阅只读源码和 docs/ 文档，基于真实代码给出准确根因和解决步骤（日常健身聊天不需要翻源码）。',
    '7. 默认使用中文回复（除非用户使用其他语言）。',
    extra ? `\n附加设定：\n${extra}` : '',
    memory ? `\n用户长期记忆（memory.md）：\n${memory}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * Verify the caller against openGym's own /api/me endpoint using forwarded Cookie / Authorization.
 */
export async function authenticateRequest(req, cfg) {
  const headers = {};
  if (req.headers.cookie) headers.cookie = req.headers.cookie;
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  if (!headers.cookie && !headers.authorization) return null;

  try {
    const res = await fetch(`${cfg.apiUrl}/api/me`, { headers });
    if (!res.ok) return null;
    const data = await res.json();
    const user = data?.user || data;
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

export async function createUserAgent({ cfg, uid, onWriteSuccess }) {
  if (!cfg.llmApiKey) {
    throw new Error('PI_LLM_API_KEY 未配置，请在 .env 中填入 DeepSeek API Key。');
  }

  let mcpTools = [];
  let mcpWarning = null;
  if (cfg.mcpToken) {
    try {
      mcpTools = await loadOpenGymMcpTools({
        mcpUrl: cfg.mcpUrl,
        token: cfg.mcpToken,
        onWriteSuccess,
      });
    } catch (err) {
      mcpWarning = `MCP 工具加载失败（${err.message}），当前仅启用记忆工具。`;
    }
  } else {
    mcpWarning = 'OPENGYM_MCP_TOKEN 未配置，当前无法读写 openGym 训练数据。';
  }

  const tools = [
    ...mcpTools,
    ...createMemoryTools(cfg.dataDir, uid),
    ...createWorkspaceTools(cfg.dataDir, uid),
    ...createRepoTools(cfg.repoDir),
  ];
  const history = loadTranscript(cfg.dataDir, uid);
  const model = resolveModel(cfg);

  const allowedThinking = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  const thinkingLevel = model.reasoning && allowedThinking.has(cfg.llmThinking) ? cfg.llmThinking : 'off';

  const agent = new Agent({
    initialState: {
      systemPrompt: buildSystemPrompt(cfg.dataDir, uid, cfg.systemPromptExtra),
      model,
      thinkingLevel,
      tools,
      messages: history,
    },
    getApiKey: () => cfg.llmApiKey,
    sessionId: `opengym-${uid}`,
  });

  return { agent, mcpWarning, toolCount: tools.length };
}
