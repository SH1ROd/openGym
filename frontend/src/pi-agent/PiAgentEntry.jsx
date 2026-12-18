import { useLocation, useNavigate } from 'react-router-dom'
import './pi-agent.css'

/**
 * Floating quick-access button to open the isolated Pi Agent screen from any tab.
 * Keeps upstream TabBar.jsx completely untouched.
 */
export default function PiAgentEntry() {
  const nav = useNavigate()
  const loc = useLocation()

  if (loc.pathname === '/pi-agent') return null

  return (
    <button
      type="button"
      className="pi-fab"
      onClick={() => nav('/pi-agent')}
      aria-label="打开 AI 私教 (Pi Agent)"
    >
      <span aria-hidden="true">✦</span>
      <span>AI 私教</span>
    </button>
  )
}
