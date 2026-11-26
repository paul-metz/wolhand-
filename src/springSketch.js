// Reconnaissance d'un ressort dessiné à main levée (zigzag « /\/\/\ » ou spires « eeee »).
// Entrée : points écran [{x, y}] ; sortie : { a, b, coils, amp, length } ou null. Module pur, sans dépendance.
const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y)

function resample(pts, step) {
  const out = [{ x: pts[0].x, y: pts[0].y }]
  let acc = 0
  for (let i = 1; i < pts.length; i++) {
    let a = pts[i - 1]
    const b = pts[i]
    let d = dist(a, b)
    while (acc + d >= step && d > 0) {
      const t = (step - acc) / d
      a = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
      out.push(a)
      d = dist(a, b)
      acc = 0
    }
    acc += d
  }
  return out
}

export const SKETCH = { minLength: 90, minAmp: 7, minCrossings: 5 }

export function recognizeSpring(raw) {
  if (!raw || raw.length < 12) return null
  const P = resample(raw, 4)
  if (P.length < 20) return null
  // axe principal (ACP) : un ressort est un trait allongé qui oscille de part et d'autre de son axe
  let mx = 0, my = 0
  for (const p of P) { mx += p.x; my += p.y }
  mx /= P.length; my /= P.length
  let sxx = 0, syy = 0, sxy = 0
  for (const p of P) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy)
  let ex = Math.cos(ang), ey = Math.sin(ang)
  if ((P[P.length - 1].x - P[0].x) * ex + (P[P.length - 1].y - P[0].y) * ey < 0) { ex = -ex; ey = -ey } // du début vers la fin du geste
  const nx = -ey, ny = ex
  const u = P.map((p) => (p.x - mx) * ex + (p.y - my) * ey)
  const v = P.map((p) => (p.x - mx) * nx + (p.y - my) * ny)
  const uext = Math.max(...u) - Math.min(...u)
  if (uext < SKETCH.minLength) return null

  const sv = [...v].sort((a, b) => a - b)
  const amp = (sv[Math.floor(sv.length * 0.95)] - sv[Math.floor(sv.length * 0.05)]) / 2
  if (amp < SKETCH.minAmp) return null // trop plat : une simple ligne
  if (uext / (2 * amp) < 1.5) return null // plus large que long : pas un ressort

  // passages de l'axe, avec hystérésis (le bruit de la main ne compte pas)
  const th = 0.3 * amp
  let side = 0
  const cross = []
  for (let i = 0; i < v.length; i++) {
    const s = v[i] > th ? 1 : v[i] < -th ? -1 : 0
    if (s !== 0 && s !== side) { if (side !== 0) cross.push(i); side = s }
  }
  if (cross.length < SKETCH.minCrossings) return null
  // régularité : les demi-périodes ont une durée comparable
  const gaps = cross.slice(1).map((c, i) => c - cross[i])
  const mg = gaps.reduce((a, b) => a + b, 0) / gaps.length
  const sd = Math.sqrt(gaps.reduce((a, g) => a + (g - mg) ** 2, 0) / gaps.length)
  if (sd / mg > 0.6) return null
  // progression : le geste avance d'un bout à l'autre (pas un gribouillis qui reste sur place)
  const net = Math.abs(u[u.length - 1] - u[0])
  if (net < 0.65 * uext) return null
  let path = 0
  for (let i = 1; i < P.length; i++) path += dist(P[i - 1], P[i])
  if (path / uext < 1.5) return null

  const ua = u[0], ub = u[u.length - 1]
  const at = (t) => ({ x: mx + ex * t, y: my + ey * t })
  return {
    a: at(ua), b: at(ub),
    coils: Math.max(4, Math.min(22, Math.round(cross.length / 2))),
    amp,
    length: Math.abs(ub - ua),
  }
}
