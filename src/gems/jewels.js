import { studioLight } from "./studio-light.js";
import * as T from "three";
import { bullion } from "./assay-materials.js";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";

import { defaultGemPose, normalizeGemColor } from "./visuals";

export { T as THREE };

const palette = [
  [0.92, 0.038, 0.125],
  [0.038, 0.28, 0.98],
  [0.038, 0.79, 0.45],
  [0.82, 0.89, 0.98],
  [0.54, 0.135, 0.82],
  [0.98, 0.66, 0.2],
];

export const GEM_PALETTE = palette;

const _qFrom = new T.Quaternion();
const _qTo = new T.Quaternion();
const _qOut = new T.Quaternion();
const _eFrom = new T.Euler();
const _eTo = new T.Euler();
const _eOut = new T.Euler();
const _axisY = new T.Vector3(0, 1, 0);
const _axisX = new T.Vector3(1, 0, 0);
const _qSpin = new T.Quaternion();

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

function outline(i, n) {
  const oct = [
    [-0.6, -1],
    [0.6, -1],
    [0.9, -0.67],
    [0.9, 0.67],
    [0.6, 1],
    [-0.6, 1],
    [-0.9, 0.67],
    [-0.9, -0.67],
  ];
  if (i === 2 || i === 5)
    return oct.map(([x, y]) => [x * (i === 5 ? 0.72 : 0.82), y]);
  return Array.from({ length: n }, (_, j) => {
    const a = (j * 2 * Math.PI) / n,
      v = Math.sin(a),
      u = Math.cos(a);
    if (i === 0) return [u * (0.8 - 0.22 * v), v * (1.0 + 0.09 * v)];
    if (i === 1)
      return [
        Math.sign(u) * Math.pow(Math.abs(u), 0.72) * 0.85,
        Math.sign(v) * Math.pow(Math.abs(v), 0.72),
      ];
    if (i === 4)
      return [
        u * (0.9 + 0.11 * Math.cos(3 * a)),
        v * (0.98 + 0.1 * Math.cos(3 * a)),
      ];
    return [u * 0.8, v];
  });
}

export function mesh(i) {
  if (i === 5) return bullion();
  const n = [12, 12, 8, 12, 12, 8][i],
    shape = outline(i, n),
    pts = [];
  const rings =
    i === 3
      ? [
          [0.29, 0.51],
          [0.61, 0.42],
          [0.86, 0.23],
          [1, 0],
          [0.95, -0.09],
          [0.58, -0.4],
          [0.09, -0.57],
        ]
      : [
          [0.48, 0.46],
          [0.76, 0.29],
          [1, 0],
          [0.99, -0.055],
          [0.59, -0.41],
          [0.07, -0.7],
        ];
  rings.forEach(([r, z], k) =>
    shape.forEach(([x, y]) => {
      const twist = i !== 2 && i !== 5 && k % 2 ? 0.17 : 0;
      pts.push(
        new T.Vector3(
          r * (x * Math.cos(twist) - y * Math.sin(twist)),
          r * (x * Math.sin(twist) + y * Math.cos(twist)),
          z,
        ),
      );
    }),
  );
  const geom = new ConvexGeometry(pts),
    p = geom.attributes.position,
    norm = geom.attributes.normal,
    planes = [];
  for (let j = 0; j < p.count; j += 3) {
    const v = new T.Vector3().fromBufferAttribute(norm, j),
      q = new T.Vector3().fromBufferAttribute(p, j),
      h = v.dot(q);
    if (
      !planes.some(
        (o) =>
          Math.abs(o.x - v.x) +
            Math.abs(o.y - v.y) +
            Math.abs(o.z - v.z) +
            Math.abs(o.w - h) <
          0.001,
      )
    )
      planes.push(new T.Vector4(v.x, v.y, v.z, h));
  }
  const vert = `varying vec3 point,normalLocal,eye;void main(){point=position;normalLocal=normal;eye=normalize((vec4(0.,0.,1.,0.)*modelViewMatrix).xyz);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`;
  const frag = `precision highp float;uniform mat4 modelMatrix;uniform vec3 color;uniform float kind;uniform vec4 planes[${planes.length}];varying vec3 point,normalLocal,eye;
 ${studioLight}
 void main(){vec3 n=normalize(normalLocal),e=normalize(eye),surface=studio(reflect(-e,n)),pos=point-n*.002,ray=refract(-e,n,.59);vec3 light=vec3(0.);float len=0.;for(int b=0;b<4;b++){float dist=100.;vec3 face=n;for(int j=0;j<${planes.length};j++){vec4 f=planes[j];float den=dot(f.xyz,ray);if(den>.001){float hit=(f.w-dot(f.xyz,pos))/den;if(hit>.0001&&hit<dist){dist=hit;face=f.xyz;}}}pos+=dist*ray;len+=min(dist,2.);vec3 outRay=refract(ray,-face,1.68);vec3 refl=reflect(ray,face);float edge=.18+.82*abs(dot(face,normalize(vec3(.43,-.76,.52))));vec3 sampleLight=studio(length(outRay)>.02?outRay:refl);light+=(sampleLight+vec3(.43*edge*edge))*exp(-.48*float(b))*mix(color*.5,pow(color,vec3(.47)),edge);ray=refl;pos-=face*.001;}
 float graze=1.-max(dot(n,e),0.);float fres=.10+.60*pow(graze,3.);vec3 c=pow(light,vec3(1.42))*1.55+surface*(fres+.30)+color*.028;
 if(kind==0.){float f=abs(point.y*.8+point.x*.6+.11+.009*sin(point.x*60.));c*=1.-.36*exp(-f*210.)*(1.-smoothstep(0.,.2,abs(point.x+.13)));}
 if(kind==3.){
   vec3 curved=normalize(vec3(point.x*.81,point.y*.62,max(.2,point.z+.26)));
   vec2 sheen=vec2((point.x+.34*point.y+.24*e.x)/.36,point.y/.79);
   float flash=exp(-dot(sheen,sheen));
   c=c*vec3(.46,.55,.73)+vec3(.095,.135,.21)+vec3(.13,.43,.72)*flash;
   c+=.28*studio(reflect(-e,curved));
   c=mix(c,vec3(.20,.27,.36),pow(graze,2.3)*.42);
 }
 c=c/(c+vec3(.72));float facet=smoothstep(.35,1.25,max(surface.r,max(surface.g,surface.b)));c+=facet*.17;c=clamp((c-.10)*1.19+.072,0.,1.);gl_FragColor=vec4(c,1.);}`;
  return new T.Mesh(
    geom,
    new T.ShaderMaterial({
      uniforms: {
        planes: { value: planes },
        color: { value: new T.Vector3(...palette[i]) },
        kind: { value: i },
      },
      vertexShader: vert,
      fragmentShader: frag,
    }),
  );
}

/* ===== Shared Single-Context Offscreen WebGL Gem Renderer ===== */
const webglListeners = new Set();

let shared = null;
let sharedFailed = false;

export function gemWebglContextCount() {
  if (!shared) return 0;
  const gl = shared.renderer.getContext();
  return !shared.lost && gl && !gl.isContextLost?.() ? 1 : 0;
}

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

    renderer = new T.WebGLRenderer({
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
      return null;
    }

    const scene = new T.Scene();
    const camera = new T.OrthographicCamera(-1.16, 1.16, 1.16, -1.16, 0.1, 20);
    camera.position.z = 6;
    camera.updateProjectionMatrix();

    const meshes = palette.map((_, i) => {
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
      notifyWebglListeners(false);
    });
    glCanvas.addEventListener("webglcontextrestored", () => {
      state.failedMaterials.clear();
      state.lost = false;
      notifyWebglListeners(true);
    });

    shared = state;
    return shared;
  } catch {
    renderer?.dispose();
    renderer?.forceContextLoss();
    sharedFailed = true;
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
  if (!s || !targetCanvas || s.renderer.getContext().isContextLost()) return false;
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
