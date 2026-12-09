import { CanvasTexture, Mesh, ShaderMaterial, Vector3 } from "three";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";
import { studioLight } from "./studio-light.js";

const vertexShader = `
varying vec3 point,n,v;
void main(){point=position;n=normal;v=normalize((vec4(0.,0.,1.,0.)*modelViewMatrix).xyz);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}
`;
const common = `
uniform mat4 modelMatrix;
varying vec3 point,n,v;
${studioLight}
vec3 expose(vec3 c){c=max(c,vec3(0.));return clamp((c/(c+.72)-.095)*1.19+.068,0.,1.);}
`;
function stampTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 768;
  canvas.height = 384;
  const g = canvas.getContext("2d");
  if (g) {
    g.fillStyle = "black";
    g.fillRect(0, 0, 768, 384);
    g.strokeStyle = g.fillStyle = "white";
    g.lineWidth = 8;
    g.beginPath();
    g.moveTo(222, 192);
    g.lineTo(270, 143);
    g.lineTo(318, 192);
    g.lineTo(270, 241);
    g.closePath();
    g.stroke();
    g.font = "bold 67px Georgia";
    g.fillText("999.9", 352, 213);
  }
  return new CanvasTexture(canvas);
}
export function bullion() {
  const oct = [
    [-0.86, -0.56],
    [0.86, -0.56],
    [1.07, -0.36],
    [1.07, 0.36],
    [0.86, 0.56],
    [-0.86, 0.56],
    [-1.07, 0.36],
    [-1.07, -0.36],
  ];
  const geometry = new ConvexGeometry(
    [
      [0.75, 0.33],
      [0.88, 0.29],
      [0.96, 0.19],
      [1, -0.11],
      [0.92, -0.24],
    ].flatMap(([s, z]) => oct.map(([x, y]) => new Vector3(x * s, y * s, z))),
  );
  const fragmentShader =
    common +
    `
 uniform sampler2D stamp;
 void main(){
 vec3 N=normalize(n),V=normalize(v);
 float top=smoothstep(.8,.97,N.z);
 float edgeGrip=pow(1.-max(dot(N,V),0.),2.2);
 float grain=sin(point.y*210.+.5*sin(point.x*6.))*.0025;
 vec3 brushed=normalize(N+vec3(point.x*.14,point.y*.53+grain,0.)*top);
 vec3 ray=reflect(-V,brushed), reflection=studio(ray);
 vec3 world=normalize(mat3(viewMatrix*modelMatrix)*ray);
 float strip=dot(world,normalize(vec3(-.55,.81,.20)));
 float bandOffset=(strip+.18)/.14;
 float band=exp(-bandOffset*bandOffset);
 float broad=smoothstep(-.72,-.16,strip)*(1.-smoothstep(-.16,.02,strip));
 float glintOffset=(strip+.40)/.031;
 float glint=exp(-glintOffset*glintOffset);
 vec3 gold=vec3(1.08,.58,.14)*(.21+.46*max(N.z,0.)+grain);
 gold+=(reflection+vec3(2.9*band+1.18*broad+3.1*glint))*vec3(1.52,.94,.38);
 gold*=mix(1.,.72,edgeGrip);
 vec2 uv=point.xy/vec2(1.94,.92)+.5;
 float ink=texture2D(stamp,uv).r*top,lip=texture2D(stamp,uv+vec2(.002,.006)).r*top;
 gl_FragColor=vec4(expose(gold*(1.-ink*.62))+vec3(.38,.27,.10)*(lip-ink),1.);
 }`;
  return new Mesh(
    geometry,
    new ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: { stamp: { value: stampTexture() } },
    }),
  );
}
