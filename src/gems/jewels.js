import { studioLight } from "./studio-light.js";
import * as T from "three";
import { bullion } from "./assay-materials.js";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";
const palette = [
  [0.91, 0.035, 0.12],
  [0.035, 0.27, 0.98],
  [0.035, 0.79, 0.46],
  [0.83, 0.9, 0.98],
  [0.52, 0.13, 0.8],
  [0.98, 0.66, 0.2],
];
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
function mesh(i) {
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
    shape.forEach(([x, y], j) => {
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
 float fres=.10+.60*pow(1.-max(dot(n,e),0.),3.);vec3 c=pow(light,vec3(1.42))*1.55+surface*(fres+.30)+color*.026;
 if(kind==0.){float f=abs(point.y*.8+point.x*.6+.11+.009*sin(point.x*60.));c*=1.-.36*exp(-f*210.)*smoothstep(.2,0.,abs(point.x+.13));}
 if(kind==3.){
   vec3 curved=normalize(vec3(point.x*.81,point.y*.62,max(.2,point.z+.26)));
   float flash=exp(-pow((point.x+.34*point.y+.24*e.x)/.36,2.)-pow(point.y/.79,2.));
   c=c*vec3(.47,.56,.74)+vec3(.09,.13,.20)+vec3(.11,.40,.69)*flash;
   c+=.28*studio(reflect(-e,curved));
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
export function studio(canvas) {
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: "low-power",
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.6));
  renderer.setClearColor(0, 0);
  const scene = new T.Scene(),
    camera = new T.OrthographicCamera();
  camera.position.z = 700;
  camera.near = 0.1;
  camera.far = 1600;
  const bases = palette.map((_, i) => mesh(i)),
    items = new Set();
  let width = 0,
    height = 0,
    frame = 0,
    until = 0;
  function create(i, target, small = false) {
    let obj = bases[i].clone();
    scene.add(obj);
    let item = {
      obj,
      i,
      target,
      small,
      hover: 0,
      over: false,
      tilt: 0,
      from: null,
      done: null,
    };
    items.add(item);
    wake();
    return item;
  }
  const box = (el) => {
    let r = el.getBoundingClientRect();
    return {
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      size: Math.min(r.width, r.height) * 0.43,
    };
  };

  const angles = [0.36, -0.44, 0.52, 0.35, -0.38, 0.62];
  function move(item, to, end) {
    const inPan = to.classList.contains("slot");
    const destination = new T.Quaternion().setFromEuler(
      new T.Euler(
        inPan ? 0.49 : 0.36,
        inPan ? 0.12 : -0.25,
        angles[item.i] + (inPan ? 0.18 : 0),
      ),
    );
    item.from = {
      x: item.obj.position.x + width / 2,
      y: height / 2 - item.obj.position.y,
      size: item.obj.scale.x,
      pose: item.obj.quaternion.clone(),
      destination,
    };
    item.target = to;
    item.started = performance.now();
    item.done = end;
    wake();
  }
  function remove(item) {
    items.delete(item);
    scene.remove(item.obj);
    wake();
  }
  function draw(now) {
    frame = 0;
    if (width !== innerWidth || height !== innerHeight) {
      width = innerWidth;
      height = innerHeight;
      renderer.setSize(width, height, false);
      Object.assign(camera, {
        left: -width / 2,
        right: width / 2,
        top: height / 2,
        bottom: -height / 2,
      });
      camera.updateProjectionMatrix();
    }

    let moving = false;
    for (const a of items) {
      const v = box(a.target);
      let { x, y, size } = v;
      if (a.from) {
        const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
        const t = Math.min(
            1,
            Math.max(0, now - a.started) / (reduced ? 90 : 550),
          ),
          ease = t * t * t * (10 + t * (-15 + 6 * t)),
          lift = reduced ? 0 : (4 * t * (1 - t)) ** 3;
        x = T.MathUtils.lerp(a.from.x, x, ease);
        y = T.MathUtils.lerp(a.from.y, y, ease) - 38 * lift;
        size = T.MathUtils.lerp(a.from.size, size, ease) + 5 * lift;
        a.obj.quaternion.slerpQuaternions(
          a.from.pose,
          a.from.destination,
          ease,
        );
        a.obj.rotateY(0.18 * lift);
        a.obj.rotateX(0.09 * lift);
        a.obj.scale.setScalar(size);
        a.obj.position.set(x - width / 2, height / 2 - y, 0);
        if (t === 1) {
          a.from = null;
          const done = a.done;
          a.done = null;
          done?.();
        } else moving = true;
      } else {
        if (!a.small) {
          a.hover += (Number(a.over) - a.hover) * 0.2;
          a.obj.rotation.set(
            0.36 + a.hover * 0.18,
            -0.25 + a.tilt * 0.35,
            angles[a.i] + a.hover * 0.12,
          );
          y -= 4 * a.hover;
          size *= 1 + 0.07 * a.hover;
        }
        a.obj.scale.setScalar(size);
        a.obj.position.set(x - width / 2, height / 2 - y, 0);
      }
    }
    renderer.render(scene, camera);
    if (!frame && (moving || now < until)) frame = requestAnimationFrame(draw);
  }
  function wake() {
    until = performance.now() + 820;
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function dispose() {
    cancelAnimationFrame(frame);
    removeEventListener("scroll", wake);
    removeEventListener("resize", wake);
    for (const base of bases) {
      base.geometry.dispose();
      base.material.uniforms.stamp?.value.dispose();
      base.material.dispose();
    }
    items.clear();
    scene.clear();
    renderer.dispose();
  }
  addEventListener("scroll", wake, { passive: true });
  addEventListener("resize", wake);
  return { create, move, remove, wake, dispose };
}
