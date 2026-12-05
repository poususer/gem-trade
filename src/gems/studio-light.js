export const studioLight = `float highlight(float x){
  float x2=x*x;
  return exp(-x2*x2);
}
vec3 studio(vec3 dir){
  vec3 d=normalize(mat3(viewMatrix*modelMatrix)*dir);
  float a=atan(d.x,d.z),v=d.y;
  float rim=pow(abs(v),2.6);
  vec3 base=mix(vec3(.055,.062,.072),vec3(.52,.57,.66),rim);
  vec3 bench=vec3(.09,.11,.095)*(1.-smoothstep(-.85,.05,v));
  float keyWin=highlight((a+.76)/.24)*highlight((v-.38)/.50);
  float sideFill=highlight((a-1.64)/.19)*highlight((v+.05)/.65);
  float skyBar=highlight((v-.72)/.074)*highlight((a-.18)/1.72);
  float warmDiff=highlight((a-.16)/.40)*highlight((v+.46)/.12);
  return base+bench+vec3(4.85,4.52,3.96)*warmDiff+vec3(4.15,3.98,3.72)*keyWin+vec3(1.05,1.22,1.58)*sideFill+vec3(2.35,2.32,2.24)*skyBar;
}`;
