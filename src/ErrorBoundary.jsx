import React from 'react'

// Un plantage de rendu affiche l'erreur (et une reprise) au lieu d'un écran blanc.
export default class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null } }
  static getDerivedStateFromError(error) { return { error } }
  componentDidCatch(error, info) { console.error('[Woland] erreur de rendu :', error, info && info.componentStack) }
  render() {
    if (!this.state.error) return this.props.children
    const msg = String((this.state.error && (this.state.error.stack || this.state.error.message)) || this.state.error)
    const btn = { font: '13px system-ui, sans-serif', padding: '8px 14px', borderRadius: 10, border: '1px solid rgba(0,0,0,0.12)', background: '#fff', cursor: 'pointer', marginRight: 8 }
    return (
      <div style={{ position: 'fixed', inset: 0, background: '#fff', color: '#1d1d1f', padding: 28, font: '14px system-ui, sans-serif', overflow: 'auto' }}>
        <h3 style={{ margin: '0 0 8px' }}>Une erreur a interrompu l'affichage</h3>
        <p style={{ margin: '0 0 14px', color: '#555' }}>Copiez le message ci-dessous : il indique la cause exacte.</p>
        <pre style={{ whiteSpace: 'pre-wrap', background: '#f6f6f8', padding: 12, borderRadius: 10, fontSize: 12, maxHeight: '45vh', overflow: 'auto' }}>{msg}</pre>
        <button style={btn} onClick={() => location.reload()}>Recharger</button>
      </div>
    )
  }
}
