export type ToyWorkerFrame = {
  type: "frame";
  step: number;
  width: number;
  height: number;
  pixels: Float32Array;
  metrics: Record<string, number | string>;
  backend: "worker-cpu";
};
export type ToyWorkerSnapshot = { type: "snapshot"; requestId: number; state: unknown };

/** Self-contained because production portal JS is itself an inline artifact. */
function toyWorkerMain() {
  const scope = self as any;
  type Launch = {
    id: string;
    preset: string;
    seed: string;
    parameters: Record<string, string | number | boolean>;
  };
  type State = {
    launch: Launch;
    w: number;
    h: number;
    step: number;
    seed: number;
    data: any;
    aux: any;
    metrics: Record<string, number | string>;
    /** raytrace 的场景几何，由主线程发来（与 GPU 侧同一份 `buildScene` 结果）。 */
    scene?: any;
  };
  let state: State | null = null;
  const hash = (value: string) => {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0 || 1;
  };
  const random = () => {
    if (!state) return 0.5;
    let x = state.seed | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    state.seed = x >>> 0;
    return state.seed / 4294967296;
  };
  const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const field = (w: number, h: number) => new Float32Array(w * h * 3);
  const set = (out: Float32Array, i: number, r: number, g = r, b = r) => {
    out[i * 3] = clamp(r);
    out[i * 3 + 1] = clamp(g);
    out[i * 3 + 2] = clamp(b);
  };
  const option = (launch: Launch, key: string, fallback: number, min = -Infinity, max = Infinity) => {
    const value = Number(launch.parameters[key]);
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  };

  function initialize(launch: Launch, w: number, h: number, scene?: any): State {
    if (launch.id !== "raytrace") throw new Error("unknown experiment " + launch.id);
    const n = w * h;
    state = {
      launch,
      w,
      h,
      step: 0,
      seed: hash(launch.seed),
      data: {
        sum: new Float32Array(n * 3),
        sumSq: new Float32Array(n),
        samples: 0,
        previousVariance: 0,
      },
      scene,
      // The CPU renderer uses the same camera parameters as the GPU renderer.
      aux: {
        lastPixels: null,
        exposure: Math.max(0.05, option(launch, "exposure", 1, 0.05, 32)),
        view: {
          yaw: 0,
          pitch: 0,
          panX: 0,
          panY: 0,
          distance: scene?.distance ?? 2.2,
          fov: option(launch, "fov", 55, 20, 120),
        },
      },
      metrics: {},
    };
    return state;
  }

  /**
   * 场景渲染的参考实现。**几何全部来自主线程发来的 scene**（与 GPU 侧同一份
   * `buildScene` 结果），这里只留数值部分：取景、求交、直接光采样、色调映射。
   *
   * 老实现在这里又抄了一份预设表 —— 于是新增的柔光箱/黄昏/棱镜/粗糙度阶梯在
   * 无 WebGL2 的机器上全都退化成同一个 Cornell 房间，`--ball` 更是完全被忽略。
   * 表只能有一份，数值实现可以有两份（着色器那份无法共享，由 GPU/CPU 对照兜底）。
   */
  const nrm = (v: number[]) => {
    const n = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / n, v[1] / n, v[2] / n];
  };
  const crs = (a: number[], b: number[]) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const dt3 = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const orbit = (scene: any, view: any) => {
    const cp = Math.cos(view.pitch),
      sp = Math.sin(view.pitch),
      dir = [cp * Math.sin(view.yaw), sp, cp * Math.cos(view.yaw)],
      distance = Math.max(0.2, view.distance);
    const forward = nrm([-dir[0], -dir[1], -dir[2]]),
      right = nrm(crs(forward, [0, 1, 0])),
      up = crs(right, forward);
    const target = [0, 1, 2].map((i) => scene.target[i] + right[i] * view.panX + up[i] * view.panY);
    return {
      position: [0, 1, 2].map((i) => target[i] + dir[i] * distance),
      right,
      up,
      forward,
      tanHalfFov: Math.tan((view.fov * Math.PI) / 360),
    };
  };
  const skyAt = (sky: any, d: number[]) => {
    const from = d[1] >= 0 ? sky.horizon : sky.ground,
      to = d[1] >= 0 ? sky.zenith : sky.horizon,
      k = Math.min(1, Math.abs(d[1]));
    return [0, 1, 2].map((i) => from[i] + (to[i] - from[i]) * k);
  };
  /** 与 portal-toy-scene 的 `intersect` 同语义（球 → 平面 → 光源，取最近）。 */
  const hitScene = (scene: any, o: number[], d: number[]) => {
    let best = Infinity,
      hit: any = null;
    for (const sphere of scene.spheres) {
      const sx = o[0] - sphere.center[0],
        sy = o[1] - sphere.center[1],
        sz = o[2] - sphere.center[2];
      const b = sx * d[0] + sy * d[1] + sz * d[2],
        c = sx * sx + sy * sy + sz * sz - sphere.radius * sphere.radius,
        disc = b * b - c;
      if (disc <= 0) continue;
      const t = -b - Math.sqrt(disc);
      if (t <= 1e-3 || t >= best) continue;
      best = t;
      hit = {
        t,
        normal: [0, 1, 2].map((i) => (o[i] + d[i] * t - sphere.center[i]) / sphere.radius),
        material: sphere.material,
        emissive: false,
      };
    }
    for (const plane of scene.planes) {
      const den = dt3(plane.normal, d);
      if (Math.abs(den) < 1e-6) continue;
      const t = (plane.offset - dt3(plane.normal, o)) / den;
      if (t <= 1e-3 || t >= best) continue;
      best = t;
      hit = { t, normal: plane.normal, material: plane.material, emissive: false };
    }
    const light = scene.light,
      lo = [0, 1, 2].map((i) => o[i] - light.position[i]),
      b = dt3(lo, d),
      c = dt3(lo, lo) - light.radius * light.radius,
      disc = b * b - c;
    // 命中光源时反照率取光源颜色本身（着色器的 `h.albedo = lightColor`），
    // 强度在累加处乘 —— 这里塞黑色会让整幅画只剩环境光。
    if (disc > 0) {
      const t = -b - Math.sqrt(disc);
      if (t > 1e-3 && t < best) {
        hit = {
          t,
          normal: nrm([0, 1, 2].map((i) => o[i] + d[i] * t - light.position[i])),
          material: { kind: "diffuse", color: light.color, roughness: 1, ior: 1.5, dispersion: 0 },
          emissive: true,
        };
      }
    }
    return hit;
  };
  const shadowed = (scene: any, o: number[], d: number[], maxT: number) => {
    for (const sphere of scene.spheres) {
      const sx = o[0] - sphere.center[0],
        sy = o[1] - sphere.center[1],
        sz = o[2] - sphere.center[2];
      const b = sx * d[0] + sy * d[1] + sz * d[2],
        c = sx * sx + sy * sy + sz * sz - sphere.radius * sphere.radius,
        disc = b * b - c;
      if (disc > 0) {
        const t = -b - Math.sqrt(disc);
        if (t > 1e-3 && t < maxT) return true;
      }
    }
    for (const plane of scene.planes) {
      const den = dt3(plane.normal, d);
      if (Math.abs(den) < 1e-6) continue;
      const t = (plane.offset - dt3(plane.normal, o)) / den;
      if (t > 1e-3 && t < maxT) return true;
    }
    return false;
  };
  /** 面光源按面积均匀采样，pdf 转成立体角。 */
  const sampleLight = (scene: any, p: number[]) => {
    const u1 = random(),
      u2 = random(),
      z = 1 - 2 * u1,
      r = Math.sqrt(Math.max(0, 1 - z * z)),
      phi = 2 * Math.PI * u2,
      light = scene.light;
    const q = [
      light.position[0] + light.radius * r * Math.cos(phi),
      light.position[1] + light.radius * r * Math.sin(phi),
      light.position[2] + light.radius * z,
    ];
    const dx = q[0] - p[0],
      dy = q[1] - p[1],
      dz = q[2] - p[2],
      dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-5) return null;
    const wi = [dx / dist, dy / dist, dz / dist],
      cosLight = -dt3(nrm([0, 1, 2].map((i) => q[i] - light.position[i])), wi);
    if (cosLight <= 1e-5) return null;
    return { wi, dist, pdf: (dist * dist) / (cosLight * 4 * Math.PI * light.radius * light.radius) };
  };
  const lightPdf = (scene: any, p: number[], q: number[]) => {
    const d = [0, 1, 2].map((i) => q[i] - p[i]),
      dist = Math.hypot(d[0], d[1], d[2]),
      wi = [d[0] / dist, d[1] / dist, d[2] / dist],
      light = scene.light;
    const cosLight = -dt3(nrm([0, 1, 2].map((i) => q[i] - light.position[i])), wi);
    return cosLight <= 1e-5 ? 0 : (dist * dist) / (cosLight * 4 * Math.PI * light.radius * light.radius);
  };
  const ggx = (NdotH: number, a: number) => {
    const a2 = a * a,
      d = NdotH * NdotH * (a2 - 1) + 1;
    return a2 / (Math.PI * d * d);
  };
  const smith = (NdotV: number, NdotL: number, a: number) => {
    const a2 = a * a,
      lv = NdotL * Math.sqrt(NdotV * NdotV * (1 - a2) + a2),
      ll = NdotV * Math.sqrt(NdotL * NdotL * (1 - a2) + a2);
    return 0.5 / (lv + ll);
  };
  const fresnel = (u: number, f0: number[]) => [0, 1, 2].map((i) => f0[i] + (1 - f0[i]) * Math.pow(1 - u, 5));
  const heuristic = (a: number, b: number) => {
    const x = a * a,
      y = b * b;
    return x / Math.max(1e-8, x + y);
  };
  /** Narkowicz 的 ACES 拟合，与显示 pass 用同一条曲线，两条路径的观感才是一回事。 */
  const aces = (x: number) =>
    Math.max(0, Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)));

  function tracePath(scene: any, origin: number[], direction: number[], channel: number) {
    let ox = origin[0],
      oy = origin[1],
      oz = origin[2],
      dx = direction[0],
      dy = direction[1],
      dz = direction[2];
    let r = 0,
      g = 0,
      b = 0,
      tr = 1,
      tg = 1,
      tb = 1,
      previousPdf = 0,
      previousPoint: [number, number, number] = [ox, oy, oz],
      previousSpecular = true;
    const bounces = Math.round(clamp(option(state!.launch, "bounces", 8, 1, 12), 1, 12));
    for (let bounce = 0; bounce < bounces; bounce++) {
      const hit = hitScene(scene, [ox, oy, oz], [dx, dy, dz]);
      if (!hit) {
        const sky = skyAt(scene.sky, [dx, dy, dz]);
        r += tr * sky[0];
        g += tg * sky[1];
        b += tb * sky[2];
        break;
      }
      const p: [number, number, number] = [ox + dx * hit.t, oy + dy * hit.t, oz + dz * hit.t];
      if (hit.emissive) {
        // 上一次弹射是 delta 分布时 MIS 权重恒为 1（着色器同款取舍）。
        // 命中处的颜色**就是**光源颜色，光源颜色不能再乘一遍。
        const weight = previousSpecular ? 1 : heuristic(previousPdf, lightPdf(scene, previousPoint, p));
        r += tr * hit.material.color[0] * scene.light.intensity * weight;
        g += tg * hit.material.color[1] * scene.light.intensity * weight;
        b += tb * hit.material.color[2] * scene.light.intensity * weight;
        break;
      }
      let n = hit.normal as number[];
      const inside = dt3([dx, dy, dz], n) > 0,
        wo = [-dx, -dy, -dz];
      if (inside) n = [-n[0], -n[1], -n[2]];
      const material = hit.material,
        albedo = material.color as number[],
        rough = Math.max(0.01, material.roughness || 0);
      const diffuseLike = material.kind === "diffuse",
        metalLike = material.kind === "metal";
      if (diffuseLike || (metalLike && rough > 0.01)) {
        const sample = sampleLight(scene, p);
        if (sample) {
          const NdotL = dt3(n, sample.wi);
          if (
            NdotL > 0 &&
            !shadowed(
              scene,
              [p[0] + n[0] * 1e-3, p[1] + n[1] * 1e-3, p[2] + n[2] * 1e-3],
              sample.wi,
              sample.dist - scene.light.radius * 1.05 - 1e-3,
            )
          ) {
            let f: number[], bsdfPdf: number;
            if (diffuseLike) {
              f = [0, 1, 2].map((i) => (albedo[i] * NdotL) / Math.PI);
              bsdfPdf = NdotL / Math.PI;
            } else {
              const hh = nrm([wo[0] + sample.wi[0], wo[1] + sample.wi[1], wo[2] + sample.wi[2]]),
                NdotV = Math.max(1e-5, dt3(n, wo)),
                VdotH = Math.max(1e-5, dt3(wo, hh)),
                spec = ggx(Math.max(0, dt3(n, hh)), rough) * smith(NdotV, NdotL, rough);
              f = fresnel(VdotH, albedo).map((value) => value * spec * NdotL);
              bsdfPdf = ggx(Math.max(0, dt3(n, hh)), rough) / (4 * VdotH);
            }
            const weight = heuristic(sample.pdf, bsdfPdf) / sample.pdf;
            r += tr * f[0] * scene.light.color[0] * scene.light.intensity * weight;
            g += tg * f[1] * scene.light.color[1] * scene.light.intensity * weight;
            b += tb * f[2] * scene.light.color[2] * scene.light.intensity * weight;
          }
        }
      }
      if (material.kind === "glass") {
        // 逐通道折射率：色散就是三个通道走三条几何路径（seed 相同，相关性保住了彩带）。
        const base = material.ior || 1.5,
          dispersion = material.dispersion || 0;
        const ior = dispersion > 0 ? base * (1 + (channel - 1) * dispersion) : base,
          eta = inside ? ior : 1 / ior;
        const cosine = Math.min(1, Math.max(0, dt3(wo, n))),
          sin2 = eta * eta * (1 - cosine * cosine),
          r0 = Math.pow((1 - eta) / (1 + eta), 2),
          reflectance = r0 + (1 - r0) * Math.pow(1 - cosine, 5);
        let kx: number, ky: number, kz: number;
        if (sin2 > 1 || random() < reflectance) {
          const dot = dt3([dx, dy, dz], n);
          kx = dx - 2 * dot * n[0];
          ky = dy - 2 * dot * n[1];
          kz = dz - 2 * dot * n[2];
        } else {
          const parallel = eta * dt3([dx, dy, dz], n) + Math.sqrt(Math.max(0, 1 - sin2));
          kx = eta * dx - parallel * n[0];
          ky = eta * dy - parallel * n[1];
          kz = eta * dz - parallel * n[2];
          tr *= eta * eta;
          tg *= eta * eta;
          tb *= eta * eta;
        }
        tr *= albedo[0];
        tg *= albedo[1];
        tb *= albedo[2];
        const k = nrm([kx, ky, kz]);
        dx = k[0];
        dy = k[1];
        dz = k[2];
        ox = p[0] + dx * 1e-3;
        oy = p[1] + dy * 1e-3;
        oz = p[2] + dz * 1e-3;
        previousSpecular = true;
        previousPoint = p;
        continue;
      }
      if (metalLike) {
        const a = rough,
          u1 = random(),
          u2 = random(),
          phi = 2 * Math.PI * u1,
          cosTheta = Math.sqrt((1 - u2) / (1 + (a * a - 1) * u2)),
          sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
        const t1 = nrm(Math.abs(n[2]) < 0.999 ? crs([0, 0, 1], n) : crs([1, 0, 0], n)),
          t2 = crs(n, t1);
        const hh = nrm(
          [0, 1, 2].map(
            (i) => t1[i] * cosTheta * Math.cos(phi) + t2[i] * cosTheta * Math.sin(phi) + n[i] * sinTheta,
          ),
        );
        const dot = dt3([dx, dy, dz], hh),
          wi = [dx - 2 * dot * hh[0], dy - 2 * dot * hh[1], dz - 2 * dot * hh[2]],
          NdotL = dt3(n, wi);
        if (NdotL <= 0) break;
        const NdotV = Math.max(1e-5, dt3(n, wo)),
          VdotH = Math.max(1e-5, dt3(wo, hh)),
          pdf = ggx(Math.max(0, dt3(n, hh)), a) / (4 * VdotH);
        if (pdf <= 1e-8) break;
        const spec = ggx(Math.max(0, dt3(n, hh)), a) * smith(NdotV, NdotL, a),
          f = fresnel(VdotH, albedo);
        tr *= (f[0] * spec * NdotL) / pdf;
        tg *= (f[1] * spec * NdotL) / pdf;
        tb *= (f[2] * spec * NdotL) / pdf;
        previousSpecular = false;
        previousPdf = pdf;
        const k = nrm(wi);
        dx = k[0];
        dy = k[1];
        dz = k[2];
        ox = p[0] + n[0] * 1e-3;
        oy = p[1] + n[1] * 1e-3;
        oz = p[2] + n[2] * 1e-3;
      } else {
        // 余弦加权的半球采样：pdf = NdotL/π，与漫反射 BRDF 相除正好剩下反照率。
        const a = 2 * Math.PI * random(),
          z = random(),
          rr = Math.sqrt(1 - z * z);
        const t1 = nrm(Math.abs(n[2]) < 0.999 ? crs([0, 0, 1], n) : crs([1, 0, 0], n)),
          t2 = crs(n, t1);
        const wi = nrm([0, 1, 2].map((i) => t1[i] * rr * Math.cos(a) + t2[i] * rr * Math.sin(a) + n[i] * z));
        tr *= albedo[0];
        tg *= albedo[1];
        tb *= albedo[2];
        previousSpecular = false;
        previousPdf = dt3(n, wi) / Math.PI;
        dx = wi[0];
        dy = wi[1];
        dz = wi[2];
        ox = p[0] + n[0] * 1e-3;
        oy = p[1] + n[1] * 1e-3;
        oz = p[2] + n[2] * 1e-3;
      }
      previousPoint = p;
      tr = Math.min(tr, 6);
      tg = Math.min(tg, 6);
      tb = Math.min(tb, 6);
    }
    const cap = Math.max(4, scene.light.intensity * 1.5);
    return [Math.min(r, cap), Math.min(g, cap), Math.min(b, cap)] as [number, number, number];
  }

  function raytrace(s: State) {
    const { w, h } = s,
      d = s.data as any,
      scene = s.scene,
      out = field(w, h),
      sample = d.samples++,
      exposure = s.aux.exposure;
    const camera = orbit(scene, s.aux.view),
      aspect = w / h;
    const dispersive = scene.spheres.some((sphere: any) => (sphere.material.dispersion || 0) > 0);
    let varianceTotal = 0;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x,
          px = ((2 * (x + random())) / w - 1) * aspect,
          py = 1 - (2 * (y + random())) / h;
        const direction = nrm([
          camera.forward[0] +
            camera.right[0] * px * camera.tanHalfFov +
            camera.up[0] * py * camera.tanHalfFov,
          camera.forward[1] +
            camera.right[1] * px * camera.tanHalfFov +
            camera.up[1] * py * camera.tanHalfFov,
          camera.forward[2] +
            camera.right[2] * px * camera.tanHalfFov +
            camera.up[2] * py * camera.tanHalfFov,
        ]);
        let r = 0,
          g = 0,
          b = 0;
        if (dispersive) {
          const red = tracePath(scene, camera.position, direction, 0),
            green = tracePath(scene, camera.position, direction, 1),
            blue = tracePath(scene, camera.position, direction, 2);
          r = red[0];
          g = green[1];
          b = blue[2];
        } else {
          const radiance = tracePath(scene, camera.position, direction, 1);
          r = radiance[0];
          g = radiance[1];
          b = radiance[2];
        }
        const average =
          d.samples === 1
            ? [r, g, b]
            : [0, 1, 2].map((k) => d.sum[i * 3 + k] * (sample / (sample + 1)) + [r, g, b][k] / (sample + 1));
        d.sum[i * 3] = average[0];
        d.sum[i * 3 + 1] = average[1];
        d.sum[i * 3 + 2] = average[2];
        const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        d.sumSq[i] = d.sumSq[i] * (sample / (sample + 1)) + (luminance * luminance) / (sample + 1);
        const meanLuminance = 0.2126 * average[0] + 0.7152 * average[1] + 0.0722 * average[2];
        varianceTotal += Math.max(0, d.sumSq[i] - meanLuminance * meanLuminance);
        set(out, i, aces(average[0] * exposure), aces(average[1] * exposure), aces(average[2] * exposure));
      }
    const varianceNow = varianceTotal / (w * h),
      convergence = d.previousVariance
        ? Math.max(0, (d.previousVariance - varianceNow) / d.previousVariance)
        : 0;
    d.previousVariance = varianceNow;
    s.metrics = {
      samples: d.samples,
      variance: Number(varianceNow.toFixed(6)),
      convergenceRate: Number(convergence.toFixed(5)),
      exposure: Number(exposure.toFixed(2)),
      yaw: Number(s.aux.view.yaw.toFixed(2)),
      pitch: Number(s.aux.view.pitch.toFixed(2)),
      distance: Number(s.aux.view.distance.toFixed(2)),
    };
    return out;
  }

  function resetRayAccumulation(s: State) {
    s.data.sum.fill(0);
    s.data.sumSq.fill(0);
    s.data.samples = 0;
    s.data.previousVariance = 0;
  }
  function advance(iterations = 1) {
    if (!state) throw Error("not initialized");
    let pixels = state.aux?.lastPixels?.slice?.() || field(state.w, state.h);
    for (let i = 0; i < iterations; i++) {
      state.step++;
      pixels = raytrace(state);
    }
    state.aux = state.aux || {};
    state.aux.lastPixels = pixels.slice();
    return pixels;
  }
  function hydrate(value: State, scene?: any): State {
    value.aux = {
      lastPixels: null,
      ...value.aux,
    };
    if (scene) value.scene = scene;
    // 旧快照里的 aux 没有 view/exposure（那时用 gain 与全局 yaw/pitch），补上默认值，
    // 否则 `load` 一个历史存档会在这里读到 undefined 然后整棵渲染路径崩掉。
    if (value.launch.id === "raytrace") {
      value.aux.exposure = Math.max(0.05, value.aux.exposure ?? 0.05);
      value.aux.view = {
        yaw: 0,
        pitch: 0,
        panX: 0,
        panY: 0,
        distance: value.scene?.distance ?? 2.2,
        fov: option(value.launch, "fov", 55, 20, 120),
        ...value.aux.view,
      };
    }
    return value;
  }
  scope.onmessage = (event: MessageEvent) => {
    const m = event.data;
    try {
      if (m.type === "start") {
        initialize(m.launch, m.width, m.height, m.scene);
        const pixels = advance(1);
        scope.postMessage(
          {
            type: "frame",
            step: state!.step,
            width: state!.w,
            height: state!.h,
            pixels,
            metrics: state!.metrics,
            backend: "worker-cpu",
          },
          [pixels.buffer],
        );
      } else if (m.type === "step") {
        const pixels = advance(m.iterations || 1);
        scope.postMessage(
          {
            type: "frame",
            step: state!.step,
            width: state!.w,
            height: state!.h,
            pixels,
            metrics: state!.metrics,
            backend: "worker-cpu",
          },
          [pixels.buffer],
        );
      } else if (m.type === "reset") {
        initialize(state!.launch, state!.w, state!.h, state!.scene);
        const pixels = advance(1);
        scope.postMessage(
          {
            type: "frame",
            step: state!.step,
            width: state!.w,
            height: state!.h,
            pixels,
            metrics: state!.metrics,
            backend: "worker-cpu",
          },
          [pixels.buffer],
        );
      } else if (m.type === "scene") {
        state!.scene = m.scene;
        resetRayAccumulation(state!);
      } else if (m.type === "snapshot")
        scope.postMessage({ type: "snapshot", requestId: m.requestId, state });
      else if (m.type === "restore") {
        state = hydrate(m.state, m.scene);
        const pixels = advance(0);
        scope.postMessage(
          {
            type: "frame",
            step: state!.step,
            width: state!.w,
            height: state!.h,
            pixels,
            metrics: state!.metrics,
            backend: "worker-cpu",
          },
          [pixels.buffer],
        );
      } else if (m.type === "control" && state) {
        const key = m.key,
          view = state.aux.view,
          move = view.distance * 0.04;
        if (key === "arrowleft" || key === "a") view.panX -= move;
        if (key === "arrowright" || key === "d") view.panX += move;
        if (key === "arrowup" || key === "w") view.panY += move;
        if (key === "arrowdown" || key === "s") view.panY -= move;
        if (key === "q") view.yaw -= 0.12;
        if (key === "e") view.yaw += 0.12;
        if (key === "z") view.pitch = Math.max(-1.45, view.pitch - 0.1);
        if (key === "x") view.pitch = Math.min(1.45, view.pitch + 0.1);
        if (key === "+" || key === "=") view.distance = Math.max(0.2, view.distance / 1.15);
        if (key === "-") view.distance = Math.min(12, view.distance * 1.15);
        if (key === "[") state.aux.exposure = Math.max(0.05, state.aux.exposure / 1.12);
        if (key === "]") state.aux.exposure = Math.min(32, state.aux.exposure * 1.12);
        resetRayAccumulation(state);
      } else if (m.type === "drag" && state) {
        const view = state.aux.view;
        if (m.shift) {
          view.panX -= m.dx * view.distance * 0.0016;
          view.panY += m.dy * view.distance * 0.0016;
        } else {
          view.yaw += m.dx * 0.008;
          view.pitch = Math.max(-1.45, Math.min(1.45, view.pitch + m.dy * 0.008));
        }
        resetRayAccumulation(state);
      } else if (m.type === "poke" && state) {
        const view = state.aux.view;
        view.panX += (m.x - 0.5) * view.distance * 0.25;
        view.panY += (0.5 - m.y) * view.distance * 0.25;
        resetRayAccumulation(state);
      }
    } catch (error) {
      scope.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
  scope.postMessage({ type: "ready" });
}

export function createToyWorker(): Worker {
  const source = `(${toyWorkerMain.toString()})()`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url, { name: "airi-science-toy" });
  URL.revokeObjectURL(url);
  return worker;
}
