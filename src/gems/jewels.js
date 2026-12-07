import {
  Euler,
  OrthographicCamera,
  Quaternion,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";

import { defaultGemPose, normalizeGemColor } from "./visuals";
import { GEM_PALETTE, mesh } from "./gem-model.js";
import { setGemWebglContextActive } from "./webgl-state.js";

export { GEM_PALETTE, mesh } from "./gem-model.js";
export { gemWebglContextCount } from "./webgl-state.js";

const _qFrom = new Quaternion();
const _qTo = new Quaternion();
const _qOut = new Quaternion();
const _eFrom = new Euler();
const _eTo = new Euler();
const _eOut = new Euler();
const _axisY = new Vector3(0, 1, 0);
const _axisX = new Vector3(1, 0, 0);
const _qSpin = new Quaternion();

export function interpolateGemPose(fromPose, toPose, t, lift = 0) {
  _eFrom.set(fromPose.pitch, fromPose.yaw, fromPose.roll);
  _eTo.set(toPose.pitch, toPose.yaw, toPose.roll);
  _qFrom.setFromEuler(_eFrom);
  _qTo.setFromEuler(_eTo);
  _qOut.slerpQuaternions(_qFrom, _qTo, t);
  if (lift) {
    _qSpin.setFromAxisAngle(_axisY, 0.18 * lift);
    _qOut.multiply(_qSpin);
    _qSpin.setFromAxisAngle(_axisX, 0.09 * lift);
    _qOut.multiply(_qSpin);
  }
  _eOut.setFromQuaternion(_qOut);
  return { pitch: _eOut.x, yaw: _eOut.y, roll: _eOut.z };
}

/* ===== Shared Single-Context Offscreen WebGL Gem Renderer ===== */
const webglListeners = new Set();

let shared = null;
let sharedFailed = false;

function notifyWebglListeners(available) {
  for (const fn of webglListeners) {
    try {
      fn(available);
    } catch {
      /* ignore listener errors */
    }
  }
}

function ensureSharedRenderer() {
  if (typeof document === "undefined") return null;
  if (sharedFailed) return null;
  if (shared) return shared.lost ? null : shared;

  let renderer;
  try {
    const glCanvas = document.createElement("canvas");
    const glSize = 160;
    glCanvas.width = glSize;
    glCanvas.height = glSize;

    renderer = new WebGLRenderer({
      canvas: glCanvas,
      antialias: true,
      alpha: true,
      powerPreference: "low-power",
    });
    renderer.setPixelRatio(1);
    renderer.setSize(glSize, glSize, false);
    renderer.setClearColor(0, 0);

    const gl = renderer.getContext();
    if (!gl || gl.isContextLost?.()) {
      renderer.dispose();
      sharedFailed = true;
      setGemWebglContextActive(false);
      return null;
    }

    const scene = new Scene();
    const camera = new OrthographicCamera(-1.16, 1.16, 1.16, -1.16, 0.1, 20);
    camera.position.z = 6;
    camera.updateProjectionMatrix();

    const meshes = GEM_PALETTE.map((_, i) => {
      const m = mesh(i);
      m.visible = false;
      scene.add(m);
      return m;
    });

    const state = {
      glCanvas,
      glSize,
      renderer,
      scene,
      camera,
      meshes,
      failedMaterials: new Set(),
      renderingIndex: null,
      lost: false,
    };

    renderer.debug.onShaderError = () => {
      state.failedMaterials.add(state.renderingIndex);
    };
    glCanvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      state.lost = true;
      setGemWebglContextActive(false);
      notifyWebglListeners(false);
    });
    glCanvas.addEventListener("webglcontextrestored", () => {
      state.failedMaterials.clear();
      state.lost = false;
      setGemWebglContextActive(true);
      notifyWebglListeners(true);
    });

    shared = state;
    setGemWebglContextActive(true);
    return shared;
  } catch {
    renderer?.dispose();
    renderer?.forceContextLoss();
    sharedFailed = true;
    setGemWebglContextActive(false);
    return null;
  }
}

export function onGemWebglStateChange(listener) {
  webglListeners.add(listener);
  return () => {
    webglListeners.delete(listener);
  };
}

export function renderGemToCanvas(targetCanvas, color, pose, cssSize = 56) {
  const s = ensureSharedRenderer();
  if (!s || !targetCanvas || s.renderer.getContext().isContextLost()) {
    if (s?.renderer.getContext().isContextLost()) setGemWebglContextActive(false);
    return false;
  }
  const index = normalizeGemColor(color);
  if (s.failedMaterials.has(index)) return false;
  const activeMesh = s.meshes[index];
  try {
    const dpr = Math.min(
      (typeof window !== "undefined" && window.devicePixelRatio) || 1,
      2,
    );
    const px = Math.max(28, Math.min(256, Math.round(cssSize * dpr)));
    if (px > s.glSize) {
      s.glSize = Math.min(256, px);
      s.renderer.setSize(s.glSize, s.glSize, false);
    }
    if (targetCanvas.width !== px || targetCanvas.height !== px) {
      targetCanvas.width = px;
      targetCanvas.height = px;
    }
    const ctx2d = targetCanvas.getContext("2d");
    if (!ctx2d) return false;

    const resolved = pose || defaultGemPose(index, false, 0);
    activeMesh.visible = true;
    activeMesh.rotation.set(resolved.pitch, resolved.yaw, resolved.roll);
    s.renderingIndex = index;
    s.renderer.render(s.scene, s.camera);
    if (s.failedMaterials.has(index) || s.renderer.getContext().isContextLost()) {
      if (s.renderer.getContext().isContextLost()) setGemWebglContextActive(false);
      return false;
    }

    ctx2d.clearRect(0, 0, px, px);
    ctx2d.imageSmoothingEnabled = true;
    ctx2d.imageSmoothingQuality = "high";
    ctx2d.drawImage(s.glCanvas, 0, 0, px, px);
    return true;
  } catch {
    return false;
  } finally {
    s.renderingIndex = null;
    activeMesh.visible = false;
  }
}
