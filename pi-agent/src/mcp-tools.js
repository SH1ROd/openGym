/* Bridges openGym's official Streamable HTTP MCP server (http://mcp:3100/mcp)
 * into Pi Agent `AgentTool` objects, plus local persistent trainer memory tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Type } from '@mariozechner/pi-ai';

export const WRITE_TOOL_NAMES = new Set([
  'log_workout',
  'create_routine',
  'update_routine',
  'delete_routine',
  'log_bodyweight',
  'create_exercise',
]);

const TOOL_LABELS = {
  list_routines: '查看课表列表',
  get_routine: '读取课表详情',
  preview_session: '预览今日目标',
  get_week_plan: '查看周计划',
  list_workouts: '查看训练记录',
  get_workout: '读取训练详情',
  get_bodyweight: '查看体重记录',
  estimate_1rm: '估算 1RM',
  get_measurements: '查看身体围度',
  muscle_balance: '分析肌群均衡',
  get_programme: '查看周期计划',
  search_exercises: '搜索动作库',
  list_favourites: '查看收藏动作',
  log_workout: '记录训练',
  create_routine: '创建课表',
  update_routine: '更新课表',
  delete_routine: '删除课表',
  log_bodyweight: '记录体重',
  create_exercise: '新建自定义动作',
};

function memoryPath(dataDir, uid) {
  const safeUid = String(uid || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(dataDir, 'memory');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safeUid}.md`);
}

export function readUserMemory(dataDir, uid) {
  try {
    return fs.readFileSync(memoryPath(dataDir, uid), 'utf8').trim();
  } catch {
    return '';
  }
}

export function createMemoryTools(dataDir, uid) {
  return [
    {
      name: 'read_memory',
      label: '读取私教长期记忆',
      description: 'Read the user\'s persistent fitness notes, injuries, preferences, and goals saved across sessions.',
      parameters: Type.Object({}),
      async execute() {
        const text = readUserMemory(dataDir, uid);
        return {
          content: [{ type: 'text', text: text || '(No memory saved yet.)' }],
          details: { empty: !text },
        };
      },
    },
    {
      name: 'save_memory',
      label: '更新私教长期记忆',
      description: 'Overwrite the user\'s persistent memory markdown file (injuries, equipment notes, preferences, long-term goals). Keep it concise and structured.',
      parameters: Type.Object({
        content: Type.String({ description: 'Full updated markdown content to save (max 4000 chars).' }),
      }),
      async execute(_toolCallId, params) {
        const clean = String(params?.content || '').trim().slice(0, 4000);
        fs.writeFileSync(memoryPath(dataDir, uid), clean + '\n', 'utf8');
        return {
          content: [{ type: 'text', text: 'Memory saved.' }],
          details: { length: clean.length },
        };
      },
    },
  ];
}

/**
 * Call openGym MCP server once using Streamable HTTP transport.
 * openGym's MCP HTTP server is stateless (fresh server per request), so creating
 * a short-lived client per operation stays resilient across container restarts.
 */
async function withMcpClient(mcpUrl, token, fn) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client({ name: 'opengym-pi-agent', version: '0.1.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function normalizeJsonSchema(inputSchema) {
  if (!inputSchema || typeof inputSchema !== 'object') {
    return { type: 'object', properties: {} };
  }
  return {
    type: 'object',
    properties: inputSchema.properties || {},
    ...(Array.isArray(inputSchema.required) && inputSchema.required.length
      ? { required: inputSchema.required }
      : {}),
  };
}

let cachedToolDefs = null;
let cachedAt = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

export async function loadOpenGymMcpTools({ mcpUrl, token, onWriteSuccess }) {
  if (!mcpUrl || !token) return [];

  const now = Date.now();
  if (!cachedToolDefs || now - cachedAt > CACHE_TTL_MS) {
    const listed = await withMcpClient(mcpUrl, token, client => client.listTools());
    cachedToolDefs = listed.tools || [];
    cachedAt = now;
  }

  return cachedToolDefs.map(tool => ({
    name: tool.name,
    label: TOOL_LABELS[tool.name] || tool.name,
    description: tool.description || tool.name,
    parameters: normalizeJsonSchema(tool.inputSchema),
    async execute(_toolCallId, params) {
      const result = await withMcpClient(mcpUrl, token, client =>
        client.callTool({ name: tool.name, arguments: params || {} })
      );

      const textParts = (result.content || [])
        .map(item => {
          if (item.type === 'text') return { type: 'text', text: item.text };
          return { type: 'text', text: JSON.stringify(item) };
        });

      const content = textParts.length
        ? textParts
        : [{ type: 'text', text: JSON.stringify(result) }];

      if (result.isError) {
        throw new Error(content.map(c => c.text).join('\n') || `MCP tool ${tool.name} failed`);
      }

      if (WRITE_TOOL_NAMES.has(tool.name) && typeof onWriteSuccess === 'function') {
        onWriteSuccess(tool.name);
      }

      return {
        content,
        details: { tool: tool.name, isWrite: WRITE_TOOL_NAMES.has(tool.name) },
      };
    },
  }));
}

export function clearMcpToolCache() {
  cachedToolDefs = null;
  cachedAt = 0;
}
