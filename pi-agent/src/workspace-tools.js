/* Read-only repo inspection tools (docs & source) + sandboxed per-user notes workspace.
 * Strictly path-confined: cannot escape REPO_DIR or DATA_DIR/workspace/<uid>, never touches ./data or .env.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Type } from '@mariozechner/pi-ai';

const ALLOWED_TEXT_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.md', '.json', '.css', '.yaml', '.yml', '.txt']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'media']);

function resolveSafe(rootDir, relPath = '') {
  const root = path.resolve(rootDir);
  const cleaned = String(relPath || '').replace(/^[/\\]+/, '');
  const full = path.resolve(root, cleaned);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error('路径越界，已拒绝访问。');
  }
  return full;
}

function walkFiles(dir, rootDir, out, limit = 300) {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= limit) break;
    if (ent.name.startsWith('.env') || IGNORED_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, rootDir, out, limit);
    } else if (ent.isFile() && ALLOWED_TEXT_EXT.has(path.extname(ent.name).toLowerCase())) {
      out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
}

export function createRepoTools(repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) return [];

  return [
    {
      name: 'list_repo_files',
      label: '浏览项目文件',
      description: 'List source and documentation files under openGym repo (read-only). Use subdirs like "docs", "api", "mcp/src", or "frontend/src".',
      parameters: Type.Object({
        subdir: Type.Optional(Type.String({ description: 'Optional relative directory, e.g. "docs" or "mcp/src".' })),
        filter: Type.Optional(Type.String({ description: 'Optional case-insensitive filename substring filter.' })),
      }),
      async execute(_id, params) {
        const target = resolveSafe(repoDir, params?.subdir || '');
        const files = [];
        walkFiles(target, repoDir, files, 400);
        const q = String(params?.filter || '').trim().toLowerCase();
        const matched = q ? files.filter(f => f.toLowerCase().includes(q)) : files;
        return {
          content: [{ type: 'text', text: matched.slice(0, 120).join('\n') || '(no files matched)' }],
          details: { count: matched.length },
        };
      },
    },
    {
      name: 'search_repo',
      label: '搜索源码与文档',
      description: 'Search text across openGym docs and source code (read-only) to diagnose errors, sync rules, progression formulas, or MCP behavior.',
      parameters: Type.Object({
        query: Type.String({ description: 'Case-insensitive keyword or phrase to search for, e.g. "no synced state" or "hasData".' }),
        subdir: Type.Optional(Type.String({ description: 'Optional directory to narrow search, e.g. "docs", "mcp/src", "frontend/src", "api".' })),
      }),
      async execute(_id, params) {
        const query = String(params?.query || '').trim();
        if (!query) throw new Error('query 不能为空');
        const qLower = query.toLowerCase();
        const target = resolveSafe(repoDir, params?.subdir || '');
        const files = [];
        walkFiles(target, repoDir, files, 1500);

        const hits = [];
        const MAX_HITS = 30;
        for (const rel of files) {
          if (hits.length >= MAX_HITS) break;
          const full = path.join(repoDir, rel);
          let stat;
          try { stat = fs.statSync(full); } catch { continue; }
          if (stat.size > 512 * 1024) continue;
          let text;
          try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
          if (!text.toLowerCase().includes(qLower)) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) {
            if (lines[i].toLowerCase().includes(qLower)) {
              hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            }
          }
        }
        return {
          content: [{ type: 'text', text: hits.length ? hits.join('\n') : `未找到包含 "${query}" 的代码或文档。` }],
          details: { hits: hits.length },
        };
      },
    },
    {
      name: 'read_repo_file',
      label: '读取源码/文档',
      description: 'Read a line range from an openGym source or documentation file (read-only, max 200 lines per call).',
      parameters: Type.Object({
        file: Type.String({ description: 'Relative path from repo root, e.g. "docs/AI_COACH.md" or "mcp/src/remote.js".' }),
        startLine: Type.Optional(Type.Integer({ description: '1-based start line (default 1).' })),
        endLine: Type.Optional(Type.Integer({ description: '1-based end line (default startLine + 119, max 200 lines).' })),
      }),
      async execute(_id, params) {
        const full = resolveSafe(repoDir, params?.file);
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
          throw new Error(`文件不存在：${params?.file}`);
        }
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        const start = Math.max(1, Number(params?.startLine || 1));
        const end = Math.min(lines.length, Math.min(start + 199, Number(params?.endLine || start + 119)));
        const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
        return {
          content: [{ type: 'text', text: `// ${params.file} (lines ${start}-${end} of ${lines.length})\n${slice}` }],
          details: { totalLines: lines.length, start, end },
        };
      },
    },
  ];
}

function userWorkspaceDir(dataDir, uid) {
  const safeUid = String(uid || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(dataDir, 'workspace', safeUid);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ALLOWED_NOTE_EXT = new Set(['.md', '.txt', '.json']);

export function createWorkspaceTools(dataDir, uid) {
  const root = userWorkspaceDir(dataDir, uid);

  return [
    {
      name: 'list_notes',
      label: '查看个人笔记目录',
      description: 'List all files in the user\'s private Pi Agent workspace (diet logs, weekly reviews, custom rules, training notes).',
      parameters: Type.Object({}),
      async execute() {
        const files = [];
        walkFiles(root, root, files, 100);
        return {
          content: [{ type: 'text', text: files.length ? files.join('\n') : '(个人工作区暂无笔记文件)' }],
          details: { count: files.length },
        };
      },
    },
    {
      name: 'read_note',
      label: '读取个人笔记',
      description: 'Read a file from the user\'s private Pi Agent workspace.',
      parameters: Type.Object({
        filename: Type.String({ description: 'Relative filename inside workspace, e.g. "diet.md" or "weekly-review.md".' }),
      }),
      async execute(_id, params) {
        const full = resolveSafe(root, params?.filename);
        if (!fs.existsSync(full)) throw new Error(`笔记不存在：${params?.filename}`);
        const text = fs.readFileSync(full, 'utf8');
        return {
          content: [{ type: 'text', text }],
          details: { length: text.length },
        };
      },
    },
    {
      name: 'write_note',
      label: '写入个人笔记',
      description: 'Create or update a .md/.txt/.json file in the user\'s private Pi Agent workspace (max 16KB). Great for diet logs, weekly reviews, or custom trainer rules.',
      parameters: Type.Object({
        filename: Type.String({ description: 'Relative filename (.md, .txt, or .json), e.g. "diet.md" or "rules.md".' }),
        content: Type.String({ description: 'Full file content to write (max 16000 chars).' }),
      }),
      async execute(_id, params) {
        const name = String(params?.filename || '').trim();
        const ext = path.extname(name).toLowerCase();
        if (!ALLOWED_NOTE_EXT.has(ext)) {
          throw new Error('仅允许写入 .md / .txt / .json 文件。');
        }
        const full = resolveSafe(root, name);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const clean = String(params?.content || '').slice(0, 16000);
        fs.writeFileSync(full, clean, 'utf8');
        return {
          content: [{ type: 'text', text: `已保存 ${name}（${clean.length} 字符）。` }],
          details: { filename: name, length: clean.length },
        };
      },
    },
  ];
}
