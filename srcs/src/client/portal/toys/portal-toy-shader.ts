import { MAX_SCENE_PLANES, MAX_SCENE_SPHERES } from "./portal-toy-scene";

/**
 * 视口几何：一个覆盖全屏的三角形，两个 pass（追踪 / 显示）共用。
 */
export const QUAD_VERTEX_SHADER = `#version 300 es
in vec2 p;
out vec2 uv;
void main(){ uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }
`;

export const TEXTURE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D image;
in vec2 uv;
out vec4 color;
void main(){ color = vec4(texture(image, vec2(uv.x, 1.0 - uv.y)).rgb, 1.0); }
`;

/** 显示 pass：曝光 + ACES + gamma。曝光只在这一步生效，所以调曝光永远不需要重算。 */
export const DISPLAY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform float exposure;
in vec2 uv;
out vec4 color;
// Narkowicz 的 ACES 拟合：高光滚降而不是硬裁到白，这是“教科书感”的一半来源。
vec3 acesFilm(vec3 x){ return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main(){
  vec3 radiance = texture(image, uv).rgb * exposure;
  color = vec4(pow(acesFilm(max(vec3(0.0), radiance)), vec3(1.0 / 2.2)), 1.0);
}
`;

/**
 * 追踪 pass。这是整个玩具的核心：一个带直接光采样（NEE）+ MIS 的渐进式路径追踪器。
 *
 * 为什么必须做 NEE：光源半径约 0.1、距离约 1.5 时立体角约 1.4e-2 sr，漫反射面靠
 * 随机反弹命中它的概率约 0.4%，其余采样只带回环境色。结果是画面 97% 是黑的、剩下
 * 3% 是爆白的萤火虫，几十万个采样也收敛不到干净图像。显式采样光源后，漫反射面在
 * 几十到几百个采样内就干净了。
 *
 * 为什么累积缓冲必须是浮点：8 位缓冲下 1/n 的增量在第 256 个采样左右就低于量化
 * 台阶，画面会在最需要收敛的位置停住。这里用两张浮点纹理乒乓求均值。
 */
export const RAYTRACE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

#define MAX_SPHERES ${MAX_SCENE_SPHERES}
#define MAX_PLANES  ${MAX_SCENE_PLANES}
#define PI  3.14159265359
#define INF 1e5

uniform vec2  resolution;
uniform float sampleIndex;      // 1 起算，决定与上一帧的混合比
uniform sampler2D previous;     // 上一轮累积结果（乒乓）

uniform vec3  cameraPosition;
uniform vec3  cameraRight;
uniform vec3  cameraUp;
uniform vec3  cameraForward;
uniform float tanHalfFov;
uniform int   bounceLimit;

uniform int   sphereCount;
uniform vec4  sphereGeo[MAX_SPHERES];    // xyz 球心, w 半径
uniform vec4  sphereColor[MAX_SPHERES];  // rgb 反照率, a 粗糙度
uniform vec4  sphereExtra[MAX_SPHERES];  // x 材质(0 漫反射 1 金属 2 玻璃), y 折射率, z 色散

uniform int   planeCount;
uniform vec4  planeGeo[MAX_PLANES];      // xyz 法线, w 偏移
uniform vec4  planeColor[MAX_PLANES];

uniform vec3  lightPosition;
uniform float lightRadius;
uniform vec3  lightColor;
uniform float lightIntensity;
uniform vec3  skyZenith;
uniform vec3  skyHorizon;
uniform vec3  skyGround;
/** 场景里最大色散强度；为 0 时只追一条路径，三个通道共用。 */
uniform float sceneDispersion;

in  vec2 uv;
out vec4 fragColor;

struct Hit {
  float t; vec3 n; vec3 albedo;
  float roughness; float kind; float ior; float dispersion;
  bool emissive;
};

/**
 * 逐像素、逐采样的随机种子。**不能只把三个数搅一搅就 XOR 出结果**：那样相邻采样序号的
 * 种子高度相关，同一像素各次采样走的是几乎同一条路径，均值收敛远慢于 1/sqrt(n) ——
 * 表现就是「采样数涨了两个数量级，画面还是花的」。这里用 PCG 的输出置换逐层混合，
 * 任何一位输入的变化都会扩散到全部输出位。
 */
uint pcgHash(uint v){
  uint state = v * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
uint hash3(uvec3 v){
  return pcgHash(v.x ^ pcgHash(v.y ^ pcgHash(v.z)));
}
float rnd(inout uint seed){
  seed = seed * 747796405u + 2891336453u;
  uint w = ((seed >> ((seed >> 28u) + 4u)) ^ seed) * 277803737u;
  return float((w >> 22u) ^ w) * 2.3283064e-10;
}

vec3 skyColor(vec3 d){
  float k = min(1.0, abs(d.y));
  return d.y >= 0.0 ? mix(skyHorizon, skyZenith, k) : mix(skyGround, skyHorizon, k);
}

void intersectScene(vec3 ro, vec3 rd, inout Hit h){
  for(int i = 0; i < MAX_SPHERES; i++){
    if(i >= sphereCount) break;
    vec3 oc = ro - sphereGeo[i].xyz;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - sphereGeo[i].w * sphereGeo[i].w;
    float disc = b * b - c;
    if(disc <= 0.0) continue;
    float t = -b - sqrt(disc);
    if(t <= 1e-3 || t >= h.t) continue;
    h.t = t; h.n = normalize(ro + rd * t - sphereGeo[i].xyz);
    h.albedo = sphereColor[i].rgb; h.roughness = sphereColor[i].a;
    h.kind = sphereExtra[i].x; h.ior = sphereExtra[i].y; h.dispersion = sphereExtra[i].z;
    h.emissive = false;
  }
  for(int i = 0; i < MAX_PLANES; i++){
    if(i >= planeCount) break;
    vec3 n = planeGeo[i].xyz;
    float den = dot(n, rd);
    if(abs(den) < 1e-6) continue;
    float t = (planeGeo[i].w - dot(n, ro)) / den;
    if(t <= 1e-3 || t >= h.t) continue;
    h.t = t; h.n = n; h.albedo = planeColor[i].rgb;
    h.roughness = 1.0; h.kind = 0.0; h.ior = 1.5; h.dispersion = 0.0; h.emissive = false;
  }
  vec3 lo = ro - lightPosition;
  float b = dot(lo, rd);
  float c = dot(lo, lo) - lightRadius * lightRadius;
  float disc = b * b - c;
  if(disc > 0.0){
    float t = -b - sqrt(disc);
    if(t > 1e-3 && t < h.t){
      h.t = t; h.n = normalize(ro + rd * t - lightPosition); h.albedo = lightColor;
      h.roughness = 1.0; h.kind = 0.0; h.ior = 1.5; h.dispersion = 0.0; h.emissive = true;
    }
  }
}

bool occluded(vec3 ro, vec3 rd, float maxT){
  for(int i = 0; i < MAX_SPHERES; i++){
    if(i >= sphereCount) break;
    vec3 oc = ro - sphereGeo[i].xyz;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - sphereGeo[i].w * sphereGeo[i].w;
    float disc = b * b - c;
    if(disc > 0.0){ float t = -b - sqrt(disc); if(t > 1e-3 && t < maxT) return true; }
  }
  for(int i = 0; i < MAX_PLANES; i++){
    if(i >= planeCount) break;
    vec3 n = planeGeo[i].xyz;
    float den = dot(n, rd);
    if(abs(den) < 1e-6) continue;
    float t = (planeGeo[i].w - dot(n, ro)) / den;
    if(t > 1e-3 && t < maxT) return true;
  }
  vec3 lo = ro - lightPosition;
  float b = dot(lo, rd);
  float c = dot(lo, lo) - lightRadius * lightRadius;
  float disc = b * b - c;
  if(disc > 0.0){ float t = -b - sqrt(disc); if(t > 1e-3 && t < maxT) return true; }
  return false;
}

/** 面光源按面积均匀采样，pdf 转成立体角。cosLight<=0 表示抽到了背面，无效。 */
bool sampleLight(vec3 p, inout uint seed, out vec3 wi, out float dist, out float pdf, out float cosLight){
  float u1 = rnd(seed), u2 = rnd(seed);
  float z = 1.0 - 2.0 * u1;
  float r = sqrt(max(0.0, 1.0 - z * z));
  float phi = 2.0 * PI * u2;
  vec3 q = lightPosition + lightRadius * vec3(r * cos(phi), r * sin(phi), z);
  vec3 d = q - p;
  dist = length(d);
  if(dist < 1e-5) return false;
  wi = d / dist;
  cosLight = dot(normalize(q - lightPosition), -wi);
  if(cosLight <= 1e-5) return false;
  pdf = (dist * dist) / (cosLight * 4.0 * PI * lightRadius * lightRadius);
  return pdf > 1e-8;
}

/** 已知命中点在光源球面上时，反推该方向的立体角 pdf，供 MIS 使用。 */
float lightPdf(vec3 p, vec3 q, vec3 rd){
  vec3 d = q - p;
  float dist = length(d);
  vec3 wi = d / dist;
  float cosLight = dot(normalize(q - lightPosition), -wi);
  if(cosLight <= 1e-5) return 0.0;
  return (dist * dist) / (cosLight * 4.0 * PI * lightRadius * lightRadius);
}

float powerHeuristic(float a, float b){ float a2 = a * a, b2 = b * b; return a2 / max(1e-8, a2 + b2); }

float distributionGGX(float NdotH, float a){
  float a2 = a * a;
  float d = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(1e-8, PI * d * d);
}
/** Smith 高度相关可见性项，已经含 1/(4 NdotV NdotL)。 */
float smithVisibility(float NdotV, float NdotL, float a){
  float a2 = a * a;
  float lv = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
  float ll = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
  return 0.5 / max(1e-5, lv + ll);
}
vec3 fresnelSchlick(float u, vec3 f0){ return f0 + (1.0 - f0) * pow(1.0 - u, 5.0); }

/** 完整的 Cook-Torrance 金属 BRDF，供 NEE 求值用。 */
vec3 metalBrdf(vec3 n, vec3 wo, vec3 wi, vec3 f0, float a){
  vec3 h = normalize(wo + wi);
  float NdotL = dot(n, wi), NdotV = dot(n, wo);
  if(NdotL <= 0.0 || NdotV <= 0.0) return vec3(0.0);
  float NdotH = max(0.0, dot(n, h));
  float VdotH = max(1e-5, dot(wo, h));
  return distributionGGX(NdotH, a) * smithVisibility(NdotV, NdotL, a) * fresnelSchlick(VdotH, f0);
}

vec3 sampleGGXHalf(vec3 n, float a, inout uint seed){
  float u1 = rnd(seed), u2 = rnd(seed);
  float phi = 2.0 * PI * u1;
  float cosTheta = sqrt((1.0 - u2) / (1.0 + (a * a - 1.0) * u2));
  float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
  vec3 t = normalize(abs(n.z) < 0.999 ? cross(vec3(0.0, 0.0, 1.0), n) : cross(vec3(1.0, 0.0, 0.0), n));
  vec3 b = cross(n, t);
  return normalize(t * (cosTheta * cos(phi)) + b * (cosTheta * sin(phi)) + n * sinTheta);
}
vec3 cosineHemisphere(vec3 n, inout uint seed){
  float u1 = rnd(seed), u2 = rnd(seed);
  float phi = 2.0 * PI * u1;
  float r = sqrt(u2);
  float z = sqrt(max(0.0, 1.0 - u2));
  vec3 t = normalize(abs(n.z) < 0.999 ? cross(vec3(0.0, 0.0, 1.0), n) : cross(vec3(1.0, 0.0, 0.0), n));
  vec3 b = cross(n, t);
  return normalize(t * (r * cos(phi)) + b * (r * sin(phi)) + n * z);
}

/** 色散：按通道把折射率沿可见光谱偏移，三通道各追一条路径。 */
float channelIor(float ior, float dispersion, int channel){
  if(dispersion <= 0.0) return ior;
  float offset = (float(channel) - 1.0) * dispersion;
  return ior * (1.0 + offset);
}

vec3 tracePath(vec3 ro, vec3 rd, int channel, inout uint seed){
  vec3 radiance = vec3(0.0);
  vec3 throughput = vec3(1.0);
  // 上一次弹射是不是镜面（delta）分布：delta 之后不能再做光源采样，MIS 权重恒为 1。
  bool previousSpecular = true;
  float previousPdf = 0.0;
  vec3 previousPoint = ro;

  for(int bounce = 0; bounce < 12; bounce++){
    if(bounce >= bounceLimit) break;
    Hit h; h.t = INF; h.emissive = false;
    intersectScene(ro, rd, h);
    if(h.t >= INF){ radiance += throughput * skyColor(rd); break; }
    vec3 p = ro + rd * h.t;

    if(h.emissive){
      float weight = 1.0;
      if(!previousSpecular){
        float pdfLight = lightPdf(previousPoint, p, rd);
        weight = powerHeuristic(previousPdf, pdfLight);
      }
      radiance += throughput * h.albedo * lightIntensity * weight;
      break;
    }

    vec3 n = h.n;
    bool inside = dot(rd, n) > 0.0;
    vec3 wo = -rd;
    if(inside) n = -n;

    // ---- 直接光采样：漫反射与带粗糙度的金属都做，玻璃是 delta 分布所以跳过 ----
    bool doNee = h.kind < 0.5 || (h.kind < 1.5 && h.roughness > 0.01);
    if(doNee){
      vec3 wi; float dist, pdf, cosLight;
      if(sampleLight(p, seed, wi, dist, pdf, cosLight)){
        float NdotL = dot(n, wi);
        if(NdotL > 0.0 && !occluded(p + n * 1e-3, wi, dist - lightRadius * 1.05 - 1e-3)){
          vec3 f; float bsdfPdf;
          if(h.kind < 0.5){
            f = h.albedo * NdotL / PI;
            bsdfPdf = NdotL / PI;
          } else {
            float a = max(0.01, h.roughness);
            vec3 hh = normalize(wo + wi);
            float NdotV = max(1e-5, dot(n, wo));
            float VdotH = max(1e-5, dot(wo, hh));
            f = metalBrdf(n, wo, wi, h.albedo, a) * NdotL;
            bsdfPdf = distributionGGX(max(0.0, dot(n, hh)), a) / (4.0 * VdotH);
          }
          radiance += throughput * f * lightColor * lightIntensity * powerHeuristic(pdf, bsdfPdf) / pdf;
        }
      }
    }

    // ---- 材质采样 ----
    if(h.kind > 1.5){
      // 玻璃：Schlick 菲涅尔 + 全内反射，delta 分布直接乘反照率。
      float ior = channelIor(h.ior, h.dispersion, channel);
      float eta = inside ? ior : 1.0 / ior;
      float cosine = min(1.0, max(0.0, dot(wo, n)));
      float sin2 = eta * eta * (1.0 - cosine * cosine);
      float r0 = pow((1.0 - eta) / (1.0 + eta), 2.0);
      float reflectance = r0 + (1.0 - r0) * pow(1.0 - cosine, 5.0);
      if(sin2 > 1.0){
        rd = reflect(rd, n);
      } else if(rnd(seed) < reflectance){
        rd = reflect(rd, n);
      } else {
        vec3 refracted = refract(rd, n, eta);
        // 折射时辐亮度按 (n1/n2)^2 缩放；闭合介质体进出各一次正好抵消。
        throughput *= eta * eta;
        rd = refracted;
      }
      throughput *= h.albedo;
      previousSpecular = true;
      ro = p + rd * 1e-3;
      previousPoint = p;
      continue;
    }

    if(h.kind > 0.5){
      float a = max(0.01, h.roughness);
      vec3 hh = sampleGGXHalf(n, a, seed);
      vec3 wi = reflect(rd, hh);
      float NdotL = dot(n, wi);
      if(NdotL <= 0.0) break;
      float NdotV = max(1e-5, dot(n, wo));
      float VdotH = max(1e-5, dot(wo, hh));
      float pdf = distributionGGX(max(0.0, dot(n, hh)), a) / (4.0 * VdotH);
      vec3 f = metalBrdf(n, wo, wi, h.albedo, a) * NdotL;
      if(pdf <= 1e-8) break;
      throughput *= f / pdf;
      previousSpecular = false;
      previousPdf = pdf;
      ro = p + n * 1e-3;
      rd = wi;
      previousPoint = p;
    } else {
      vec3 wi = cosineHemisphere(n, seed);
      float NdotL = dot(n, wi);
      if(NdotL <= 0.0) break;
      throughput *= h.albedo;
      previousSpecular = false;
      previousPdf = NdotL / PI;
      ro = p + n * 1e-3;
      rd = wi;
      previousPoint = p;
    }
    // 长路径的吞吐量钳制：玻璃与金属反复相乘会放大出萤火虫，钳住上界即可。
    throughput = min(throughput, vec3(6.0));
  }
  // 单个采样的上限：直射光源本身允许到 lightIntensity，萤火虫被挡在这条线以上。
  return min(radiance, vec3(max(4.0, lightIntensity * 1.5)));
}

void main(){
  // 抖动：让累积过程本身完成抗锯齿，不需要额外的 MSAA。
  float j1 = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233)) + sampleIndex * 0.6180339887) * 43758.5453);
  float j2 = fract(sin(dot(gl_FragCoord.xy, vec2(39.3468, 11.1351)) + sampleIndex * 0.7548776662) * 24634.6345);
  vec2 p = (2.0 * (gl_FragCoord.xy + vec2(j1, j2)) - resolution) / resolution.y;
  vec3 rd = normalize(cameraForward + cameraRight * (p.x * tanHalfFov) + cameraUp * (p.y * tanHalfFov));

  uint seed = hash3(uvec3(uvec2(gl_FragCoord.xy), uint(sampleIndex)));
  vec3 accumulated;
  if(sceneDispersion > 0.0){
    // 三个通道必须从同一个种子出发：采样序列相关时，三色的路径几何一致，
    // 光谱边缘才会收成一条清晰的彩带；否则三条独立路径各抖各的，彩色噪点翻三倍。
    uint rSeed = seed, gSeed = seed, bSeed = seed;
    accumulated = vec3(
      tracePath(cameraPosition, rd, 0, rSeed).r,
      tracePath(cameraPosition, rd, 1, gSeed).g,
      tracePath(cameraPosition, rd, 2, bSeed).b);
  } else {
    accumulated = tracePath(cameraPosition, rd, 1, seed);
  }

  vec3 history = texture(previous, uv).rgb;
  fragColor = vec4(sampleIndex <= 1.0 ? accumulated : mix(history, accumulated, 1.0 / sampleIndex), 1.0);
}
`;
