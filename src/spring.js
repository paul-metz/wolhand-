// Ressort élastique interactif : réseau masses-ressorts 1D (chaîne de N points) en plan xy.
//   · chaque segment : F = −k·Δx − c·v (loi de Hooke + amortissement le long du segment)
//   · ressorts « de flexion » entre i et i+2 : la chaîne garde une allure de ressort (elle flambe quand on la comprime)
//   · extrémités saisissables par la main (suivi exact), fixes (épinglées) ou libres
//   · énergie élastique stockée en tirant → restituée en énergie cinétique au relâchement (oscillations)
// Rendu : tube spiralé dont la géométrie suit les nœuds en temps réel + flèches vertes de tension.
import * as THREE from 'three'

export const SPRING = {
  nodes: 16,
  length: 4.2, // longueur au repos (unités monde)
  mass: 1, // masse totale
  kDefault: 40, // raideur globale K (force par unité d'allongement total)
  cDefault: 1.0, // amortissement global (sous-amorti : le ressort vibre puis se calme)
  bend: 0.6, // raideur de flexion relative (un ressort réel flambe peu)
  grabRadius: 0.8, // distance max main ↔ extrémité pour la saisir
  coils: 11,
  coilRadius: 0.27,
  wire: 0.05,
  substeps: 12,
  arrowScale: 0.06, // longueur de flèche par unité de force
  tensionMin: 0.04, // allongement relatif à partir duquel la flèche apparaît
}

const GREEN = '#2ecc71'
const FLEX = { 2: 1.92, 3: 2.8, 4: 3.65, 5: 4.45 } // distance min entre nœuds i et i+k (en L0) ; droit = k
let springId = 0

// ---- matériau et géométrie partagés ----
const wireMat = new THREE.MeshStandardMaterial({ color: '#8e929c', metalness: 0.9, roughness: 0.3, envMapIntensity: 1 })
const handleGeo = new THREE.SphereGeometry(0.17, 24, 16)
const ringGeo = new THREE.TorusGeometry(0.25, 0.022, 10, 36)
const shaftGeo = new THREE.CylinderGeometry(1, 1, 1, 8).rotateZ(-Math.PI / 2).translate(0.5, 0, 0) // axe +x, longueur 1
const coneGeo = new THREE.ConeGeometry(0.075, 0.24, 14).rotateZ(-Math.PI / 2)

const M_SAMPLES = 240
const RADIAL = 8

// (x, y) = extrémité A ; opts.x2/y2 = extrémité B (ressort dessiné) sinon horizontal de longueur par défaut
export function createSpring(x, y, parent, hx, opts = {}) {
  const N = SPRING.nodes
  let ex, ey, L
  if (opts.x2 !== undefined) {
    L = Math.max(1.5, Math.min(9, Math.hypot(opts.x2 - x, opts.y2 - y)))
    const a = Math.atan2(opts.y2 - y, opts.x2 - x)
    ex = Math.cos(a); ey = Math.sin(a)
  } else {
    L = SPRING.length
    ex = 1; ey = 0
    x = Math.max(-hx + 0.6, Math.min(hx - L - 0.6, x)) // le ressort tient dans l'écran
  }
  const s = {
    id: ++springId,
    N, L0: L / (N - 1), length: L,
    coils: opts.coils ?? SPRING.coils,
    coilRadius: Math.max(0.12, Math.min(0.45, opts.radius ?? SPRING.coilRadius)),
    k: opts.k ?? SPRING.kDefault,
    c: opts.c ?? SPRING.cDefault,
    x: new Float64Array(N), y: new Float64Array(N), vx: new Float64Array(N), vy: new Float64Array(N),
    pin: [true, false], // extrémité A fixe, B libre
    pinPos: [{ x, y }, { x: x + ex * L, y: y + ey * L }],
    held: [null, null], // main (ou souris) qui tient chaque extrémité
    hover: [false, false],
    tension: [0, 0], // force de rappel aux deux extrémités
    energy: { elastic: 0, kinetic: 0 },
    group: new THREE.Group(),
    visible: 0, // apparition en fondu
  }
  for (let i = 0; i < N; i++) { s.x[i] = x + (ex * L * i) / (N - 1); s.y[i] = y + (ey * L * i) / (N - 1) }

  // tube spiralé
  const geo = new THREE.BufferGeometry()
  const pos = new Float32Array((M_SAMPLES + 1) * RADIAL * 3)
  const nor = new Float32Array(pos.length)
  const idx = []
  for (let i = 0; i < M_SAMPLES; i++) for (let j = 0; j < RADIAL; j++) {
    const a = i * RADIAL + j, b = i * RADIAL + ((j + 1) % RADIAL), c = (i + 1) * RADIAL + j, d = (i + 1) * RADIAL + ((j + 1) % RADIAL)
    idx.push(a, c, b, b, c, d)
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3))
  geo.setIndex(idx)
  s.coil = new THREE.Mesh(geo, wireMat)
  s.coil.frustumCulled = false
  s.group.add(s.coil)

  // poignées d'extrémité (+ anneau si fixe)
  s.handles = [0, 1].map(() => {
    const mat = new THREE.MeshStandardMaterial({ color: '#2b2b31', metalness: 0.2, roughness: 0.5 })
    const m = new THREE.Mesh(handleGeo, mat)
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshStandardMaterial({ color: '#2b2b31', metalness: 0.3, roughness: 0.5 }))
    m.add(ring)
    s.group.add(m)
    return { m, ring }
  })

  // flèches de tension (vertes)
  s.arrows = [0, 1].map(() => {
    const mat = new THREE.MeshBasicMaterial({ color: GREEN, transparent: true, opacity: 0.88, depthWrite: false })
    const g = new THREE.Group()
    const shaft = new THREE.Mesh(shaftGeo, mat)
    const cone = new THREE.Mesh(coneGeo, mat)
    g.add(shaft, cone)
    g.visible = false
    s.group.add(g)
    return { g, shaft, cone }
  })

  s.group.position.z = 0.15
  parent.add(s.group)
  return s
}

export function disposeSpring(s, parent) {
  parent.remove(s.group)
  s.coil.geometry.dispose()
  s.handles.forEach((h) => { h.m.material.dispose(); h.ring.material.dispose() })
  s.arrows.forEach((a) => a.shaft.material.dispose())
}

const endIdx = (s, end) => (end === 0 ? 0 : s.N - 1)
export const nodeOfEnd = endIdx

export function grabEnd(s, end, hand) { s.held[end] = hand }

// relâchement : l'extrémité garde la vitesse de la main (lancer) ; une extrémité fixe se re-fixe où elle est
export function releaseEnd(s, end, hand) {
  const n = endIdx(s, end)
  s.held[end] = null
  s.vx[n] = Math.max(-30, Math.min(30, hand.vel.x))
  s.vy[n] = Math.max(-30, Math.min(30, hand.vel.y))
  if (s.pin[end]) { s.pinPos[end] = { x: s.x[n], y: s.y[n] }; s.vx[n] = s.vy[n] = 0 }
}

export function setPinned(s, end, on) {
  s.pin[end] = on
  if (on) { const n = endIdx(s, end); s.pinPos[end] = { x: s.x[n], y: s.y[n] } }
}

export function stepSpring(s, dt, env) {
  const { N, L0 } = s
  const sub = SPRING.substeps
  const h = dt / sub
  const m = SPRING.mass / N
  const beta = SPRING.bend
  const ks = (s.k * (N - 1)) / (1 + 4 * beta) // raideur d'un segment pour obtenir la raideur globale K
  const cs = (s.c * (N - 1)) / (1 + 4 * beta)
  const kb = beta * ks, cb = beta * cs
  const fx = new Float64Array(N), fy = new Float64Array(N)
  const g = env.g

  // extrémités tenues / fixes : cinématiques
  const kin = (n, end) => {
    const hand = s.held[end]
    if (hand) return { x: hand.pt.x, y: hand.pt.y, vx: hand.vel.x, vy: hand.vel.y }
    if (s.pin[end]) return { x: s.pinPos[end].x, y: s.pinPos[end].y, vx: 0, vy: 0 }
    return null
  }
  const kinA = kin(0, 0), kinB = kin(N - 1, 1)
  const apply = (n, k) => { if (k) { s.x[n] = k.x; s.y[n] = k.y; s.vx[n] = k.vx; s.vy[n] = k.vy } }

  const pair = (i, j, rest, k, c) => {
    const dx = s.x[j] - s.x[i], dy = s.y[j] - s.y[i]
    const len = Math.hypot(dx, dy) || 1e-9
    const ux = dx / len, uy = dy / len
    const F = k * (len - rest) + c * ((s.vx[j] - s.vx[i]) * ux + (s.vy[j] - s.vy[i]) * uy) // F = −k·Δx − c·v (sur i, vers j)
    fx[i] += F * ux; fy[i] += F * uy
    fx[j] -= F * ux; fy[j] -= F * uy
  }

  const wA = kinA ? 0 : 1, wB = kinB ? 0 : 1
  const inv = (n) => (n === 0 ? wA : n === N - 1 ? wB : 1)
  const project = (i, j, dmin) => {
    const dx = s.x[j] - s.x[i], dy = s.y[j] - s.y[i]
    const d = Math.hypot(dx, dy)
    if (d >= dmin) return
    const wi = inv(i), wj = inv(j)
    if (wi + wj === 0) return
    const ux = d > 1e-9 ? dx / d : 1, uy = d > 1e-9 ? dy / d : 0
    const corr = dmin - d
    s.x[i] -= (ux * corr * wi) / (wi + wj); s.y[i] -= (uy * corr * wi) / (wi + wj)
    s.x[j] += (ux * corr * wj) / (wi + wj); s.y[j] += (uy * corr * wj) / (wi + wj)
    const vn = (s.vx[j] - s.vx[i]) * ux + (s.vy[j] - s.vy[i]) * uy // vitesse d'approche : inélastique
    if (vn < 0) {
      s.vx[i] += (ux * vn * wi) / (wi + wj); s.vy[i] += (uy * vn * wi) / (wi + wj)
      s.vx[j] -= (ux * vn * wj) / (wi + wj); s.vy[j] -= (uy * vn * wj) / (wi + wj)
    }
  }

  for (let it = 0; it < sub; it++) {
    apply(0, kinA); apply(N - 1, kinB)
    fx.fill(0); fy.fill(0)
    for (let i = 0; i < N - 1; i++) pair(i, i + 1, L0, ks, cs)
    for (let i = 0; i < N - 2; i++) pair(i, i + 2, 2 * L0, kb, cb)
    for (let i = 0; i < N; i++) {
      fy[i] -= m * g
      fx[i] -= 0.04 * m * s.vx[i]; fy[i] -= 0.04 * m * s.vy[i] // traînée de l'air
      s.vx[i] += (fx[i] / m) * h
      s.vy[i] += (fy[i] / m) * h
      const sp = Math.hypot(s.vx[i], s.vy[i])
      if (sp > 60) { s.vx[i] *= 60 / sp; s.vy[i] *= 60 / sp }
      s.x[i] += s.vx[i] * h
      s.y[i] += s.vy[i] * h
      // sol (si gravité) et bords de l'écran
      if (g > 0 && s.y[i] < env.floorY) { s.y[i] = env.floorY; if (s.vy[i] < 0) s.vy[i] *= -0.25; s.vx[i] *= 0.92 }
      if (s.y[i] > env.hy - 0.1) { s.y[i] = env.hy - 0.1; if (s.vy[i] > 0) s.vy[i] *= -0.4 }
      if (s.x[i] > env.hx - 0.1) { s.x[i] = env.hx - 0.1; if (s.vx[i] > 0) s.vx[i] *= -0.4 }
      if (s.x[i] < -env.hx + 0.1) { s.x[i] = -env.hx + 0.1; if (s.vx[i] < 0) s.vx[i] *= -0.4 }
    }
    // contacts DURS (projection de position + perte de la vitesse d'approche) : spires jointives, flexion limitée, pas d'auto-pénétration
    // (balayages alternés : la contrainte se propage d'un bout à l'autre de la chaîne)
    for (let pass = 0; pass < 10; pass++) {
      const rev = pass & 1
      const sweep = (k, dmin) => {
        if (rev) for (let i = N - 1 - k; i >= 0; i--) project(i, i + k, dmin)
        else for (let i = 0; i < N - k; i++) project(i, i + k, dmin)
      }
      sweep(1, 0.55 * L0)
      // flexion limitée : un ressort réel se plie peu (la corde chaînée s'enroulerait sur elle-même)
      for (let k = 2; k <= 5; k++) sweep(k, FLEX[k] * L0)
      if (pass < 3) for (let i = 0; i < N; i++) for (let j = i + 6; j < N; j++) project(i, j, 1.2 * L0)
    }
  }
  apply(0, kinA); apply(N - 1, kinB)

  // énergie (élastique + cinétique) et tension aux extrémités (force de rappel)
  let Ee = 0, Ek = 0
  for (let i = 0; i < N - 1; i++) { const e = Math.hypot(s.x[i + 1] - s.x[i], s.y[i + 1] - s.y[i]) - L0; Ee += 0.5 * ks * e * e }
  for (let i = 0; i < N; i++) Ek += 0.5 * m * (s.vx[i] ** 2 + s.vy[i] ** 2)
  s.energy.elastic = Ee; s.energy.kinetic = Ek
  const seg = (i) => Math.hypot(s.x[i + 1] - s.x[i], s.y[i + 1] - s.y[i]) - L0
  s.tension[0] = Math.max(0, ks * (seg(0) + seg(1)) / 2)
  s.tension[1] = Math.max(0, ks * (seg(N - 2) + seg(N - 3)) / 2)
  s.visible = Math.min(1, s.visible + dt * 5)
}

// ---------- rendu ----------
const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3()
const H = Array.from({ length: M_SAMPLES + 1 }, () => new THREE.Vector3())
const ease = (x) => x * x * (3 - 2 * x)

export function renderSpring(s) {
  const hoverEnds = s.hover
  const { N } = s
  const pts = []
  for (let i = 0; i < N; i++) pts.push(new THREE.Vector3(s.x[i], s.y[i], 0))
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal')
  let len = 0
  for (let i = 0; i < N - 1; i++) len += Math.hypot(s.x[i + 1] - s.x[i], s.y[i + 1] - s.y[i])
  // étiré : les spires se resserrent ; comprimé : elles s'évasent
  const rad = s.coilRadius * Math.max(0.5, Math.min(1.35, Math.sqrt(s.length / Math.max(len, 0.3)))) * ease(s.visible)
  for (let i = 0; i <= M_SAMPLES; i++) {
    const u = i / M_SAMPLES
    curve.getPoint(u, tmpA)
    curve.getTangent(u, tmpB)
    const nx = -tmpB.y, ny = tmpB.x // normale dans le plan
    const phi = u * s.coils * Math.PI * 2
    const taper = Math.min(1, u / 0.05, (1 - u) / 0.05)
    const r = rad * ease(Math.max(0, taper))
    H[i].set(tmpA.x + r * Math.cos(phi) * nx, tmpA.y + r * Math.cos(phi) * ny, r * Math.sin(phi))
  }
  const pos = s.coil.geometry.attributes.position.array
  const nor = s.coil.geometry.attributes.normal.array
  const w = SPRING.wire * ease(s.visible)
  let o = 0
  for (let i = 0; i <= M_SAMPLES; i++) {
    const a = H[Math.max(0, i - 1)], b = H[Math.min(M_SAMPLES, i + 1)]
    let tx = b.x - a.x, ty = b.y - a.y, tz = b.z - a.z
    const tl = Math.hypot(tx, ty, tz) || 1
    tx /= tl; ty /= tl; tz /= tl
    // N1 = T × z, N2 = T × N1
    let n1x = ty, n1y = -tx, n1z = 0
    const n1l = Math.hypot(n1x, n1y) || 1
    n1x /= n1l; n1y /= n1l
    const n2x = ty * n1z - tz * n1y, n2y = tz * n1x - tx * n1z, n2z = tx * n1y - ty * n1x
    for (let j = 0; j < RADIAL; j++) {
      const ang = (j / RADIAL) * Math.PI * 2
      const cx = Math.cos(ang), cy = Math.sin(ang)
      const nx = cx * n1x + cy * n2x, ny = cx * n1y + cy * n2y, nz = cx * n1z + cy * n2z
      pos[o] = H[i].x + w * nx; pos[o + 1] = H[i].y + w * ny; pos[o + 2] = H[i].z + w * nz
      nor[o] = nx; nor[o + 1] = ny; nor[o + 2] = nz
      o += 3
    }
  }
  s.coil.geometry.attributes.position.needsUpdate = true
  s.coil.geometry.attributes.normal.needsUpdate = true

  // poignées
  for (let e = 0; e < 2; e++) {
    const n = e === 0 ? 0 : N - 1
    const hd = s.handles[e]
    hd.m.position.set(s.x[n], s.y[n], 0)
    const held = !!s.held[e]
    hd.m.scale.setScalar((held ? 1.25 : hoverEnds[e] ? 1.12 : 1) * ease(s.visible))
    hd.ring.visible = s.pin[e]
    hd.m.material.color.set(held ? '#27ae60' : s.pin[e] ? '#2b2b31' : '#f4f4f6')
    hd.m.material.emissive.set(held ? '#1a7a44' : '#000000')
  }

  // flèches de tension : force de rappel sur chaque extrémité, décalée du ressort pour rester lisible
  const stretch = (len - s.length) / s.length
  for (let e = 0; e < 2; e++) {
    const A = s.arrows[e]
    const T = s.tension[e]
    if (stretch < SPRING.tensionMin || T < 0.5) { A.g.visible = false; continue }
    const n = e === 0 ? 0 : N - 1
    const m = e === 0 ? 2 : N - 3 // vers l'intérieur
    let dx = s.x[m] - s.x[n], dy = s.y[m] - s.y[n]
    const dl = Math.hypot(dx, dy) || 1
    dx /= dl; dy /= dl
    const L = Math.min(2.6, 0.35 + T * SPRING.arrowScale)
    const off = s.coilRadius + 0.3
    A.g.visible = true
    A.g.position.set(s.x[n] - dy * off, s.y[n] + dx * off, 0.1)
    A.g.rotation.z = Math.atan2(dy, dx)
    const shaft = Math.max(0.05, L - 0.24)
    A.shaft.scale.set(shaft, 0.017, 0.017)
    A.cone.position.x = shaft + 0.12
    A.g.children.forEach((c) => (c.material.opacity = 0.88 * Math.min(1, (stretch - SPRING.tensionMin) * 12)))
  }
}

// distance (monde) d'un point à la chaîne ; sert au clic droit
export function distanceToSpring(s, x, y) {
  let best = Infinity
  for (let i = 0; i < s.N - 1; i++) {
    const ax = s.x[i], ay = s.y[i], bx = s.x[i + 1], by = s.y[i + 1]
    const dx = bx - ax, dy = by - ay
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
    best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)))
  }
  return best
}
