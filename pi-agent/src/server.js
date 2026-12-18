/* Isolated HTTP + SSE server for openGym Pi Agent sidecar.
 * Routes:
 *   GET    /api/pi-agent/health   - service & MCP readiness
 *   GET    /api/pi-agent/history  - current user's transcript & memory
 *   DELETE /api/pi-agent/history  - reset current user's transcript
 *   POST   /api/pi-agent/chat     - SSE streaming chat with tool execution
 */
import fs from 'node:fs';
import http from 'node:http';
import {
  authenticateRequest,
  clearTranscript,
  createUserAgent,
  getConfig,
  loadTranscript,
  saveTranscript,
  toUiMessages,
} from './agent-service.js';
import { clearMcpToolCache, loadOpenGymMcpTools, readUserMemory } from './mcp-tools.js';

const MAX_BODY_BYTES = 256 * 1024;
const activeRuns = new Map(); // uid -> Agent (prevent concurrent runs per user)

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function handleRequest(req, res) {
  const cfg = getConfig();
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  // 1. Health endpoint (no auth required for Docker healthcheck)
  if (req.method === 'GET' && (pathname === '/api/pi-agent/health' || pathname === '/health')) {
    let mcpTools = 0;
    let mcpError = null;
    if (cfg.mcpToken) {
      try {
        const list = await loadOpenGymMcpTools({ mcpUrl: cfg.mcpUrl, token: cfg.mcpToken });
        mcpTools = list.length;
      } catch (e) {
        mcpError = e.message;
      }
    }
    return sendJson(res, 200, {
      ok: true,
      model: cfg.llmModel,
      llmConfigured: !!cfg.llmApiKey,
      mcpConfigured: !!cfg.mcpToken,
      mcpTools,
      repoMounted: !!cfg.repoDir && fs.existsSync(cfg.repoDir),
      ...(mcpError ? { mcpError } : {}),
    });
  }

  // All user routes require a valid openGym session
  const user = await authenticateRequest(req, cfg);
  if (!user) {
    return sendJson(res, 401, { error: '请先登录 openGym 账号' });
  }
  const uid = user.id;

  // 2. Get history
  if (req.method === 'GET' && pathname === '/api/pi-agent/history') {
    const raw = loadTranscript(cfg.dataDir, uid);
    return sendJson(res, 200, {
      user: { id: user.id, name: user.name },
      model: cfg.llmModel,
      llmConfigured: !!cfg.llmApiKey,
      mcpConfigured: !!cfg.mcpToken,
      memory: readUserMemory(cfg.dataDir, uid),
      messages: toUiMessages(raw),
    });
  }

  // 3. Clear history
  if (req.method === 'DELETE' && pathname === '/api/pi-agent/history') {
    const running = activeRuns.get(uid);
    if (running) running.abort();
    clearTranscript(cfg.dataDir, uid);
    clearMcpToolCache();
    return sendJson(res, 200, { ok: true });
  }

  // 4. Streaming chat via SSE
  if (req.method === 'POST' && pathname === '/api/pi-agent/chat') {
    if (activeRuns.has(uid)) {
      return sendJson(res, 409, { error: 'AI 私教正在处理上一条消息，请稍等片刻。' });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }

    const message = String(body.message || '').trim();
    if (!message) {
      return sendJson(res, 400, { error: '消息不能为空' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const writtenTools = new Set();
    let agent;
    try {
      const created = await createUserAgent({
        cfg,
        uid,
        onWriteSuccess: toolName => writtenTools.add(toolName),
      });
      agent = created.agent;
      if (created.mcpWarning) {
        writeSse(res, 'warning', { message: created.mcpWarning });
      }
    } catch (e) {
      writeSse(res, 'error', { message: e.message });
      res.end();
      return;
    }

    activeRuns.set(uid, agent);
    req.on('close', () => {
      if (!res.writableEnded) agent.abort();
    });

    const unsubscribe = agent.subscribe(event => {
      if (event.type === 'message_update') {
        const ev = event.assistantMessageEvent;
        if (ev?.type === 'text_delta' && ev.delta) {
          writeSse(res, 'text_delta', { delta: ev.delta });
        } else if (ev?.type === 'thinking_delta' && ev.delta) {
          writeSse(res, 'thinking_delta', { delta: ev.delta });
        }
      } else if (event.type === 'tool_execution_start') {
        const tool = agent.state.tools.find(t => t.name === event.toolName);
        writeSse(res, 'tool_start', {
          id: event.toolCallId,
          name: event.toolName,
          label: tool?.label || event.toolName,
          args: event.args,
        });
      } else if (event.type === 'tool_execution_end') {
        writeSse(res, 'tool_end', {
          id: event.toolCallId,
          name: event.toolName,
          isError: !!event.isError,
        });
      }
    });

    try {
      await agent.prompt(message);
      await agent.waitForIdle();
      saveTranscript(cfg.dataDir, uid, agent.state.messages);

      if (agent.state.errorMessage) {
        writeSse(res, 'error', { message: agent.state.errorMessage });
      } else {
        writeSse(res, 'done', {
          syncRequired: writtenTools.size > 0,
          writtenTools: Array.from(writtenTools),
        });
      }
    } catch (e) {
      writeSse(res, 'error', { message: e?.message || '请求失败' });
    } finally {
      unsubscribe();
      activeRuns.delete(uid);
      if (!res.writableEnded) res.end();
    }
    return;
  }

  return sendJson(res, 404, { error: 'Not found' });
}

const cfg = getConfig();
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(err => {
    console.error('[pi-agent] unhandled error:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else if (!res.writableEnded) res.end();
  });
});

server.listen(cfg.port, '0.0.0.0', () => {
  console.log(`[pi-agent] listening on :${cfg.port} (model=${cfg.llmModel}, mcp=${cfg.mcpUrl})`);
});
