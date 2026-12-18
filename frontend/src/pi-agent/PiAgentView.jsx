import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { appBase, remoteAuth } from '../lib/api.js'
import { useStore } from '../store/useStore.js'
import './pi-agent.css'

const STARTER_PROMPTS = [
  '看看我今天计划该练什么，重量建议多少？',
  '分析一下我最近一周各肌群练得均衡吗？',
  '帮我记一下刚才的训练：哑铃卧推 20kg 3组12次',
  '记一下今天早上体重 72.5 kg',
]

function buildEndpoint(path) {
  const remote = remoteAuth()
  if (remote?.base) return remote.base.replace(/\/+$/, '') + path
  const base = (appBase() || '').replace(/\/+$/, '')
  return base + path
}

function buildHeaders(extra = {}) {
  const remote = remoteAuth()
  return {
    ...(remote?.headers || {}),
    ...extra,
  }
}

export default function PiAgentView() {
  const nav = useNavigate()
  const pullState = useStore(s => s.pullState)

  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(true)
  const [streaming, setStreaming] = useState(false)
  const [meta, setMeta] = useState({ model: '', llmConfigured: false, mcpConfigured: false, memory: '' })
  const [warning, setWarning] = useState('')
  const [error, setError] = useState('')
  const [showMemory, setShowMemory] = useState(false)

  const listRef = useRef(null)
  const abortRef = useRef(null)

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      if (listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight
      }
    })
  }

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const res = await fetch(buildEndpoint('/api/pi-agent/history'), {
          credentials: 'include',
          headers: buildHeaders(),
        })
        const data = await res.json().catch(() => ({}))
        if (!active) return
        if (!res.ok) {
          setError(data.error || `无法连接 Pi Agent 服务 (HTTP ${res.status})`)
        } else {
          setMessages(Array.isArray(data.messages) ? data.messages : [])
          setMeta({
            model: data.model || '',
            llmConfigured: data.llmConfigured !== false,
            mcpConfigured: data.mcpConfigured !== false,
            memory: data.memory || '',
          })
          if (!data.llmConfigured) {
            setWarning('尚未在 .env 中配置 PI_LLM_API_KEY（DeepSeek API Key）。')
          } else if (!data.mcpConfigured) {
            setWarning('尚未配置 OPENGYM_MCP_TOKEN，当前仅可聊天和记记忆，无法读写训练数据。')
          }
        }
      } catch (e) {
        if (active) setError(`连接失败：${e.message}`)
      } finally {
        if (active) {
          setLoading(false)
          scrollToBottom()
        }
      }
    })()
    return () => {
      active = false
      abortRef.current?.abort()
    }
  }, [])

  const sendMessage = async rawText => {
    const text = String(rawText ?? input).trim()
    if (!text || streaming) return

    setError('')
    setInput('')
    setStreaming(true)

    const userMsg = { role: 'user', text, timestamp: Date.now() }
    const assistantMsg = { role: 'assistant', text: '', thinking: '', tools: [], timestamp: Date.now() }

    setMessages(prev => [...prev, userMsg, assistantMsg])
    scrollToBottom()

    const ctrl = new AbortController()
    abortRef.current = ctrl

    const updateLastAssistant = updater => {
      setMessages(prev => {
        if (!prev.length) return prev
        const next = prev.slice()
        const idx = next.length - 1
        next[idx] = updater({ ...next[idx] })
        return next
      })
      scrollToBottom()
    }

    try {
      const res = await fetch(buildEndpoint('/api/pi-agent/chat'), {
        method: 'POST',
        credentials: 'include',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ message: text }),
        signal: ctrl.signal,
      })

      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || `HTTP ${res.status}`)
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        const frames = buffer.split('\n\n')
        buffer = frames.pop() || ''

        for (const frame of frames) {
          const lines = frame.split('\n')
          let eventName = 'message'
          let dataStr = ''
          for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim()
          }
          if (!dataStr) continue
          let payload
          try {
            payload = JSON.parse(dataStr)
          } catch {
            continue
          }

          if (eventName === 'text_delta') {
            updateLastAssistant(m => ({ ...m, text: (m.text || '') + (payload.delta || '') }))
          } else if (eventName === 'thinking_delta') {
            updateLastAssistant(m => ({ ...m, thinking: (m.thinking || '') + (payload.delta || '') }))
          } else if (eventName === 'tool_start') {
            updateLastAssistant(m => ({
              ...m,
              tools: [...(m.tools || []), { id: payload.id, name: payload.name, label: payload.label || payload.name, status: 'running' }],
            }))
          } else if (eventName === 'tool_end') {
            updateLastAssistant(m => ({
              ...m,
              tools: (m.tools || []).map(t => (t.id === payload.id ? { ...t, status: payload.isError ? 'err' : 'done' } : t)),
            }))
          } else if (eventName === 'warning') {
            setWarning(payload.message || '')
          } else if (eventName === 'error') {
            setError(payload.message || 'AI 私教出错了')
          } else if (eventName === 'done') {
            if (payload.syncRequired && typeof pullState === 'function') {
              pullState().catch(() => {})
            }
          }
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        setError(e.message || '请求失败')
      }
    } finally {
      setStreaming(false)
      abortRef.current = null
    }
  }

  const clearHistory = async () => {
    if (streaming) return
    try {
      await fetch(buildEndpoint('/api/pi-agent/history'), {
        method: 'DELETE',
        credentials: 'include',
        headers: buildHeaders(),
      })
      setMessages([])
      setError('')
    } catch (e) {
      setError(e.message)
    }
  }

  const onKeyDown = e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  }

  return (
    <div className="pi-page">
      <header className="pi-header">
        <div className="pi-header-left">
          <button type="button" className="pi-icon-btn" onClick={() => nav(-1)}>
            ← 返回
          </button>
          <div className="pi-title-wrap">
            <h1 className="pi-title">AI 私教 · Pi Agent</h1>
            <p className="pi-subtitle">
              {loading ? '连接中…' : (
                <>
                  {meta.model ? `${meta.model} · ` : ''}
                  {meta.mcpConfigured ? '已连接训练数据工具' : '未配置 MCP Token（仅聊天与记忆）'}
                </>
              )}
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {meta.memory && (
            <button type="button" className="pi-icon-btn" onClick={() => setShowMemory(v => !v)}>
              记忆
            </button>
          )}
          <button type="button" className="pi-icon-btn" onClick={clearHistory} disabled={streaming || !messages.length}>
            清空
          </button>
        </div>
      </header>

      {showMemory && meta.memory && (
        <div className="pi-banner">
          <strong>长期记忆（memory.md）</strong>
          <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{meta.memory}</div>
        </div>
      )}

      {warning && <div className="pi-banner">{warning}</div>}
      {error && <div className="pi-banner error">{error}</div>}

      <main className="pi-messages" ref={listRef}>
        {loading ? (
          <div className="pi-empty"><p>正在加载会话…</p></div>
        ) : !messages.length ? (
          <div className="pi-empty">
            <h2>你的专属健身 Agent</h2>
            <p>支持语音输入法直接对话：查课表、记训练组数、记体重、调计划。</p>
            <div className="pi-chips">
              {STARTER_PROMPTS.map(p => (
                <button key={p} type="button" className="pi-chip" onClick={() => sendMessage(p)}>
                  {p}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m, idx) => (
            <div key={idx} className={`pi-msg ${m.role}`}>
              {m.role === 'assistant' && m.tools?.length > 0 && (
                <div className="pi-tools">
                  {m.tools.map((t, ti) => (
                    <span key={t.id || ti} className={`pi-tool-pill ${t.status || 'done'}`}>
                      {t.status === 'running' ? '⏳' : t.status === 'err' ? '✕' : '✓'} {t.label || t.name}
                    </span>
                  ))}
                </div>
              )}
              {m.role === 'assistant' && m.thinking && (
                <details className="pi-thinking">
                  <summary>思考过程</summary>
                  <pre>{m.thinking}</pre>
                </details>
              )}
              <div>{m.text || (streaming && idx === messages.length - 1 ? '正在思考…' : '')}</div>
            </div>
          ))
        )}
      </main>

      <footer className="pi-composer">
        <textarea
          className="pi-input"
          rows={1}
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="语音或打字：记组数、改计划、问私教…"
          disabled={streaming}
        />
        <button
          type="button"
          className="pi-send"
          onClick={() => sendMessage()}
          disabled={streaming || !input.trim()}
        >
          {streaming ? '…' : '发送'}
        </button>
      </footer>
    </div>
  )
}
