import React, { useEffect, useRef, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { SPRING, createSpring, disposeSpring, stepSpring, renderSpring, grabEnd, releaseEnd, setPinned, nodeOfEnd, distanceToSpring } from './spring.js'
import { recognizeSpring } from './springSketch.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'

/* ------------------------------------------------------------------ */
/*  Réglages                                                           */
/* ------------------------------------------------------------------ */
const MP_HANDS_VERSION = '0.4.1675469240'
const VIDEO_W = 1280
const VIDEO_H = 720
const ASPECT = VIDEO_W / VIDEO_H

const INK = '#0b0b0d'
const MIN_BLOBS = 1 // une seule grosse balle au départ (réapparaît après éclatement)
const MAX_BLOBS = 6
const RESPAWN_DELAY = 1.2 // secondes
const SHOW_HAND_CURSOR = true // petit point gris discret sous la main

const GAIN = 1.2 // amplification du mouvement de la main (atteindre les bords)
const PINCH_ON = 0.45 // distance pouce-index / taille de paume pour saisir
const PINCH_OFF = 0.65 // distance pour relâcher (hystérésis)
const OTHERS_OPEN = 1.2 // les 3 autres doigts doivent rester ouverts pour un pincement
const FIST_OPENNESS = 1.25 // seuil « main fermée »
const FIST_DROP = 0.5 // chute d'ouverture brusque nécessaire pour éclater
const FIST_WINDOW = 0.35 // fenêtre (s) pour mesurer la fermeture brusque

const STRETCH_TEAR = 3.0 // allongement (× r) au-delà duquel la mousse se rompt

/* ------------------------------------------------------------------ */
/*  Chargement des scripts MediaPipe (UMD) depuis le CDN              */
/* ------------------------------------------------------------------ */
function loadGlobal(name, url) {
  return new Promise((resolve, reject) => {
    if (window[name]) return resolve(window[name])
    const s = document.createElement('script')
    s.src = url
    s.crossOrigin = 'anonymous'
    s.onload = () => (window[name] ? resolve(window[name]) : reject(new Error(name + ' introuvable')))
    s.onerror = () => reject(new Error('Chargement impossible : ' + url))
    document.head.appendChild(s)
  })
}

const getHandsCtor = () =>
  loadGlobal('Hands', `https://cdn.jsdelivr.net/npm/@mediapipe/hands@${MP_HANDS_VERSION}/hands.js`)
// Message affiché selon la cause réelle de l'échec d'accès à la webcam
function cameraErrorMessage(e) {
  switch (e && e.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return "Accès à la caméra refusé : autorisez la caméra pour ce site (ou ouvrez l'application dans un navigateur), puis réessayez."
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Aucune caméra détectée.'
    case 'NotReadableError':
    case 'AbortError':
      return 'La caméra est déjà utilisée par une autre application.'
    case 'NotSupportedError':
      return "Caméra inaccessible : la page doit être servie en HTTPS ou sur localhost."
    default:
      return 'Webcam indisponible : ' + ((e && e.message) || String(e))
  }
}

/* ------------------------------------------------------------------ */
/*  Suivi des mains                                                    */
/* ------------------------------------------------------------------ */
// attempt : incrémenté par le bouton « Réessayer » pour relancer la demande d'accès
function useHandTracking(videoRef, latestRef, setError, attempt) {
  useEffect(() => {
    let cancelled = false
    let hands = null
    let stream = null
    let raf = 0
    setError(null)

    ;(async () => {
      try {
        // 1. Webcam d'abord : un refus est détecté immédiatement, sans charger le modèle
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw Object.assign(new Error('navigator.mediaDevices indisponible'), { name: 'NotSupportedError' })
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: VIDEO_W }, height: { ideal: VIDEO_H }, facingMode: 'user' },
          audio: false,
        })
        if (cancelled) return
        const video = videoRef.current
        video.srcObject = stream
        await video.play()

        // 2. Modèle MediaPipe Hands
        const HandsCtor = await getHandsCtor()
        if (cancelled) return

        hands = new HandsCtor({
          locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands@${MP_HANDS_VERSION}/${file}`,
        })
        hands.setOptions({
          maxNumHands: 2,
          modelComplexity: 1,
          minDetectionConfidence: 0.6,
          minTrackingConfidence: 0.5,
          selfieMode: false,
        })
        hands.onResults((res) => {
          latestRef.current = {
            fresh: true,
            t: performance.now() / 1000,
            lms: res.multiHandLandmarks || [],
          }
        })

        // 3. Boucle d'analyse : une image à la fois, cadencée sur l'affichage
        const tick = async () => {
          if (cancelled) return
          try {
            if (video.readyState >= 2) await hands.send({ image: video })
          } catch (e) {
            console.error('Suivi des mains interrompu :', e)
            if (!cancelled) setError('Suivi des mains interrompu : ' + (e.message || e))
            return
          }
          if (!cancelled) raf = requestAnimationFrame(tick)
        }
        tick()
      } catch (e) {
        if (cancelled) return
        if (e && e.name === 'NotAllowedError') console.warn('Accès caméra refusé par le navigateur :', e.message)
        else console.error('Webcam indisponible :', e)
        setError(cameraErrorMessage(e))
      }
    })()

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      if (stream) stream.getTracks().forEach((tr) => tr.stop())
      if (videoRef.current) videoRef.current.srcObject = null
      try { hands && hands.close() } catch (_) {}
    }
  }, [videoRef, latestRef, setError, attempt])
}

/* ------------------------------------------------------------------ */
/*  Analyse d'une main (landmarks → gestes + points de contact)        */
/* ------------------------------------------------------------------ */
const d2 = (a, b) => Math.hypot((a.x - b.x) * ASPECT, a.y - b.y)

// Points de la main qui touchent la mousse : [index landmark, type]
//   type : 'tip' (bout de doigt), 'joint' (phalange), 'palm' (paume), 'base' (base des doigts)
const CONTACT_LANDMARKS = [
  [4, 'tip'], [8, 'tip'], [12, 'tip'], [16, 'tip'], [20, 'tip'],
  [6, 'joint'], [10, 'joint'], [14, 'joint'], [18, 'joint'],
  [5, 'base'], [17, 'base'], [9, 'palm'],
]

function analyse(lm, prev, vw, vh) {
  const size = Math.max(d2(lm[0], lm[9]), 1e-4)
  const pinchDist = d2(lm[4], lm[8]) / size
  const others = (d2(lm[0], lm[12]) + d2(lm[0], lm[16]) + d2(lm[0], lm[20])) / 3 / size
  const openness = (d2(lm[0], lm[8]) + d2(lm[0], lm[12]) + d2(lm[0], lm[16]) + d2(lm[0], lm[20])) / 4 / size

  const wasPinch = prev ? prev.pinch : false
  const pinch = wasPinch
    ? pinchDist < PINCH_OFF && others > OTHERS_OPEN - 0.15
    : pinchDist < PINCH_ON && others > OTHERS_OPEN

  const toWorld = (p) =>
    new THREE.Vector2(
      THREE.MathUtils.clamp((0.5 - p.x) * vw * GAIN, -vw * 0.55, vw * 0.55), // miroir
      THREE.MathUtils.clamp((0.5 - p.y) * vh * GAIN, -vh * 0.55, vh * 0.55)
    )

  // taille de la main en unités monde (poignet → milieu de la paume) : les rayons s'y adaptent
  const wrist = toWorld(lm[0])
  const mid = toWorld(lm[9])
  const handSize = THREE.MathUtils.clamp(wrist.distanceTo(mid), 1.0, 4.0)
  const radius = { tip: 0.17, joint: 0.15, base: 0.24, palm: 0.42 }

  return {
    pinch,
    openness,
    fist: !pinch && openness < FIST_OPENNESS,
    pinchPt: toWorld({ x: (lm[4].x + lm[8].x) / 2, y: (lm[4].y + lm[8].y) / 2 }),
    palmPt: mid,
    pts: CONTACT_LANDMARKS.map(([i, type]) => {
      const v = toWorld(lm[i])
      v.R = radius[type] * handSize // rayon d'influence du contact
      return v
    }),
  }
}

/* ------------------------------------------------------------------ */
/*  Mousse : matériau, géométrie, propriétés physiques communes        */
/* ------------------------------------------------------------------ */
// Maillage dense unique : TOUTES les formes en dérivent (même topologie, mêmes UV, mêmes coutures).
// Chaque forme est une fonction radiale ρ(u) évaluée sur les directions unitaires u du maillage.
const sphereGeo = new THREE.SphereGeometry(1, 64, 96)
const UBASE = sphereGeo.attributes.position.array // directions unitaires
const NVERT = UBASE.length / 3
// sommets confondus (couture UV, pôles) : leurs normales sont moyennées pour éviter toute arête visible
const SEAMS = (() => {
  const m = new Map()
  for (let i = 0; i < NVERT; i++) {
    const k = [UBASE[i * 3], UBASE[i * 3 + 1], UBASE[i * 3 + 2]].map((v) => Math.round(v * 1e4)).join(',')
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(i)
  }
  return [...m.values()].filter((g) => g.length > 1)
})()

const VOL_UNIT = (4 * Math.PI) / 3 // volume de la sphère unité : toutes les formes ont ce volume
const A_BINS = 48 // résolution du profil de section A(a)

// Rotation fixe (inclinaison) pour que les formes aient du relief à l'écran
function tilted(radial, rx, ry) {
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, 0))
  const e = m.elements // transposée = inverse
  return (x, y, z) => radial(e[0] * x + e[1] * y + e[2] * z, e[4] * x + e[5] * y + e[6] * z, e[8] * x + e[9] * y + e[10] * z)
}

// Pavé adouci (superellipsoïde) – arêtes arrondies
const boxRadial = (hx, hy, hz, n = 7) => (x, y, z) =>
  Math.pow(Math.pow(Math.abs(x / hx), n) + Math.pow(Math.abs(y / hy), n) + Math.pow(Math.abs(z / hz), n), -1 / n)

// Cylindre d'axe y, arêtes arrondies
const cylRadial = (R, hh, n = 8) => (x, y, z) =>
  Math.pow(Math.pow(Math.hypot(x, z) / R, n) + Math.pow(Math.abs(y / hh), n), -1 / n)

// Pyramide à base carrée (sommet vers +y) : jauge lisse de l'intersection des 5 demi-espaces
function pyramidRadial() {
  const b = 1.1
  const apex = 1.4
  const base = -0.8
  const H = apex - base
  const faces = []
  for (const [nx, nz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const n = new THREE.Vector3(nx * H, b, nz * H).normalize()
    faces.push({ n, d: n.y * apex })
  }
  faces.push({ n: new THREE.Vector3(0, -1, 0), d: -base })
  const k = 10
  return (x, y, z) => {
    let s = 0
    for (const f of faces) {
      const v = (f.n.x * x + f.n.y * y + f.n.z * z) / f.d
      if (v > 0) s += Math.pow(v, k)
    }
    return s > 0 ? Math.pow(s, -1 / k) : 1e3
  }
}

// Construit une forme : positions de base (centrées sur le centre de gravité, volume = sphère unité),
// étendue en y et profil de section A(a), a ∈ [−1, 1] le long de l'axe local y (pour la striction).
function buildShape(radial, period) {
  const L = 2.4
  const N = 56
  const step = (2 * L) / N
  const pts = []
  let cx = 0, cy = 0, cz = 0
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) for (let k = 0; k < N; k++) {
    const x = -L + (i + 0.5) * step
    const y = -L + (j + 0.5) * step
    const z = -L + (k + 0.5) * step
    const d = Math.hypot(x, y, z) || 1e-6
    if (d < radial(x / d, y / d, z / d)) { pts.push(x, y, z); cx += x; cy += y; cz += z }
  }
  const cnt = pts.length / 3
  cx /= cnt; cy /= cnt; cz /= cnt
  const s = Math.cbrt(VOL_UNIT / (cnt * step ** 3)) // normalisation de volume

  const SB = new Float32Array(UBASE.length)
  let ymin = Infinity, ymax = -Infinity
  for (let i = 0; i < NVERT; i++) {
    const ux = UBASE[i * 3], uy = UBASE[i * 3 + 1], uz = UBASE[i * 3 + 2]
    const rho = radial(ux, uy, uz)
    SB[i * 3] = (ux * rho - cx) * s
    SB[i * 3 + 1] = (uy * rho - cy) * s
    SB[i * 3 + 2] = (uz * rho - cz) * s
    ymin = Math.min(ymin, SB[i * 3 + 1]); ymax = Math.max(ymax, SB[i * 3 + 1])
  }
  const ymid = (ymin + ymax) / 2
  const Yhalf = (ymax - ymin) / 2

  // profil de section : volume par tranche / épaisseur
  const A = new Float32Array(A_BINS)
  const dv = (step * s) ** 3
  const binH = (2 * Yhalf) / A_BINS
  for (let p = 0; p < pts.length; p += 3) {
    const yf = (pts[p + 1] - cy) * s
    const b = Math.min(A_BINS - 1, Math.max(0, Math.floor((yf - ymin) / binH)))
    A[b] += dv
  }
  for (let b = 0; b < A_BINS; b++) A[b] /= binH
  return { SB, ymid, Yhalf, A, period }
}

const SHAPES = {
  sphere: buildShape(() => 1, Math.PI),
  box: buildShape(tilted(boxRadial(1.0, 0.8, 0.8), 0.45, -0.55), Math.PI),
  pyramid: buildShape(tilted(pyramidRadial(), -0.5, 0.6), Math.PI),
  cylinder: buildShape(tilted(cylRadial(0.9, 0.85), 0.5, -0.5), Math.PI),
}
const SHAPE_TYPES = ['sphere', 'box', 'pyramid', 'cylinder']

// rayon de la silhouette (plan xy) dans la direction (dx, dy) depuis le centre – mesuré sur le maillage déformé
const SIL_BINS = 36
function silRadius(blob, dx, dy) {
  const f = ((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * SIL_BINS
  const i0 = Math.floor(f) % SIL_BINS
  const i1 = (i0 + 1) % SIL_BINS
  const t = f - Math.floor(f)
  return blob.sil[i0] * (1 - t) + blob.sil[i1] * t
}

// point de la surface visible le plus proche (en xy) d'un doigt : « closest vertex » du maillage courant
function nearestFront(blob, x, y) {
  const arr = blob.mesh.geometry.attributes.position.array
  let best = Infinity
  let bi = 0
  for (let i = 0; i < arr.length; i += 3) {
    const dx = arr[i] - x
    const dy = arr[i + 1] - y
    const sc = dx * dx + dy * dy - 0.02 * arr[i + 2] // préférence pour la face tournée vers la main
    if (sc < best) { best = sc; bi = i }
  }
  return { x: arr[bi], y: arr[bi + 1], z: arr[bi + 2] }
}

// Texture de mousse : alvéoles poreuses à deux échelles (bump map)
function makeFoamTexture() {
  const c = document.createElement('canvas')
  c.width = c.height = 512
  const x = c.getContext('2d')
  x.fillStyle = '#808080'
  x.fillRect(0, 0, 512, 512)
  const pores = (count, rMin, rMax) => {
    for (let i = 0; i < count; i++) {
      const px = Math.random() * 512
      const py = Math.random() * 512
      const pr = rMin + Math.random() * (rMax - rMin)
      const v = Math.random() < 0.7 ? 25 + Math.random() * 60 : 150 + Math.random() * 90
      const g = x.createRadialGradient(px, py, 0, px, py, pr)
      g.addColorStop(0, `rgba(${v},${v},${v},0.95)`)
      g.addColorStop(0.7, `rgba(${v},${v},${v},0.35)`)
      g.addColorStop(1, 'rgba(128,128,128,0)')
      x.fillStyle = g
      x.beginPath()
      x.arc(px, py, pr, 0, 6.2832)
      x.fill()
    }
  }
  pores(1500, 4, 9)
  pores(5000, 1.2, 3.2)
  const tex = new THREE.CanvasTexture(c)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(4, 2)
  tex.anisotropy = 4
  return tex
}

// Mousse souple : mate, poreuse, léger voile de surface (sheen). Aucune ombre au sol.
const FOAM_COLOR = '#42424a'
const foamMaterial = new THREE.MeshPhysicalMaterial({
  color: FOAM_COLOR,
  roughness: 1,
  metalness: 0,
  bumpMap: makeFoamTexture(),
  bumpScale: 3,
  sheen: 0.6,
  sheenRoughness: 0.9,
  sheenColor: new THREE.Color('#8a8a92'),
  envMapIntensity: 0.4,
})
const cursorGeo = new THREE.CircleGeometry(0.07, 24)

// Propriétés physiques IDENTIQUES pour toutes les boules (sphère initiale, morceaux, fusions)
const FOAM = {
  refRadius: 1.6, // rayon de référence pour la masse (m = (r / refRadius)³)
  followRate: 45, // suivi rigide de la main (1/s) : lissage du bruit de détection uniquement
  spinDamp: 5, // amortissement de la rotation après lâcher
  linDamp: 0.9, // frottement visqueux (proportionnel à la vitesse)
  coulomb: 0.45, // frottement sec (décélération constante) : la boule finit par s'arrêter
  fingerMass: 1.2, // masse effective d'un doigt qui tape (transfert d'impulsion)
  pushAccel: 12, // accélération par unité de pénétration quand un doigt pousse
  restitution: 0.15, // la mousse ne rebondit presque pas
  dentK: 300, // raideur du ressort-amortisseur de chaque sommet
  dentC: 14, // amortissement des sommets (sous-amorti : léger rebond)
  extK: 420, // élasticité de l'étirement (tenu à deux mains)
  extC: 34,
  recoilK: 160, // retour élastique de l'étirement une fois relâché
  recoilC: 11,
}

/* ================================================================== */
/*  SURCOUCHE PHYSIQUE : viscoélasticité · peau non linéaire · empilement */
/* ================================================================== */
const FOAM_X = {
  // 1. mémoire de forme (Maxwell–Kelvin) : l'empreinte rapide (ressort) est doublée d'un fluage lent
  memRise: 0.05, // s : la mémoire suit l'enfoncement presque tout de suite
  memRelax: 0.6, // s : temps de relaxation du retour de forme (mousse viscoélastique)
  // 2. résistance non linéaire à la traction : F(x) = S·(e^{βx} − 1)/(e^β − 1), x = allongement / limite
  skinBeta: 3.2, // raideur exponentielle (loi de Hooke durcissante)
  skinS: 80, // force de rappel à la limite, × limite (unités monde)
  // 3. empilement
  floorMargin: 0.9, // le sol est relevé de cette marge : les objets posés restent bien visibles
  gravity: 9.81, // 0 = désactive la pesanteur (et donc l'empilement)
  friction: 0.6, // coefficient de frottement de contact (roulement / glissement)
  sagMax: 0.2, // affaissement maximal (fraction de hauteur)
  sagGain: 0.9, // affaissement par unité de poids supporté
  sagK: 55,
  sagC: 9,
}

// force de rappel élastique de la peau (non linéaire) pour un allongement ext
const skinResist = (ext, limit) => {
  const x = Math.max(0, ext) / limit
  return FOAM_X.skinS * limit * (Math.exp(FOAM_X.skinBeta * x) - 1) / (Math.exp(FOAM_X.skinBeta) - 1)
}

// contact mou entre deux boules : poussée, impulsion normale, frottement tangentiel (→ roulement) et charge
function foamPairContact(p, q, ux, uy, S, D, dt, first) {
  const heldP = p.holders.length > 0
  const heldQ = q.holders.length > 0
  const mp = massOf(p)
  const mq = massOf(q)
  const pen = S - D
  const wp = heldP ? 0 : heldQ ? 1 : mq / (mp + mq)
  const wq = heldQ ? 0 : heldP ? 1 : 1 - wp
  p.c.x -= ux * pen * wp; p.c.y -= uy * pen * wp
  q.c.x += ux * pen * wq; q.c.y += uy * pen * wq
  const vn = (q.vel.x - p.vel.x) * ux + (q.vel.y - p.vel.y) * uy // < 0 : se rapprochent
  let jn = 0
  if (vn < 0) {
    jn = -(1 + FOAM.restitution) * vn
    p.vel.x -= ux * jn * wp; p.vel.y -= uy * jn * wp
    q.vel.x += ux * jn * wq; q.vel.y += uy * jn * wq
  }
  // frottement tangentiel : glissement relatif des deux surfaces → roulement (rotation) des deux corps
  const ip = heldP ? 0 : 1 / mp
  const iq = heldQ ? 0 : 1 / mq
  const den = (ip + iq) * 3.5 // 1/m + r²/I, avec I = 0.4·m·r² (corps plein)
  if (den > 0) {
    const tx = -uy
    const ty = ux
    const vt = (q.vel.x - p.vel.x) * tx + (q.vel.y - p.vel.y) * ty - (heldQ ? 0 : q.omega) * q.rad - (heldP ? 0 : p.omega) * p.rad
    const redM = 1 / (ip + iq)
    const normal = redM * jn + Math.min(mp, mq) * FOAM_X.gravity * dt * Math.abs(uy) + redM * 0.15
    let jt = -vt / den
    const lim = FOAM_X.friction * normal
    jt = Math.max(-lim, Math.min(lim, jt))
    p.vel.x -= tx * jt * ip; p.vel.y -= ty * jt * ip
    q.vel.x += tx * jt * iq; q.vel.y += ty * jt * iq
    if (!heldP) p.omega -= (p.rad * jt) / (0.4 * mp * p.rad * p.rad)
    if (!heldQ) q.omega -= (q.rad * jt) / (0.4 * mq * q.rad * q.rad)
  }
  p.jelly = Math.min(0.08, p.jelly + pen * 0.02)
  q.jelly = Math.min(0.08, q.jelly + pen * 0.02)
  // poids supporté : le corps du dessous porte le corps du dessus (et ce que celui-ci porte)
  if (first && Math.abs(uy) > 0.35) {
    const lower = uy > 0 ? p : q
    const upper = uy > 0 ? q : p
    lower.loadNext += (massOf(upper) + upper.load) * Math.abs(uy)
  }
}

// tailles de contact : silhouette réelle dans l'axe du contact (pavés, pyramides)
const contactReach = (p, q, ux, uy) =>
  p.rendered && q.rendered ? silRadius(p, ux, uy) + silRadius(q, -ux, -uy) : p.rad + q.rad

// relaxation du contact + murs, après la boucle principale (stabilise les piles)
function foamSettle(blobs, dt, hx, hy) {
  for (let it = 0; it < 2; it++) {
    for (let i = 0; i < blobs.length; i++) {
      for (let j = i + 1; j < blobs.length; j++) {
        const p = blobs[i]
        const q = blobs[j]
        if (p.dying || q.dying || p.sq || q.sq) continue
        const dx = q.c.x - p.c.x
        const dy = q.c.y - p.c.y
        const D = Math.hypot(dx, dy) || 1e-3
        const S = contactReach(p, q, dx / D, dy / D)
        if (D < S) foamPairContact(p, q, dx / D, dy / D, S, D, dt, false)
      }
    }
  }
  for (const b of blobs) {
    if (b.dying || b.holders.length || !b.rendered) continue
    const fl = -hy + FOAM_X.floorMargin + silRadius(b, 0, -1)
    const ce = hy - silRadius(b, 0, 1)
    const wr = hx - silRadius(b, 1, 0)
    const wl = -hx + silRadius(b, -1, 0)
    if (b.c.y < fl) { b.c.y = fl; if (b.vel.y < 0) b.vel.y = Math.abs(b.vel.y) < 1.2 ? 0 : b.vel.y * -0.3 }
    if (b.c.y > ce) { b.c.y = ce; if (b.vel.y > 0) b.vel.y *= -0.3 }
    if (b.c.x > wr) { b.c.x = wr; if (b.vel.x > 0) b.vel.x *= -0.4 }
    if (b.c.x < wl) { b.c.x = wl; if (b.vel.x < 0) b.vel.x *= -0.4 }
  }
}

let blobId = 0
function createBlob(x, y, r, grow = 1, color = null, type = 'sphere') {
  const group = new THREE.Group()
  // un seul maillage continu en coordonnées monde (même topologie pour toutes les formes)
  const material = foamMaterial.clone() // matériau propre (couleur), texture poreuse partagée
  const mesh = new THREE.Mesh(sphereGeo.clone(), material)
  mesh.frustumCulled = false
  group.add(mesh)
  return {
    id: ++blobId,
    type, // 'sphere' | 'box' | 'pyramid' | 'cylinder'
    r, // rayon équivalent (volume = 4/3·π·r³ pour toutes les formes)
    rad: r, // rayon moyen de la silhouette (collisions / murs)
    sil: new Float32Array(SIL_BINS).fill(r),
    c: new THREE.Vector2(x, y), // centre de gravité
    vel: new THREE.Vector2(),
    spin: 0, // angle (rad)
    omega: 0, // vitesse angulaire
    ext: 0, // allongement le long de l'axe de traction (unités monde)
    extV: 0,
    D0: 0, // écart des mains au moment où la 2ᵉ main a saisi
    axis: new THREE.Vector2(1, 0),
    holders: [], // mains qui tiennent l'objet
    grow,
    jelly: 0,
    phase: Math.random() * 6.28,
    group, mesh,
    color: color ? color.clone() : new THREE.Color(FOAM_COLOR),
    colorTarget: color ? color.clone() : new THREE.Color(FOAM_COLOR),
    dying: false, // suppression en cours (rétractation)
    sw: null, // changement de forme en cours {phase, t, to}
    swScale: 1,
    rendered: false,
    contacts: [], // contacts actifs ce tick (surface)
    dd: new Float32Array(NVERT), // enfoncement de chaque sommet
    dv: new Float32Array(NVERT), // vitesse d'enfoncement de chaque sommet
    dm: new Float32Array(NVERT), // mémoire viscoélastique de chaque sommet (relaxation lente)
    dentLive: false,
    load: 0, // poids supporté (empilement)
    loadNext: 0,
    sag: 0, // affaissement (fraction de hauteur)
    sagV: 0,
    sq: null, // aplatissement à la jonction (compression à deux mains)
    press: 0, // progression de la soudure (0 → 1 = fusion)
  }
}

const massOf = (blob) => Math.max(0.12, Math.pow(blob.r / FOAM.refRadius, 3))

function disposeBlob(blob, parent) {
  parent.remove(blob.group)
  blob.mesh.geometry.dispose()
  blob.mesh.material.dispose()
}

// Profil d'étirement : sablier continu à volume conservé, pour N'IMPORTE QUELLE forme
//   position(a) = base · m(a) · (x, z)   avec   m(a) = 1 − pincement · gaussienne(a / w)
//   a ∈ [−1, 1] le long de l'axe de traction ; A(a) = section de la forme au repos.
//   base est recalculé pour que ∫ A(a)·(base·m(a))² · Hy da = volume initial.
function stretchProfile(tt, Hy, re, shape) {
  const e = tt * tt * (3 - 2 * tt) // smoothstep : étirement doux, sans à-coups
  const pinch = 0.975 * e // le col devient un filin infiniment fin à l'approche de la rupture
  const w = 0.66 - 0.22 * e
  let I = 0
  for (let k = 0; k < A_BINS; k++) {
    const a = -1 + (2 * (k + 0.5)) / A_BINS
    const m = 1 - pinch * Math.exp(-((a / w) ** 2))
    I += shape.A[k] * m * m * (2 / A_BINS)
  }
  const base = Math.sqrt((VOL_UNIT * re) / (Hy * I))
  return { pinch, w, base }
}

// plus petit écart angulaire modulo la période de symétrie de la forme
const wrapPeriod = (a, P) => ((((a + P / 2) % P) + P) % P) - P / 2

const easeIn = (x) => x * x
const easeOutBack = (x) => 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2)

/* ------------------------------------------------------------------ */
/*  Rendu d'un objet : géométrie → sommets monde + déformation locale  */
/* ------------------------------------------------------------------ */
function renderBlob(blob, t, dt) {
  const { r, mesh } = blob
  const shape = SHAPES[blob.type]
  const SB = shape.SB
  const stretchLimit = STRETCH_TEAR * r
  const tt = THREE.MathUtils.clamp(blob.ext / stretchLimit, 0, 1)
  const h = blob.ext / 2
  const stretched = blob.ext > 0.02 * r

  // transition douce de couleur (la texture poreuse et le mat sont conservés)
  if (!blob.color.equals(blob.colorTarget)) {
    blob.color.lerp(blob.colorTarget, 1 - Math.exp(-dt * 12))
    if (Math.abs(blob.color.r - blob.colorTarget.r) + Math.abs(blob.color.g - blob.colorTarget.g) + Math.abs(blob.color.b - blob.colorTarget.b) < 0.003) blob.color.copy(blob.colorTarget)
    mesh.material.color.copy(blob.color)
    mesh.material.sheenColor.copy(blob.color).lerp(new THREE.Color('#ffffff'), 0.3)
  }

  mesh.material.sheen = 0.6 + 0.5 * tt * tt // la peau se tend et luit à l'approche de la rupture
  const g = 1 - Math.pow(1 - blob.grow, 3)
  const breathe = 1 + 0.01 * Math.sin(t * 2 + blob.phase)
  const re = r * g * breathe * Math.max(blob.swScale, 0.02)

  const wob = (0.015 + blob.jelly) * (1 - tt)
  const wx = 1 + wob * Math.sin(t * 9 + blob.phase)
  const wy = 1 - wob * Math.sin(t * 9 + blob.phase)

  let ang = blob.spin
  let cx = blob.c.x
  let cy = blob.c.y
  let sy = re // échelle le long de l'axe local y
  let sr = re // échelle perpendiculaire
  let prof = null
  let Hy = 0

  if (stretched) {
    Hy = (shape.Yhalf * r + h) * g * Math.max(blob.swScale, 0.02)
    prof = stretchProfile(tt, Hy, re, shape)
  } else if (blob.sq) {
    // deux morceaux pressés : la face de contact s'aplatit sur le plan médian
    const q = blob.sq
    const ax = THREE.MathUtils.clamp(q.D / 2, 0.45 * re, re)
    sr = Math.min(re * Math.sqrt(re / ax), 1.4 * re)
    sy = ax
    ang = Math.atan2(q.uy, q.ux) - Math.PI / 2
    cx = q.mx - q.ux * ax
    cy = q.my - q.uy * ax
  }

  const cs = Math.cos(ang)
  const sn = Math.sin(ang)
  const contacts = stretched ? [] : blob.contacts
  const nC = contacts.length
  const live = !stretched && (nC > 0 || blob.dentLive)
  if (stretched && blob.dentLive) { blob.dd.fill(0); blob.dv.fill(0); blob.dm.fill(0); blob.dentLive = false }
  const sdt = Math.min(dt, 0.033)
  let energy = 0
  const ymid = shape.ymid
  const iYh = 1 / shape.Yhalf
  const silTmp = silScratch
  silTmp.fill(0)

  const arr = mesh.geometry.attributes.position.array
  const dd = blob.dd
  const dv = blob.dv
  const dm = blob.dm
  const memUp = 1 - Math.exp(-sdt / FOAM_X.memRise)
  const memDown = 1 - Math.exp(-sdt / FOAM_X.memRelax)
  const fy = 1 - blob.sag // affaissement sous le poids, volume conservé
  const fx = 1 / Math.sqrt(fy)
  for (let i = 0, k = 0; i < NVERT; i++, k += 3) {
    const bx = SB[k]
    const by = SB[k + 1]
    const bz = SB[k + 2]
    let x, y, z
    if (prof) {
      // striction : axe y local allongé, sections transversales amincies au centre
      const a = Math.max(-1, Math.min(1, (by - ymid) * iYh))
      const m = prof.base * (1 - prof.pinch * Math.exp(-((a / prof.w) ** 2)))
      x = bx * re * m * wx
      z = bz * re * m
      y = (ymid * re + a * Hy) * wy
    } else {
      x = bx * sr * wx
      z = bz * sr
      y = by * sy * wy
    }
    let X = cx + x * cs - y * sn
    let Y = cy + x * sn + y * cs
    let Z = z

    if (fy < 0.999) { // écrasement vertical (monde) sous une charge
      X = cx + (X - cx) * fx
      Y = cy + (Y - cy) * fy
      Z *= fx
    }

    if (live) {
      // cible d'enfoncement : somme de gaussiennes autour de chaque point de contact
      let tgt = 0
      for (let q = 0; q < nC; q++) {
        const c = contacts[q]
        const ex = X - c.x
        const ey = Y - c.y
        const ez = Z - c.z
        const dist2 = ex * ex + ey * ey + ez * ez
        if (dist2 < c.R2 * 9) tgt += c.depth * Math.exp(-dist2 * c.invR2)
      }
      if (tgt > 0.4 * re) tgt = 0.4 * re
      // ressort-amortisseur par sommet : empreinte puis retour élastique
      let v = dv[i]
      v += (FOAM.dentK * (tgt - dd[i]) - FOAM.dentC * v) * sdt
      let d = dd[i] + v * sdt
      if (d < -0.12 * re) { d = -0.12 * re; v = 0 }
      dd[i] = d
      dv[i] = v
      // mémoire de forme : le creux se referme lentement (Maxwell–Kelvin), sans rebond
      let mm = dm[i]
      mm = d > mm ? mm + (d - mm) * memUp : mm * (1 - memDown)
      dm[i] = mm
      if (mm > d) d = mm
      energy += Math.abs(d) + Math.abs(v) * 0.05
      // enfoncement vers l'intérieur (vers le centre de gravité)
      const rx = X - cx
      const ry = Y - cy
      const rho = Math.hypot(rx, ry, Z) || 1
      const f = 1 - d / rho
      X = cx + rx * f
      Y = cy + ry * f
      Z *= f
    }
    arr[k] = X
    arr[k + 1] = Y
    arr[k + 2] = Z

    // silhouette (plan xy) par secteur angulaire
    const sxr = X - cx
    const syr = Y - cy
    const rho2 = sxr * sxr + syr * syr
    let bin = Math.floor(((Math.atan2(syr, sxr) + Math.PI) / (2 * Math.PI)) * SIL_BINS)
    if (bin >= SIL_BINS) bin = SIL_BINS - 1
    if (rho2 > silTmp[bin]) silTmp[bin] = rho2
  }
  if (live) {
    blob.dentLive = energy / NVERT > 4e-4
    if (!blob.dentLive && nC === 0) { dd.fill(0); dv.fill(0); dm.fill(0) }
  }

  // silhouette : racine, bins vides comblés, rayon moyen
  let sum = 0
  for (let b = 0; b < SIL_BINS; b++) {
    let v = silTmp[b]
    if (v === 0) v = silTmp[(b + SIL_BINS - 1) % SIL_BINS] || 0
    blob.sil[b] = Math.sqrt(v)
    sum += blob.sil[b]
  }
  blob.rad = Math.max(sum / SIL_BINS, 0.05)
  blob.rendered = true

  const geo = mesh.geometry
  geo.attributes.position.needsUpdate = true
  geo.computeVertexNormals()
  const nrm = geo.attributes.normal.array
  for (const grp of SEAMS) {
    let sx = 0, sy2 = 0, sz = 0
    for (const i of grp) { sx += nrm[i * 3]; sy2 += nrm[i * 3 + 1]; sz += nrm[i * 3 + 2] }
    const l = Math.hypot(sx, sy2, sz) || 1
    for (const i of grp) { nrm[i * 3] = sx / l; nrm[i * 3 + 1] = sy2 / l; nrm[i * 3 + 2] = sz / l }
  }
}
const silScratch = new Float32Array(SIL_BINS)

const CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
]

function drawSkeleton(cv, latest, t) {
  if (!cv) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = cv.clientWidth
  const h = cv.clientHeight
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
  }
  const ctx = cv.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  if (!latest || !latest.lms || performance.now() / 1000 - latest.t > 0.3) return
  // même projection que le monde 3D : miroir + gain
  const P = (p) => [w / 2 + (0.5 - p.x) * w * GAIN, h / 2 + (p.y - 0.5) * h * GAIN]
  ctx.lineCap = 'round'
  for (const lm of latest.lms) {
    ctx.strokeStyle = 'rgba(20,20,24,0.55)'
    ctx.lineWidth = 2
    ctx.beginPath()
    for (const [a, b] of CONNECTIONS) {
      const [x1, y1] = P(lm[a])
      const [x2, y2] = P(lm[b])
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
    }
    ctx.stroke()
    ctx.fillStyle = 'rgba(20,20,24,0.8)'
    for (const p of lm) {
      const [x, y] = P(p)
      ctx.beginPath()
      ctx.arc(x, y, 3, 0, 6.2832)
      ctx.fill()
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Scène : simulation (mains ↔ boules de mousse)                      */
/* ------------------------------------------------------------------ */
function Scene({ latestRef, overlayRef, bridgeRef }) {
  const root = useRef()
  const world = useRef({
    init: false,
    blobs: [],
    hands: new Map(),
    nextHand: 1,
    respawn: 0,
    cursors: [],
    springs: [], // ressorts élastiques (module spring.js)
  })

  // pont vers l'interface HTML (menu contextuel) : sélection, couleur, suppression
  useEffect(() => {
    const W = world.current
    bridgeRef.current = {
      // (x, y) en pixels écran → sphère visée (ou null)
      pick(px, py) {
        const vw = W.vw
        const vh = W.vh
        if (!vw) return null
        const x = (px / window.innerWidth - 0.5) * vw
        const y = (0.5 - py / window.innerHeight) * vh
        let best = null
        let bestD = Infinity
        for (const b of W.blobs) {
          if (b.dying) continue
          let dx = x - b.c.x
          let dy = y - b.c.y
          if (b.ext > 0.02 * b.r) { // boule étirée : distance au segment de l'axe
            const h = b.ext / 2
            const tt = THREE.MathUtils.clamp(dx * b.axis.x + dy * b.axis.y, -h, h)
            dx -= b.axis.x * tt
            dy -= b.axis.y * tt
          }
          const d = Math.hypot(dx, dy) / silRadius(b, dx, dy)
          if (d < 1.0 && d < bestD) { bestD = d; best = b }
        }
        return best ? { id: best.id, hex: '#' + best.colorTarget.getHexString(), type: best.type } : null
      },
      // ressorts (module spring.js)
      pickSpring(px, py) {
        if (!W.vw) return null
        const x = (px / window.innerWidth - 0.5) * W.vw
        const y = (0.5 - py / window.innerHeight) * W.vh
        let best = null
        let bd = 0.45
        for (const sp of W.springs) { const d = distanceToSpring(sp, x, y); if (d < bd) { bd = d; best = sp } }
        return best && { id: best.id, k: best.k, c: best.c, pinA: best.pin[0], pinB: best.pin[1] }
      },
      // dessin à main levée : un zigzag / des spires deviennent un ressort (extrémité A fixe, B libre)
      addSpringFromStroke(pts) {
        const r = recognizeSpring(pts)
        if (!r || !W.vw) return false
        const toW = (p) => ({ x: (p.x / window.innerWidth - 0.5) * W.vw, y: (0.5 - p.y / window.innerHeight) * W.vh })
        const a = toW(r.a), b = toW(r.b)
        if (W.springs.length >= 4) { const old = W.springs.shift(); old.held.forEach((h) => { if (h) h.spring = null }); disposeSpring(old, root.current) }
        const k = W.vw / window.innerWidth // unités monde par pixel
        W.springs.push(createSpring(a.x, a.y, root.current, W.vw / 2, { x2: b.x, y2: b.y, coils: r.coils, radius: r.amp * k * 0.9 }))
        return true
      },
      // souris : le bouton gauche saisit une extrémité de ressort et la suit exactement (comme une main qui pince)
      mouseGrab(px, py) {
        if (!W.vw) return false
        const x = (px / window.innerWidth - 0.5) * W.vw
        const y = (0.5 - py / window.innerHeight) * W.vh
        let best = null
        let bd = SPRING.grabRadius + 0.1
        for (const sp of W.springs) {
          for (const end of [0, 1]) {
            if (sp.held[end]) continue
            const n = nodeOfEnd(sp, end)
            const d = Math.hypot(x - sp.x[n], y - sp.y[n])
            if (d < bd) { bd = d; best = { sp, end } }
          }
        }
        if (!best) return false
        const m = { pt: new THREE.Vector2(x, y), prev: new THREE.Vector2(x, y), vel: new THREE.Vector2(), spring: best }
        grabEnd(best.sp, best.end, m)
        W.mouse = m
        return true
      },
      mouseMove(px, py) {
        if (!W.mouse || !W.vw) return
        W.mouse.pt.set((px / window.innerWidth - 0.5) * W.vw, (0.5 - py / window.innerHeight) * W.vh)
      },
      mouseRelease() {
        const m = W.mouse
        if (!m) return
        if (m.spring) { releaseEnd(m.spring.sp, m.spring.end, m); m.spring = null }
        W.mouse = null
      },
      mouseHover(px, py) { // surligne l'extrémité survolée ; renvoie true si on peut la saisir
        if (!W.vw) return false
        const x = (px / window.innerWidth - 0.5) * W.vw
        const y = (0.5 - py / window.innerHeight) * W.vh
        let over = false
        for (const sp of W.springs) {
          for (const end of [0, 1]) {
            const n = nodeOfEnd(sp, end)
            const h = !sp.held[end] && Math.hypot(x - sp.x[n], y - sp.y[n]) < SPRING.grabRadius + 0.1
            sp.hover[end] = h
            over = over || h
          }
        }
        return over
      },
      addSpring(px, py) {
        if (!W.vw || W.springs.length >= 4) return
        const x = (px / window.innerWidth - 0.5) * W.vw
        const y = (0.5 - py / window.innerHeight) * W.vh
        W.springs.push(createSpring(x, y, root.current, W.vw / 2))
      },
      setSpring(id, patch) {
        const sp = W.springs.find((x) => x.id === id)
        if (!sp) return
        if (patch.k !== undefined) sp.k = patch.k
        if (patch.c !== undefined) sp.c = patch.c
        if (patch.pinA !== undefined) setPinned(sp, 0, patch.pinA)
        if (patch.pinB !== undefined) setPinned(sp, 1, patch.pinB)
      },
      removeSpring(id) {
        const sp = W.springs.find((x) => x.id === id)
        if (!sp) return
        sp.held.forEach((h) => { if (h) h.spring = null })
        disposeSpring(sp, root.current)
        W.springs = W.springs.filter((x) => x !== sp)
      },
      setColor(id, hex) {
        const b = W.blobs.find((x) => x.id === id)
        if (b) b.colorTarget.set(hex)
      },
      // changement de forme : micro-scale down → mise à jour du buffer → scale up (couleur et position conservées)
      setShape(id, type) {
        const b = W.blobs.find((x) => x.id === id)
        if (!b || b.dying || !SHAPES[type]) return
        if (b.sw ? b.sw.to === type : b.type === type) return
        b.sw = { phase: 0, t: 0, to: type }
      },
      remove(id) {
        const b = W.blobs.find((x) => x.id === id)
        if (!b || b.dying) return
        for (const h of b.holders) h.blob = null // les mains lâchent
        b.holders.length = 0
        b.dying = true // rétractation puis retrait
      },
    }
    return () => { bridgeRef.current = null }
  }, [bridgeRef])

  const { gl, scene } = useThree()
  useEffect(() => {
    const pmrem = new THREE.PMREMGenerator(gl)
    const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    scene.environment = env
    return () => { scene.environment = null; env.dispose(); pmrem.dispose() }
  }, [gl, scene])

  useFrame((state, delta) => {
    const W = world.current
    const parent = root.current
    if (!parent) return
    const dt = Math.min(delta, 0.05)
    const t = state.clock.elapsedTime
    const { width: vw, height: vh } = state.viewport

    /* ---------- initialisation ---------- */
    if (!W.init && state.size.width > 400 && state.size.height > 300) {
      W.init = true
      const b = createBlob(0, 0, 1.6, 0)
      parent.add(b.group)
      W.blobs.push(b)
      for (let i = 0; i < 2; i++) {
        const c = new THREE.Mesh(cursorGeo, new THREE.MeshBasicMaterial({ color: '#c8c8c8', transparent: true }))
        c.position.z = 0.5
        c.visible = false
        parent.add(c)
        W.cursors.push(c)
      }
    }
    if (!W.init) return

    const hx = vw / 2
    const hy = vh / 2
    W.vw = vw
    W.vh = vh

    /* ---------- utilitaires de saisie ---------- */
    const removeBlob = (blob) => {
      for (const h of blob.holders) h.blob = null
      blob.holders.length = 0
      disposeBlob(blob, parent)
      W.blobs = W.blobs.filter((x) => x !== blob)
    }

    // ressorts : saisie d'une extrémité (suit exactement la main) et relâchement (l'énergie stockée est restituée)
    const grabSpringEnd = (hand) => {
      let best = null
      let bd = SPRING.grabRadius
      for (const sp of W.springs) {
        for (const end of [0, 1]) {
          if (sp.held[end]) continue
          const n = nodeOfEnd(sp, end)
          const d = Math.hypot(hand.pt.x - sp.x[n], hand.pt.y - sp.y[n])
          if (d < bd) { bd = d; best = { sp, end } }
        }
      }
      if (!best) return false
      grabEnd(best.sp, best.end, hand)
      hand.spring = best
      return true
    }
    const releaseSpring = (hand) => {
      if (!hand.spring) return
      releaseEnd(hand.spring.sp, hand.spring.end, hand)
      hand.spring = null
    }

    const release = (hand) => {
      releaseSpring(hand)
      const blob = hand.blob
      if (!blob) return
      const i = blob.holders.indexOf(hand)
      if (i >= 0) blob.holders.splice(i, 1)
      hand.blob = null
    }

    // Saisie excentrée : offset = (main − centre) mémorisé tel quel. Le centre ne va JAMAIS vers la main :
    // tant que la saisie dure, centre = main − offset (la main reste collée à l'endroit touché).
    const grabFirst = (blob, hand) => {
      hand.grabOffset = blob.c.clone().sub(hand.pt) // grabOffset = sphere.position − hitPoint (hitPoint = main)
      hand.blob = blob
      blob.holders.push(hand)
    }

    // seconde main : même principe ; l'écart initial des mains sert de référence à la traction
    const grabSecond = (blob, hand) => {
      const h0 = blob.holders[0]
      hand.grabOffset = blob.c.clone().sub(hand.pt)
      hand.blob = blob
      blob.holders.push(hand)
      blob.D0 = h0.pt.distanceTo(hand.pt) - blob.ext
      const ax = hand.pt.clone().sub(h0.pt)
      if (ax.length() > 1e-3) blob.axis.copy(ax.normalize())
    }

    /* ---------- nouvelles détections ---------- */
    const latest = latestRef.current
    if (latest && latest.fresh) {
      latest.fresh = false
      const dets = latest.lms.map((lm) => ({
        lm,
        palm: new THREE.Vector2((0.5 - lm[9].x) * vw * GAIN, (0.5 - lm[9].y) * vh * GAIN),
      }))
      const unmatched = new Set(W.hands.keys())
      for (const det of dets) {
        let best = null
        let bestD = 3
        for (const id of unmatched) {
          const h = W.hands.get(id)
          const dd = h.palm.distanceTo(det.palm)
          if (dd < bestD) { bestD = dd; best = id }
        }
        let hand
        if (best !== null) {
          unmatched.delete(best)
          hand = W.hands.get(best)
        } else {
          hand = {
            id: W.nextHand++, blob: null, grabOffset: new THREE.Vector2(), pinch: false, fist: false, hist: [],
            pt: null, vel: new THREE.Vector2(), pts: null, palm: det.palm.clone(), lastPop: -1, lastSeen: t,
          }
          W.hands.set(hand.id, hand)
        }
        const g = analyse(det.lm, hand, vw, vh)
        hand.pinch = g.pinch
        hand.fist = g.fist
        hand.palm.copy(g.palmPt)
        // vitesse de chaque point de la main (Δp / Δt), position précédente conservée pour le test balayé
        {
          const dtd = Math.max(t - hand.lastSeen, 1 / 60)
          const old = hand.pts
          g.pts.forEach((p, i) => {
            const o = old && old[i]
            if (o) {
              p.px = o.x; p.py = o.y
              const vx = (p.x - o.x) / dtd
              const vy = (p.y - o.y) / dtd
              p.vx = o.vx * 0.3 + vx * 0.7 // réactif : une pichenette dure quelques images
              p.vy = o.vy * 0.3 + vy * 0.7
              const sp = Math.hypot(p.vx, p.vy)
              if (sp > 40) { p.vx *= 40 / sp; p.vy *= 40 / sp }
            } else {
              p.px = p.x; p.py = p.y; p.vx = 0; p.vy = 0
            }
          })
        }
        hand.pts = g.pts
        const prevPt = hand.pt
        hand.pt = prevPt ? prevPt.clone().lerp(g.pinchPt, 0.65) : g.pinchPt.clone()
        if (prevPt) {
          const dtd = Math.max(t - hand.lastSeen, 1 / 60)
          const v = hand.pt.clone().sub(prevPt).divideScalar(dtd).clampLength(0, 25)
          hand.vel.lerp(v, 0.5)
        }
        hand.lastSeen = t

        // éclatement : fermeture brusque de la main sur une boule
        hand.hist.push({ t, o: g.openness })
        while (hand.hist.length && t - hand.hist[0].t > FIST_WINDOW) hand.hist.shift()
        const maxOpen = hand.hist.reduce((m, e) => Math.max(m, e.o), 0)
        if (g.fist && maxOpen - g.openness > FIST_DROP && t - hand.lastPop > 0.5) {
          let target = null
          let td = Infinity
          for (const b of W.blobs) {
            if (b.dying) continue
            const dd = b.c.distanceTo(hand.palm)
            if (dd < b.rad * 1.6 + 0.3 && dd < td) { td = dd; target = b }
          }
          if (target) {
            release(hand)
            removeBlob(target)
            hand.lastPop = t
            hand.hist.length = 0
          }
        }
      }
    }

    /* ---------- mains perdues ---------- */
    for (const [id, hand] of W.hands) {
      if (t - hand.lastSeen > 0.25) {
        release(hand)
        W.hands.delete(id)
      }
    }

    /* ---------- saisie / relâchement ---------- */
    for (const hand of W.hands.values()) {
      if (hand.pinch) {
        if (!hand.blob && !hand.spring && !grabSpringEnd(hand)) {
          let best = null
          let bestSd = Infinity
          for (const b of W.blobs) {
            const n = b.holders.length
            if (n >= 2 || b.dying) continue
            // saisie uniquement près de la SURFACE : bande [0,55·r ; r + marge] autour du centre.
            // Une main au-dessus du milieu de la boule ne la saisit pas : elle ne se retrouve jamais au centre.
            const d = hand.pt.distanceTo(b.c)
            const sr = silRadius(b, hand.pt.x - b.c.x, hand.pt.y - b.c.y) // rayon de la silhouette vers la main
            const outer = n === 0 ? 0.3 : 0.45 + 0.3 * b.r
            if (d < sr * 0.55 || d > sr + outer) continue
            const sd = Math.abs(d - sr)
            if (sd < bestSd) { bestSd = sd; best = b }
          }
          if (best) (best.holders.length === 0 ? grabFirst : grabSecond)(best, hand)
        }
      } else if (hand.blob || hand.spring) {
        release(hand)
      }
    }

    /* ---------- ressorts : physique masses-ressorts ---------- */
    const mouse = W.mouse
    if (mouse && mouse.spring) { // vitesse de la souris (Δp/Δt) : l'extrémité est lancée au relâchement
      const v = mouse.pt.clone().sub(mouse.prev).divideScalar(Math.max(dt, 1 / 120)).clampLength(0, 25)
      mouse.vel.lerp(v, 0.5)
      mouse.prev.copy(mouse.pt)
    }
    for (const sp of W.springs) stepSpring(sp, dt, { hx, hy, g: FOAM_X.gravity, floorY: -hy + FOAM_X.floorMargin })

    /* ---------- physique de chaque boule (mêmes lois pour toutes) ---------- */
    const toTear = []
    const dead = []
    for (const blob of W.blobs) {
      if (blob.dying) { // micro-animation de rétractation (scale → 0)
        blob.grow -= dt * 4.5
        blob.contacts.length = 0
        blob.sq = null
        if (blob.grow <= 0) dead.push(blob)
        continue
      }
      blob.grow = Math.min(1, blob.grow + dt * 2.5)
      blob.jelly *= Math.exp(-dt * 3)
      if (blob.sw) { // transition de forme fluide
        const sw = blob.sw
        sw.t += dt
        if (sw.phase === 0) {
          blob.swScale = 1 - easeIn(Math.min(1, sw.t / 0.16))
          if (sw.t >= 0.16) {
            blob.type = sw.to // le buffer de géométrie prend les positions de la nouvelle forme au prochain rendu
            blob.dd.fill(0); blob.dv.fill(0); blob.dm.fill(0); blob.dentLive = false
            blob.ext = 0; blob.extV = 0
            blob.sw = { phase: 1, t: 0, to: sw.to }
          }
        } else {
          blob.swScale = Math.max(0.02, easeOutBack(Math.min(1, sw.t / 0.26)))
          if (sw.t >= 0.26) { blob.swScale = 1; blob.sw = null }
        }
      }
      const m = massOf(blob)
      const n = blob.holders.length
      const r = blob.r
      blob.contacts.length = 0

      // --- contacts doigts / paume ↔ surface (mains qui ne tiennent pas cette boule)
      let pax = 0
      let pay = 0
      for (const hand of W.hands.values()) {
        if (!hand.pts || blob.holders.includes(hand)) continue
        let ix = 0
        let iy = 0
        let cnt = 0
        for (const p of hand.pts) {
          // test balayé : point du segment (position précédente → actuelle) le plus proche du centre
          let qx = p.x
          let qy = p.y
          if (p.px !== undefined) {
            const abx = p.x - p.px
            const aby = p.y - p.py
            const l2 = abx * abx + aby * aby
            if (l2 > 1e-6) {
              const tt = THREE.MathUtils.clamp(((blob.c.x - p.px) * abx + (blob.c.y - p.py) * aby) / l2, 0, 1)
              qx = p.px + abx * tt
              qy = p.py + aby * tt
            }
          }
          const dx = qx - blob.c.x
          const dy = qy - blob.c.y
          const d = Math.hypot(dx, dy)
          const ux = d > 1e-3 ? dx / d : 0
          const uy = d > 1e-3 ? dy / d : 1
          const sr = blob.rendered ? silRadius(blob, ux, uy) : r // rayon de la silhouette dans cette direction
          const pen = sr + p.R * 0.6 - d
          if (pen <= 0) continue
          // vitesse du doigt vers la boule (relative à la vitesse de la boule)
          const vrel = ((p.vx || 0) - blob.vel.x) * -ux + ((p.vy || 0) - blob.vel.y) * -uy
          const R = Math.max(p.R * 1.2, 0.3)
          const Q = blob.rendered ? nearestFront(blob, qx, qy) : { x: blob.c.x + ux * Math.min(d, r * 0.999), y: blob.c.y + uy * Math.min(d, r * 0.999), z: Math.sqrt(Math.max(0, r * r - Math.min(d, r * 0.999) ** 2)) }
          blob.contacts.push({
            x: Q.x, y: Q.y, z: Q.z,
            R2: R * R, invR2: 1 / (R * R),
            // enfoncement : pénétration + coup (plus c'est rapide, plus l'empreinte est profonde)
            depth: Math.min(pen * 1.6 + Math.max(0, vrel) * 0.06, r * 0.5),
          })
          if (n === 0 && vrel > 0.3) {
            // transfert d'impulsion (choc mou) : Δv = vrel · (1+e) · Mdoigt / (Mdoigt + m)
            const f = Math.min(0.9, ((1 + FOAM.restitution) * FOAM.fingerMass) / (FOAM.fingerMass + m))
            ix += -ux * vrel * f
            iy += -uy * vrel * f
            cnt++
            blob.jelly = Math.min(0.1, blob.jelly + vrel * 0.004)
          }
          // poussée douce statique
          pax -= ux * pen * FOAM.pushAccel
          pay -= uy * pen * FOAM.pushAccel
          blob.jelly = Math.min(0.1, blob.jelly + pen * 0.01)
        }
        if (cnt > 0) { // moyenne par main : 12 points ne multiplient pas l'impulsion
          blob.vel.x += ix / cnt
          blob.vel.y += iy / cnt
        }
      }
      // empreinte des doigts qui tiennent la boule (pincement)
      for (const hand of blob.holders) {
        const o = hand.grabOffset.clone().negate() // centre → point de saisie
        const R = 0.32 + 0.08 * r
        const Q = blob.rendered
          ? nearestFront(blob, blob.c.x + o.x, blob.c.y + o.y)
          : { x: blob.c.x + o.x, y: blob.c.y + o.y, z: 0 }
        blob.contacts.push({
          x: Q.x, y: Q.y, z: Q.z,
          R2: R * R, invR2: 1 / (R * R), depth: 0.09 * r,
        })
      }

      if (n === 0) {
        /* ---- boule libre ---- */
        const pm = Math.hypot(pax, pay)
        const lim = 18
        const sc = pm > lim ? lim / pm : 1
        blob.vel.x += (pax * sc / m) * dt
        blob.vel.y += (pay * sc / m) * dt - FOAM_X.gravity * dt // pesanteur
        blob.vel.clampLength(0, 30)
        // inertie + frottements : visqueux puis sec → la boule ralentit et s'arrête complètement
        blob.vel.multiplyScalar(Math.exp(-dt * FOAM.linDamp))
        const spd = blob.vel.length()
        if (spd > 0) blob.vel.multiplyScalar(Math.max(0, spd - FOAM.coulomb * dt) / spd)
        blob.omega *= Math.exp(-dt * FOAM.spinDamp)
        blob.c.addScaledVector(blob.vel, dt)
        blob.spin += blob.omega * dt
        const sR = (dx, dy) => (blob.rendered ? silRadius(blob, dx, dy) : blob.rad)
        const wxR = hx - sR(1, 0)
        const wxL = -hx + sR(-1, 0)
        const wyT = hy - sR(0, 1)
        const wyB = -hy + FOAM_X.floorMargin + sR(0, -1)
        if (blob.c.x > wxR) { blob.c.x = wxR; blob.vel.x *= -0.5 }
        if (blob.c.x < wxL) { blob.c.x = wxL; blob.vel.x *= -0.5 }
        if (blob.c.y > wyT) { blob.c.y = wyT; blob.vel.y *= -0.5 }
        if (blob.c.y < wyB) { blob.c.y = wyB; blob.vel.y = Math.abs(blob.vel.y) < 1.2 ? 0 : blob.vel.y * -0.3 }
        // l'étirement résiduel revient élastiquement à zéro
        blob.extV += (FOAM.recoilK * (0 - blob.ext) - FOAM.recoilC * blob.extV) * dt
        blob.ext = Math.max(0, blob.ext + blob.extV * dt)
      } else if (n === 1) {
        /* ---- tenue par UNE main : suivi rigide, offset conservé ---- */
        const hand = blob.holders[0]
        const k = 1 - Math.exp(-dt * FOAM.followRate)
        // sphere.position = handPosition + grabOffset (lissage k = anti-bruit de détection uniquement)
        const nx = blob.c.x + (hand.pt.x + hand.grabOffset.x - blob.c.x) * k
        const ny = blob.c.y + (hand.pt.y + hand.grabOffset.y - blob.c.y) * k
        const vx = (nx - blob.c.x) / Math.max(dt, 1e-3)
        const vy = (ny - blob.c.y) / Math.max(dt, 1e-3)
        blob.vel.x += (vx - blob.vel.x) * 0.5 // vitesse mémorisée : inertie au lâcher
        blob.vel.y += (vy - blob.vel.y) * 0.5
        blob.vel.clampLength(0, 30)
        blob.c.set(nx, ny)
        blob.omega *= Math.exp(-dt * FOAM.spinDamp)
        blob.spin += blob.omega * dt
        blob.extV += (FOAM.recoilK * (0 - blob.ext) - FOAM.recoilC * blob.extV) * dt
        blob.ext = Math.max(0, blob.ext + blob.extV * dt)
      } else {
        /* ---- tenue par DEUX mains : traction continue ---- */
        const [h0, h1] = blob.holders
        // le centre = moyenne des (main − offset) : chaque main reste collée à son point de saisie
        const tx = (h0.pt.x + h0.grabOffset.x + h1.pt.x + h1.grabOffset.x) / 2
        const ty = (h0.pt.y + h0.grabOffset.y + h1.pt.y + h1.grabOffset.y) / 2
        const k2 = 1 - Math.exp(-dt * FOAM.followRate)
        const nx2 = blob.c.x + (tx - blob.c.x) * k2
        const ny2 = blob.c.y + (ty - blob.c.y) * k2
        blob.vel.x += ((nx2 - blob.c.x) / Math.max(dt, 1e-3) - blob.vel.x) * 0.5
        blob.vel.y += ((ny2 - blob.c.y) / Math.max(dt, 1e-3) - blob.vel.y) * 0.5
        blob.vel.clampLength(0, 30)
        blob.c.set(nx2, ny2)
        // axe de traction (lissé)
        const dir = h1.pt.clone().sub(h0.pt)
        const D = dir.length()
        if (D > 1e-3) {
          dir.divideScalar(D)
          blob.axis.lerp(dir, 1 - Math.exp(-dt * 14)).normalize()
        }
        // allongement : ressort amorti vers (écart des mains − écart initial)
        const limit = STRETCH_TEAR * r
        const extT = THREE.MathUtils.clamp(D - blob.D0, 0, limit * 1.15)
        blob.extV += (FOAM.extK * (extT - blob.ext) - skinResist(blob.ext, limit) - FOAM.extC * blob.extV) * dt
        blob.ext = Math.max(0, blob.ext + blob.extV * dt)
        // l'orientation du maillage suit l'axe de traction
        const axisAng = Math.atan2(blob.axis.y, blob.axis.x) - Math.PI / 2
        blob.spin += wrapPeriod(axisAng - blob.spin, SHAPES[blob.type].period) * (1 - Math.exp(-dt * 12))
        blob.omega = 0
        if (extT >= limit && blob.ext >= limit * 0.97) toTear.push(blob)
      }
    }

    for (const b of dead) removeBlob(b)

    /* ---------- collisions entre boules + compression à deux mains ---------- */
    for (const blob of W.blobs) { blob.sq = null; blob.load = blob.loadNext; blob.loadNext = 0 }
    const building = new Set() // pression ferme et convergente : la soudure progresse
    let mergePair = null
    for (let i = 0; i < W.blobs.length && !mergePair; i++) {
      for (let j = i + 1; j < W.blobs.length; j++) {
        const p = W.blobs[i]
        const q = W.blobs[j]
        if (p.dying || q.dying) continue
        const dx = q.c.x - p.c.x
        const dy = q.c.y - p.c.y
        const D = Math.hypot(dx, dy) || 1e-3
        const ux = dx / D
        const uy = dy / D
        const S = contactReach(p, q, ux, uy)
        if (D >= S) continue
        const hp = p.holders
        const hq = q.holders
        const squeeze = hp.length === 1 && hq.length === 1 && hp[0] !== hq[0] && hp[0].pinch && hq[0].pinch

        if (squeeze) {
          // deux morceaux, une main sur chacun : ils s'aplatissent à la jonction
          const mx = (p.c.x + q.c.x) / 2
          const my = (p.c.y + q.c.y) / 2
          p.sq = { ux, uy, mx, my, D }
          q.sq = { ux: -ux, uy: -uy, mx, my, D }
          const ov = (S - D) / S // profondeur d'écrasement
          // vitesse de convergence des deux mains le long de l'axe de pression
          const closing = (hp[0].vel.x - hq[0].vel.x) * ux + (hp[0].vel.y - hq[0].vel.y) * uy
          if (ov > 0.12) {
            const rate = ov * 3.5 * (closing > 0.25 ? 1 : 0.3)
            const pr = Math.min(1, Math.max(p.press, q.press) + dt * rate)
            p.press = q.press = pr
            building.add(p); building.add(q)
            if (pr >= 1) { mergePair = [p, q]; break }
          }
        } else {
          // collision de mousse (voir foamPairContact) : poussée, impulsion, frottement → roulement, charge
          foamPairContact(p, q, ux, uy, S, D, dt, true)
        }
      }
    }
    for (const blob of W.blobs) {
      if (!building.has(blob)) blob.press = Math.max(0, blob.press - dt * 1.5) // relâcher la pression fait reculer
    }
    if (mergePair) {
      const [p, q] = mergePair
      const [h0, h1] = [p.holders[0], q.holders[0]]
      const r = Math.cbrt(p.r ** 3 + q.r ** 3) // volume conservé
      const mid = p.c.clone().add(q.c).multiplyScalar(0.5)
      const nb = createBlob(mid.x, mid.y, r, 0.9, p.color.clone().lerp(q.color, 0.5), p.type)
      nb.jelly = 0.1
      nb.vel.copy(p.vel).add(q.vel).multiplyScalar(0.5)
      parent.add(nb.group)
      W.blobs.push(nb)
      for (const old of [p, q]) {
        old.holders.length = 0
        disposeBlob(old, parent)
        W.blobs = W.blobs.filter((x) => x !== old)
      }
      h0.blob = nb; h1.blob = nb
      h0.grabOffset = mid.clone().sub(h0.pt)
      h1.grabOffset = mid.clone().sub(h1.pt)
      nb.holders.push(h0, h1)
      nb.D0 = h0.pt.distanceTo(h1.pt)
      const ax = h1.pt.clone().sub(h0.pt)
      if (ax.length() > 1e-3) nb.axis.copy(ax.normalize())
    }

    foamSettle(W.blobs, dt, hx, hy)
    for (const b of W.blobs) { // affaissement viscoélastique sous le poids supporté
      const tgt = Math.min(FOAM_X.sagMax, FOAM_X.sagMax * (1 - Math.exp(-b.load * FOAM_X.sagGain)))
      b.sagV += (FOAM_X.sagK * (tgt - b.sag) - FOAM_X.sagC * b.sagV) * dt
      b.sag = Math.max(0, Math.min(FOAM_X.sagMax, b.sag + b.sagV * dt))
    }

    /* ---------- rupture : le col devient un filin puis se sépare ---------- */
    for (const blob of toTear) {
      if (!W.blobs.includes(blob) || blob.holders.length !== 2) continue
      const [h0, h1] = blob.holders
      const dir = blob.axis.clone()
      if (dir.dot(h1.pt.clone().sub(h0.pt)) < 0) dir.negate()
      const r2 = blob.r * Math.cbrt(0.5) // chaque morceau garde la moitié du volume
      const yh = SHAPES[blob.type].Yhalf
      const off = blob.ext / 2 + yh * (blob.r - r2) // à l'emplacement des deux bulbes
      const b1 = createBlob(blob.c.x - dir.x * off, blob.c.y - dir.y * off, r2, 1, blob.color, blob.type) // même géométrie
      const b2 = createBlob(blob.c.x + dir.x * off, blob.c.y + dir.y * off, r2, 1, blob.color, blob.type)
      b1.spin = b2.spin = blob.spin
      b1.vel.copy(blob.vel).addScaledVector(dir, -1.0)
      b2.vel.copy(blob.vel).addScaledVector(dir, 1.0)
      b1.jelly = b2.jelly = 0.1 // ils reprennent leur rondeur avec un petit rebond
      parent.add(b1.group, b2.group)
      W.blobs.push(b1, b2)
      blob.holders.length = 0
      disposeBlob(blob, parent)
      W.blobs = W.blobs.filter((x) => x !== blob)
      grabFirst(b1, h0)
      grabFirst(b2, h1)
    }

    /* ---------- réapparition ---------- */
    if (W.blobs.length < MIN_BLOBS) {
      W.respawn += dt
      if (W.respawn > RESPAWN_DELAY && W.blobs.length < MAX_BLOBS) {
        W.respawn = 0
        const b = createBlob((Math.random() - 0.5) * 3, (Math.random() - 0.5) * 2, 1.4 + Math.random() * 0.3, 0)
        parent.add(b.group)
        W.blobs.push(b)
      }
    } else {
      W.respawn = 0
    }

    /* ---------- squelette des mains (canvas 2D) ---------- */
    drawSkeleton(overlayRef.current, latestRef.current, t)

    /* ---------- rendu ---------- */
    for (const blob of W.blobs) renderBlob(blob, t, dt)
    for (const sp of W.springs) renderSpring(sp)

    const hs = [...W.hands.values()]
    W.cursors.forEach((c, i) => {
      const h = hs[i]
      if (SHOW_HAND_CURSOR && h && h.pt) {
        c.visible = true
        c.position.set(h.pt.x, h.pt.y, 0.5)
        c.material.color.set(h.pinch ? '#555555' : '#c8c8c8')
      } else {
        c.visible = false
      }
    })
  })

  return <group ref={root} />
}

/* ------------------------------------------------------------------ */
/*  Menu contextuel (clic droit sur une sphère)                        */
/* ------------------------------------------------------------------ */
const PRESETS = [
  { name: 'Blanc mousse', hex: '#efece4' },
  { name: 'Noir encre', hex: '#1d1d21' },
  { name: 'Terracotta', hex: '#c4684a' },
  { name: 'Sauge mat', hex: '#9bae92' },
  { name: 'Bleuté doux', hex: '#9db4cf' },
  { name: 'Jaune chaud', hex: '#e8b84a' },
]

function hexToHsv(hex) {
  const n = parseInt(hex.slice(1), 16)
  const r = ((n >> 16) & 255) / 255
  const g = ((n >> 8) & 255) / 255
  const b = (n & 255) / 255
  const mx = Math.max(r, g, b)
  const mn = Math.min(r, g, b)
  const d = mx - mn
  let h = 0
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6
    else if (mx === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h *= 60
    if (h < 0) h += 360
  }
  return { h, s: mx ? d / mx : 0, v: mx }
}

function hsvToHex(h, s, v) {
  const f = (n) => {
    const k = (n + h / 60) % 6
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1))
  }
  const to = (x) => Math.round(x * 255).toString(16).padStart(2, '0')
  return '#' + to(f(5)) + to(f(3)) + to(f(1))
}

// Sélecteur de couleur épuré : carré saturation/luminosité + curseur de teinte
function ColorPicker({ hex, onChange }) {
  const [hsv, setHsv] = useState(() => hexToHsv(hex))
  const hueOnly = useRef(false)

  // resynchronise si la couleur change depuis l'extérieur (pastilles)
  useEffect(() => {
    if (hueOnly.current) return
    setHsv((cur) => (hsvToHex(cur.h, cur.s, cur.v) === hex ? cur : hexToHsv(hex)))
  }, [hex])

  const drag = (el, onMove) => (e) => {
    e.preventDefault()
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    const move = (ev) => {
      const r = target.getBoundingClientRect()
      onMove(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)))
    }
    move(e)
    hueOnly.current = true
    const up = () => {
      hueOnly.current = false
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
  }

  const apply = (n) => { setHsv(n); onChange(hsvToHex(n.h, n.s, n.v)) }

  return (
    <div>
      <div
        className="wl-sv"
        style={{ background: `hsl(${hsv.h}, 100%, 50%)` }}
        onPointerDown={drag('sv', (x, y) => apply({ ...hsv, s: x, v: 1 - y }))}
      >
        <div className="wl-sv-w" /><div className="wl-sv-b" />
        <div className="wl-knob" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: hsvToHex(hsv.h, hsv.s, hsv.v) }} />
      </div>
      <div className="wl-hue" onPointerDown={drag('hue', (x) => apply({ ...hsv, h: x * 359.9 }))}>
        <div className="wl-knob wl-knob-h" style={{ left: `${(hsv.h / 360) * 100}%`, background: `hsl(${hsv.h},100%,50%)` }} />
      </div>
    </div>
  )
}

const BG_COLOR = '#cfe0a8' // vert tilleul, fixe (indépendant de la gravité)
const MENU_CSS = `
.wl-menu{position:fixed;z-index:50;width:232px;box-sizing:border-box;padding:8px;border-radius:16px;
  background:rgba(255,255,255,0.75);-webkit-backdrop-filter:blur(16px) saturate(1.4);backdrop-filter:blur(16px) saturate(1.4);
  border:1px solid rgba(0,0,0,0.08);box-shadow:0 20px 40px rgba(0,0,0,0.08),0 2px 6px rgba(0,0,0,0.04);
  font:13px/1.2 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;color:#1d1d1f;
  opacity:0;transform:scale(.94) translateY(-4px);transform-origin:top left;user-select:none;
  transition:all .2s cubic-bezier(0.16,1,0.3,1)}
.wl-menu.open{opacity:1;transform:scale(1) translateY(0)}
.wl-del{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border-radius:10px;cursor:pointer;
  color:#1d1d1f;transition:all .2s cubic-bezier(0.16,1,0.3,1)}
.wl-del svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;opacity:.7}
.wl-del:hover{background:rgba(196,52,43,0.09);color:#c4342b}
.wl-del:hover svg{opacity:1}
.wl-shapes{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:0 6px 8px}
.wl-shape{all:unset;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:5px;padding:8px 0 6px;border-radius:10px;cursor:pointer;
  color:rgba(0,0,0,0.55);font-size:10.5px;transition:all .2s cubic-bezier(0.16,1,0.3,1)}
.wl-shape svg{width:22px;height:22px;stroke:currentColor;fill:none;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
.wl-shape:hover{background:rgba(0,0,0,0.045);color:#1d1d1f}
.wl-shape.sel{background:rgba(0,0,0,0.07);color:#1d1d1f}
.wl-grav{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:9px 10px;border:0;border-radius:10px;background:transparent;
  font:inherit;color:#1d1d1f;cursor:pointer;transition:background .15s}
.wl-grav:hover{background:rgba(0,0,0,0.045)}
.wl-grav small{display:block;margin-top:3px;font-size:11px;color:#86868b}
.wl-grav-l{text-align:left}
.wl-switch{position:relative;flex:none;width:34px;height:20px;border-radius:10px;background:rgba(0,0,0,0.18);transition:background .25s}
.wl-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.25);transition:transform .25s cubic-bezier(0.16,1,0.3,1)}
.wl-switch.on{background:#34c759}
.wl-switch.on::after{transform:translateX(14px)}
.wl-fab{position:fixed;right:22px;bottom:26px;z-index:40;width:16px;height:16px;padding:0;border-radius:50%;border:0;background:#4c8a3f;cursor:pointer;
  box-shadow:0 0 0 0 rgba(76,138,63,0.0);transition:transform .2s cubic-bezier(0.16,1,0.3,1),box-shadow .2s,background .2s}
.wl-fab::before{content:'';position:absolute;inset:-12px;border-radius:50%} /* zone de clic plus large que le point */
.wl-fab:hover{transform:scale(1.35);background:#3c7a31;box-shadow:0 0 0 6px rgba(76,138,63,0.18)}
.wl-fab:active{transform:scale(1.1)}
.wl-add{display:flex;align-items:center;gap:8px;width:100%;padding:9px 10px;border:0;border-radius:10px;background:transparent;font:inherit;color:#1d1d1f;cursor:pointer;transition:background .15s}
.wl-add:hover{background:rgba(0,0,0,0.045)}
.wl-add svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.wl-rng{padding:6px 10px 8px}
.wl-rng-h{display:flex;justify-content:space-between;color:#6b6b72;font-size:12px;margin-bottom:6px}
.wl-rng-h b{font-weight:600;color:#1d1d1f;font-variant-numeric:tabular-nums}
.wl-rng input{width:100%;margin:0;-webkit-appearance:none;appearance:none;height:4px;border-radius:2px;background:rgba(0,0,0,0.12);outline:none}
.wl-rng input::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;border-radius:50%;background:#fff;border:1px solid rgba(0,0,0,0.18);box-shadow:0 1px 4px rgba(0,0,0,0.22);cursor:pointer}
.wl-sep{height:1px;margin:6px 4px;background:rgba(0,0,0,0.07)}
.wl-label{padding:6px 10px 8px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:rgba(0,0,0,0.42)}
.wl-sw{display:flex;gap:9px;padding:0 10px 10px;flex-wrap:wrap}
.wl-dot{all:unset;box-sizing:border-box;width:24px;height:24px;border-radius:50%;cursor:pointer;position:relative;
  box-shadow:inset 0 0 0 1px rgba(0,0,0,0.12);transition:transform .2s cubic-bezier(0.16,1,0.3,1)}
.wl-dot:hover{transform:scale(1.14)}
.wl-dot.sel::after{content:"";position:absolute;inset:-4px;border-radius:50%;border:1.5px solid rgba(0,0,0,0.55)}
.wl-pick{padding:2px 10px 8px}
.wl-sv{position:relative;height:84px;border-radius:10px;cursor:crosshair;overflow:hidden;touch-action:none}
.wl-sv-w{position:absolute;inset:0;background:linear-gradient(to right,#fff,rgba(255,255,255,0))}
.wl-sv-b{position:absolute;inset:0;background:linear-gradient(to top,#000,rgba(0,0,0,0))}
.wl-hue{position:relative;height:10px;margin-top:10px;border-radius:6px;cursor:pointer;touch-action:none;
  background:linear-gradient(to right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)}
.wl-knob{position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;border:2px solid #fff;
  box-shadow:0 1px 4px rgba(0,0,0,0.35);pointer-events:none}
.wl-knob-h{top:50%}
.wl-hex{padding:0 10px 4px;font-size:11px;color:rgba(0,0,0,0.45);font-variant-numeric:tabular-nums;letter-spacing:.04em}
`

const SHAPE_OPTIONS = [
  { type: 'sphere', label: 'Sphère', icon: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /><path d="M5 10.5c2 1.6 4.4 2.3 7 2.3s5-.7 7-2.3" opacity=".55" /></svg> },
  { type: 'box', label: 'Pavé', icon: <svg viewBox="0 0 24 24"><path d="M4 8l8-4 8 4v8l-8 4-8-4z" /><path d="M4 8l8 4 8-4M12 12v8" opacity=".55" /></svg> },
  { type: 'pyramid', label: 'Pyramide', icon: <svg viewBox="0 0 24 24"><path d="M12 4l8 14-8 2-8-2z" /><path d="M12 4v16M4 18l8-3 8 3" opacity=".55" /></svg> },
  { type: 'cylinder', label: 'Cylindre', icon: <svg viewBox="0 0 24 24"><ellipse cx="12" cy="6.5" rx="6.5" ry="2.6" /><path d="M5.5 6.5v11c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6v-11" /></svg> },
]

// menu du fond (clic droit sur l'espace vide) : bascule de la gravité
function BackgroundMenu({ menu, closing, gravity, onToggle, onAddSpring }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setOpen(true))
    return () => cancelAnimationFrame(id)
  }, [])
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 232 - 8))
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 130))
  return (
    <div
      className={'wl-menu' + (open && !closing ? ' open' : '')}
      style={{ left, top, pointerEvents: closing ? 'none' : 'auto' }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button className="wl-grav" onClick={onToggle} role="switch" aria-checked={gravity}>
        <span className="wl-grav-l">
          Gravité
          <small>{gravity ? 'g = 9,81 m/s²' : 'Zéro-G · apesanteur'}</small>
        </span>
        <span className={'wl-switch' + (gravity ? ' on' : '')} />
      </button>
      <div className="wl-sep" />
      <button className="wl-add" onClick={onAddSpring}>
        <svg viewBox="0 0 24 24"><path d="M3 12h3l1.5-5 3 10 3-10 3 10 1.5-5h3" /></svg>
        Ajouter un ressort
      </button>
    </div>
  )
}

// menu d'un ressort (clic droit dessus) : raideur k, amortissement c, extrémités fixes ou libres
function SpringMenu({ menu, closing, onSet, onDelete }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setOpen(true))
    return () => cancelAnimationFrame(id)
  }, [])
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 232 - 8))
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 300))
  return (
    <div
      className={'wl-menu' + (open && !closing ? ' open' : '')}
      style={{ left, top, pointerEvents: closing ? 'none' : 'auto' }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="wl-rng">
        <div className="wl-rng-h"><span>Raideur k</span><b>{menu.k.toFixed(0)}</b></div>
        <input type="range" min="5" max="200" step="1" value={menu.k} onChange={(e) => onSet({ k: +e.target.value })} />
      </div>
      <div className="wl-rng">
        <div className="wl-rng-h"><span>Amortissement c</span><b>{menu.c.toFixed(2)}</b></div>
        <input type="range" min="0" max="6" step="0.05" value={menu.c} onChange={(e) => onSet({ c: +e.target.value })} />
      </div>
      <div className="wl-sep" />
      <button className="wl-grav" onClick={() => onSet({ pinA: !menu.pinA })} role="switch" aria-checked={menu.pinA}>
        <span className="wl-grav-l">Extrémité A fixe</span>
        <span className={'wl-switch' + (menu.pinA ? ' on' : '')} />
      </button>
      <button className="wl-grav" onClick={() => onSet({ pinB: !menu.pinB })} role="switch" aria-checked={menu.pinB}>
        <span className="wl-grav-l">Extrémité B fixe</span>
        <span className={'wl-switch' + (menu.pinB ? ' on' : '')} />
      </button>
      <div className="wl-sep" />
      <button className="wl-del" onClick={onDelete}>
        <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" /></svg>
        Supprimer le ressort
      </button>
    </div>
  )
}

function ContextMenu({ menu, closing, onColor, onDelete, onShape }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setOpen(true)) // déclenche la transition d'apparition
    return () => cancelAnimationFrame(id)
  }, [])
  const W = 232
  const H = 400
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - W - 8))
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - H - 8))
  return (
    <div
      className={'wl-menu' + (open && !closing ? ' open' : '')}
      style={{ left, top, pointerEvents: closing ? 'none' : 'auto' }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button className="wl-del" onClick={onDelete}>
        <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" /></svg>
        Supprimer
      </button>
      <div className="wl-sep" />
      <div className="wl-label">Forme</div>
      <div className="wl-shapes">
        {SHAPE_OPTIONS.map((o) => (
          <button key={o.type} className={'wl-shape' + (menu.type === o.type ? ' sel' : '')} onClick={() => onShape(o.type)}>
            {o.icon}
            {o.label}
          </button>
        ))}
      </div>
      <div className="wl-sep" />
      <div className="wl-label">Couleur</div>
      <div className="wl-sw">
        {PRESETS.map((p) => (
          <button
            key={p.hex}
            className={'wl-dot' + (menu.hex.toLowerCase() === p.hex ? ' sel' : '')}
            style={{ background: p.hex }}
            title={p.name}
            aria-label={p.name}
            onClick={() => onColor(p.hex)}
          />
        ))}
      </div>
      <div className="wl-pick"><ColorPicker hex={menu.hex} onChange={onColor} /></div>
      <div className="wl-hex">{menu.hex.toUpperCase()}</div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/*  Application                                                        */
/* ------------------------------------------------------------------ */
export default function App() {
  const videoRef = useRef(null)
  const latestRef = useRef(null)
  const overlayRef = useRef(null)
  const bridgeRef = useRef(null)
  const [error, setError] = useState(null)
  const [phase, setPhase] = useState('splash') // splash -> fading -> main
  const [menu, setMenu] = useState(null) // {x, y, id, hex}
  const [closing, setClosing] = useState(false)
  const [gravity, setGravity] = useState(true) // pesanteur active (g = 9,81) ou apesanteur (0)
  const closeTimer = useRef(null)
  const sketchRef = useRef(null)
  const [hint, setHint] = useState(true)

  // La webcam démarre dès le lancement (demande d'autorisation pendant le logo)
  const [camAttempt, setCamAttempt] = useState(0)
  useHandTracking(videoRef, latestRef, setError, camAttempt)

  useEffect(() => {
    const t1 = setTimeout(() => setPhase('fading'), 2000) // logo affiché 2 s exactement
    const t2 = setTimeout(() => setPhase('main'), 4500) // fondu de 0,5 s
    return () => { clearTimeout(t1); clearTimeout(t2) }
  }, [])

  const closeMenu = () => {
    setClosing(true)
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => { setMenu(null); setClosing(false) }, 200)
  }

  // clic droit : menu sur une sphère ; clic ailleurs / Échap : fermeture douce
  useEffect(() => {
    const onContext = (e) => { // clic droit, Ctrl+clic ou DOUBLE-CLIC : ouvre le menu de l'élément visé (boule, ressort ou fond)
      e.preventDefault()
      if (phase !== 'main') return
      if (e.target.closest && e.target.closest('.wl-menu')) return
      const sp = bridgeRef.current && bridgeRef.current.pickSpring(e.clientX, e.clientY)
      const hit = !sp && bridgeRef.current && bridgeRef.current.pick(e.clientX, e.clientY)
      clearTimeout(closeTimer.current)
      setClosing(false)
      if (sp) {
        setMenu({ x: e.clientX, y: e.clientY, spring: true, ...sp, key: performance.now() })
      } else if (hit) {
        setMenu({ x: e.clientX, y: e.clientY, id: hit.id, hex: hit.hex, type: hit.type, key: performance.now() })
      } else {
        setMenu({ x: e.clientX, y: e.clientY, bg: true, key: performance.now() }) // fond vide
      }
    }
    const onDown = (e) => { if (menu && e.button !== 2 && !e.ctrlKey) closeMenu() } // Ctrl+clic (Mac) = clic droit
    const onKey = (e) => { if (e.key === 'Escape' && menu) closeMenu() }
    window.addEventListener('contextmenu', onContext)
    window.addEventListener('dblclick', onContext)
    const onAux = (e) => { if (e.button === 2) onContext(e) } // secours si « contextmenu » n'est pas émis
    window.addEventListener('auxclick', onAux)
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('contextmenu', onContext)
      window.removeEventListener('dblclick', onContext)
      window.removeEventListener('auxclick', onAux)
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  })

  // dessin à la souris : un zigzag devient un ressort ; sur une extrémité, le bouton gauche la saisit et la tire
  useEffect(() => {
    if (phase !== 'main') return
    const cv = sketchRef.current
    const ctx = cv.getContext('2d')
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const resize = () => { cv.width = window.innerWidth * dpr; cv.height = window.innerHeight * dpr }
    resize()
    window.addEventListener('resize', resize)
    const st = { mode: null, pts: [], fade: 0, raf: 0 }
    const draw = (alpha) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight)
      if (st.pts.length < 2) return
      ctx.globalAlpha = alpha
      ctx.strokeStyle = '#3a3a42'; ctx.lineWidth = 2.6; ctx.lineCap = 'round'; ctx.lineJoin = 'round'
      ctx.beginPath()
      st.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)))
      ctx.stroke()
      ctx.globalAlpha = 1
    }
    const fadeOut = () => {
      st.fade -= 0.06
      draw(Math.max(0, st.fade))
      if (st.fade > 0) st.raf = requestAnimationFrame(fadeOut)
      else { st.pts = []; ctx.clearRect(0, 0, window.innerWidth, window.innerHeight) }
    }
    const onDown = (e) => {
      if (e.button !== 0 || e.ctrlKey || (e.target.closest && e.target.closest('.wl-menu, .wl-fab'))) return // Ctrl+clic = clic droit sur Mac
      const b = bridgeRef.current
      if (!b) return
      cancelAnimationFrame(st.raf)
      if (b.mouseGrab(e.clientX, e.clientY)) { st.mode = 'drag'; document.body.style.cursor = 'grabbing'; return }
      st.mode = 'draw'
      st.pts = [{ x: e.clientX, y: e.clientY }]
    }
    const onMove = (e) => {
      const b = bridgeRef.current
      if (!b) return
      if (st.mode === 'drag') { b.mouseMove(e.clientX, e.clientY); return }
      if (st.mode === 'draw') {
        const l = st.pts[st.pts.length - 1]
        if (Math.hypot(e.clientX - l.x, e.clientY - l.y) >= 2) { st.pts.push({ x: e.clientX, y: e.clientY }); draw(1) }
        return
      }
      document.body.style.cursor = b.mouseHover(e.clientX, e.clientY) ? 'grab' : ''
    }
    const onUp = () => {
      const b = bridgeRef.current
      if (st.mode === 'drag') { b && b.mouseRelease(); document.body.style.cursor = '' }
      else if (st.mode === 'draw' && b) {
        if (st.pts.length > 12 && b.addSpringFromStroke(st.pts)) { st.pts = []; draw(1); setHint(false) } // ressort reconnu
        else { st.fade = 1; fadeOut() } // pas un ressort : le trait s'efface
      }
      st.mode = null
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      cancelAnimationFrame(st.raf)
      window.removeEventListener('resize', resize)
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [phase])
  useEffect(() => { if (phase === 'main') { const t = setTimeout(() => setHint(false), 9000); return () => clearTimeout(t) } }, [phase])

  const applyColor = (hex) => {
    if (!menu) return
    bridgeRef.current && bridgeRef.current.setColor(menu.id, hex)
    setMenu((m) => (m ? { ...m, hex } : m))
  }
  const applyShape = (type) => {
    if (!menu) return
    bridgeRef.current && bridgeRef.current.setShape(menu.id, type)
    setMenu((m) => (m ? { ...m, type } : m))
  }
  const toggleGravity = () => {
    const on = !gravity
    setGravity(on)
    FOAM_X.gravity = on ? 9.81 : 0
    closeMenu()
  }
  const addSpring = () => {
    if (menu) bridgeRef.current && bridgeRef.current.addSpring(menu.sx ?? menu.x, menu.sy ?? menu.y)
    closeMenu()
  }
  const setSpring = (patch) => {
    if (!menu) return
    bridgeRef.current && bridgeRef.current.setSpring(menu.id, patch)
    setMenu((m) => (m ? { ...m, ...patch } : m))
  }
  const deleteSpring = () => {
    if (menu) bridgeRef.current && bridgeRef.current.removeSpring(menu.id)
    closeMenu()
  }
  const doDelete = () => {
    if (menu) bridgeRef.current && bridgeRef.current.remove(menu.id)
    closeMenu()
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: BG_COLOR }}>
      <style>{MENU_CSS}</style>

      {/* Sol noir : visible uniquement quand la gravité est active (même hauteur que le sol physique) */}
      <div
        style={{
          position: 'absolute', left: 0, right: 0,
          height: 3, // simple ligne ; son bord supérieur est à la hauteur du sol physique
          bottom: `calc(${(FOAM_X.floorMargin / 9.326) * 100}% - 3px)`, // 9.326 = hauteur visible de la scène (fov 50, z = 10)
          background: '#0b0b0d', pointerEvents: 'none',
          transform: gravity ? 'translateY(0)' : 'translateY(12px)',
          opacity: gravity ? 1 : 0,
          transition: 'transform 0.4s ease, opacity 0.4s ease',
        }}
      />

      {/* Interface principale */}
      <Canvas
        camera={{ position: [0, 0, 10], fov: 50 }}
        gl={{ alpha: true, antialias: true }}
        dpr={[1, 2]}
        style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
        onCreated={({ gl }) => gl.setClearColor(0xffffff, 0)}
      >
        <hemisphereLight args={['#ffffff', '#b8b8c0', 0.55]} />
        <directionalLight position={[-3, 4, 10]} intensity={1.25} />
        <directionalLight position={[6, -2, 5]} intensity={0.22} />
        <Scene latestRef={latestRef} overlayRef={overlayRef} bridgeRef={bridgeRef} />
      </Canvas>

      {/* Dessin à main levée (ressorts) */}
      <canvas ref={sketchRef} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />

      {/* Retour visuel : squelette des mains (miroir) */}
      <canvas
        ref={overlayRef}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
      />

      {/* Webcam masquée (nécessaire au suivi) */}
      <video
        ref={videoRef}
        playsInline
        muted
        style={{ position: 'fixed', left: 0, bottom: 0, width: 2, height: 2, opacity: 0, pointerEvents: 'none' }}
      />

      {phase === 'main' && hint && (
        <div style={{ position: 'absolute', left: 0, right: 0, bottom: 26, textAlign: 'center', font: '13px -apple-system, system-ui, sans-serif', color: '#6d7a52', pointerEvents: 'none' }}>
          Dessine un ressort à la souris (zigzag ou spires) · clique-glisse une extrémité pour le tirer
        </div>
      )}

      {phase === 'main' && (
        <button style={{ backgroundColor: '#18cccf' }}
          className="wl-fab"
          aria-label="Ouvrir le menu" title="Menu"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            clearTimeout(closeTimer.current)
            setClosing(false)
            // le menu s'ouvre au-dessus du bouton ; le ressort apparaît dans la scène, pas sous le menu
            setMenu((m) => (m && m.bg ? null : { x: r.right - 220, y: r.top - 132, sx: window.innerWidth * 0.35, sy: window.innerHeight * 0.3, bg: true, key: performance.now() }))
          }}
        >
        </button>
      )}

      {menu && menu.bg && <BackgroundMenu key={menu.key} menu={menu} closing={closing} gravity={gravity} onToggle={toggleGravity} onAddSpring={addSpring} />}
      {menu && menu.spring && <SpringMenu key={menu.key} menu={menu} closing={closing} onSet={setSpring} onDelete={deleteSpring} />}
      {menu && !menu.bg && !menu.spring && <ContextMenu key={menu.key} menu={menu} closing={closing} onColor={applyColor} onDelete={doDelete} onShape={applyShape} />}

      {error && phase === 'main' && (
        <div style={{
          position: 'absolute', left: 0, right: 0, bottom: 16, textAlign: 'center',
          font: '13px system-ui, sans-serif', color: '#888',
        }}>
          {error}
          <button
            onClick={() => setCamAttempt((n) => n + 1)}
            style={{
              marginLeft: 10, font: 'inherit', color: '#555', background: 'none',
              border: '1px solid #ccc', borderRadius: 6, padding: '2px 10px', cursor: 'pointer',
            }}
          >
            Réessayer
          </button>
        </div>
      )}

      {/* Page d'accueil : logo seul, 2 secondes */}
      {phase !== 'main' && (
        <div
          style={{
            position: 'absolute', inset: 0, background: '#ffffff', display: 'flex',
            alignItems: 'center', justifyContent: 'center',
            opacity: phase === 'fading' ? 0 : 1, transition: 'opacity 0.5s ease',
          }}
        >
          <img
            src="/Woland.png"
            alt="Woland"
            draggable={false}
            style={{ width: 'min(60vw, 640px)', height: 'auto', userSelect: 'none' }}
          />
        </div>
      )}
    </div>
  )
}
