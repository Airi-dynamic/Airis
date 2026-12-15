/** Opt-in maximalist party effects. Never intercepts input, uses the network, or enters exported documents. */
export function installDiscoEffects(root: HTMLElement) {
  const layer = document.createElement("div");
  layer.className = "disco-stage";
  layer.setAttribute("aria-hidden", "true");

  const slogans = [
    "恭喜发财",
    "至尊 VIP",
    "全场最靓",
    "好运连连",
    "炫彩人生",
    "王者归来",
    "富贵逼人",
    "今晚不打烊",
    "键盘一响",
    "黄金万两",
    "666",
    "排面拉满",
  ];
  const beams = Array.from(
    { length: 11 },
    (_, index) =>
      `<i class="disco-beam" style="--beam-color:hsl(${(index * 57) % 360} 100% 60%);--beam-blur:${1 + index * 0.16}px;--beam-time:${1.35 + index * 0.71}s;--beam-left:${index * 9 - 15}%"></i>`,
  ).join("");
  const floaters = Array.from({ length: 36 }, (_, index) => {
    const x = (index * 37 + 7) % 94;
    const y = (index * 53 + 11) % 88;
    const hue = (index * 47) % 360;
    const duration = 3.4 + (index % 9) * 0.63;
    const delay = -(index % 13) * 0.47;
    return `<b class="disco-floater style-${index % 6}" style="--x:${x}%;--y:${y}%;--hue:${hue};--float-time:${duration}s;--float-delay:${delay}s">${slogans[index % slogans.length]}</b>`;
  }).join("");
  const rain = Array.from(
    { length: 56 },
    (_, index) =>
      `<i class="disco-rain" style="--rain-x:${(index * 29 + 3) % 100}%;--rain-hue:${(index * 71) % 360};--rain-time:${1.2 + (index % 8) * 0.31}s;--rain-delay:${-(index % 17) * 0.19}s"></i>`,
  ).join("");
  const coins = Array.from(
    { length: 38 },
    (_, index) =>
      `<i class="disco-coin" style="--coin-x:${(index * 43 + 5) % 100}%;--coin-time:${1.8 + (index % 7) * 0.42}s;--coin-delay:${-(index % 19) * 0.24}s">¥</i>`,
  ).join("");
  const glitter = Array.from(
    { length: 48 },
    (_, index) =>
      `<i class="disco-glitter" style="--glitter-x:${(index * 61 + 2) % 100}%;--glitter-y:${(index * 31 + 7) % 100}%;--glitter-hue:${(index * 83) % 360};--glitter-delay:${-(index % 15) * 0.22}s"></i>`,
  ).join("");

  layer.innerHTML = `
    <div class="disco-pulse"></div><div class="disco-kaleidoscope"></div><div class="disco-floor"></div>
    <div class="disco-beams">${beams}</div>
    <div class="disco-rain-field">${rain}</div><div class="disco-coin-field">${coins}</div><div class="disco-glitter-field">${glitter}</div>
    <div class="disco-marquee marquee-top"><span>★ 土味至尊 VIP ★ 今夜全场最靓的仔 ★ 键盘一响 黄金万两 ★ 好运爆棚 ★</span></div>
    <div class="disco-marquee marquee-middle"><span>※ 隆 重 开 业 ※ 全 场 沸 腾 ※ 财 源 滚 滚 ※ 霸 气 登 场 ※</span></div>
    <div class="disco-marquee marquee-bottom"><span>✦ 恭喜发财 ✦ 一夜暴富 ✦ 666 ✦ 排面拉满 ✦ 富贵逼人 ✦</span></div>
    <div class="disco-floaters">${floaters}</div>
    <div class="disco-wheel wheel-left"><span>鸿运<br>大转盘</span></div><div class="disco-wheel wheel-right"><span>大奖<br>拿到手软</span></div>
    <div class="disco-medal">皇家至尊<br><em>VIP</em><small>闪耀全场</small></div><div class="disco-sticker">炫酷<br>999</div>
    <div class="disco-artword artword-one">发 财</div><div class="disco-artword artword-two">最 强 王 者</div><div class="disco-artword artword-three">豪 横</div>
    <canvas class="disco-particles"></canvas>`;
  root.append(layer);

  const canvas = layer.querySelector<HTMLCanvasElement>("canvas")!;
  const context = canvas.getContext("2d");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  type Kind = "firework" | "confetti" | "coin" | "rain" | "glitter";
  type Particle = {
    x: number;
    y: number;
    vx: number;
    vy: number;
    age: number;
    life: number;
    hue: number;
    size: number;
    spin: number;
    kind: Kind;
  };
  let particles: Particle[] = [],
    raf = 0,
    previous = 0,
    nextBurst = 0,
    bursts = 0;
  let width = 0,
    height = 0,
    running = false;
  const allowed = () =>
    root.dataset.terminalTheme === "disco" &&
    !root.classList.contains("terminal-app-active") &&
    !document.hidden &&
    !motion.matches &&
    root.isConnected &&
    root.clientWidth > 0;

  function add(kind: Kind, count: number) {
    const side = Math.random() < 0.5 ? -1 : 1;
    const x =
      kind === "confetti" || kind === "coin"
        ? side < 0
          ? width * 0.03
          : width * 0.97
        : Math.random() * width;
    const y =
      kind === "rain"
        ? -15
        : kind === "confetti" || kind === "coin"
          ? height * (0.68 + Math.random() * 0.28)
          : height * (0.08 + Math.random() * 0.68);
    const baseHue = Math.random() * 360;
    for (let i = 0; i < count && particles.length < 950; i++) {
      const angle =
        kind === "firework" || kind === "glitter"
          ? Math.random() * Math.PI * 2
          : -Math.PI * (0.16 + Math.random() * 0.68);
      const speed =
        kind === "rain"
          ? 100 + Math.random() * 260
          : kind === "glitter"
            ? 18 + Math.random() * 75
            : 140 + Math.random() * 410;
      particles.push({
        x: kind === "rain" ? Math.random() * width : x,
        y,
        vx:
          kind === "rain" ? -30 + Math.random() * 60 : Math.cos(angle) * speed * (kind === "coin" ? side : 1),
        vy: kind === "rain" ? speed : Math.sin(angle) * speed,
        age: 0,
        life:
          kind === "rain"
            ? 1.8 + Math.random() * 1.5
            : kind === "confetti" || kind === "coin"
              ? 3.2 + Math.random() * 1.6
              : 1.3 + Math.random() * 1.7,
        hue:
          kind === "coin"
            ? 45
            : kind === "confetti" || kind === "rain"
              ? Math.random() * 360
              : baseHue + Math.random() * 65,
        size:
          kind === "coin"
            ? 7 + Math.random() * 9
            : kind === "confetti"
              ? 4 + Math.random() * 9
              : kind === "rain"
                ? 2 + Math.random() * 4
                : 1.5 + Math.random() * 4,
        spin: Math.random() * Math.PI * 2,
        kind,
      });
    }
  }

  function burst() {
    const cycle: Kind[] = ["firework", "confetti", "firework", "coin", "glitter", "rain"];
    const kind = cycle[bursts % cycle.length];
    bursts++;
    add(
      kind,
      kind === "confetti" ? 125 : kind === "rain" ? 90 : kind === "coin" ? 70 : kind === "glitter" ? 80 : 95,
    );
    if (bursts % 3 === 0) add("firework", 65);
    if (bursts % 5 === 0) add("confetti", 80);
    layer.dataset.bursts = String(bursts);
  }

  function tick(now: number) {
    if (!allowed()) {
      stop();
      return;
    }
    const dt = Math.min(0.04, (now - previous) / 1000 || 0.016);
    previous = now;
    if (now >= nextBurst) {
      burst();
      nextBurst = now + 240 + Math.random() * 520;
    }
    context!.clearRect(0, 0, width, height);
    particles = particles.filter((particle) => particle.age < particle.life && particle.y < height + 60);
    for (const particle of particles) {
      particle.age += dt;
      const gravity = particle.kind === "rain" ? 80 : particle.kind === "glitter" ? 20 : 185;
      particle.vy += gravity * dt;
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
      const alpha = Math.max(0, 1 - particle.age / particle.life);
      context!.save();
      context!.globalAlpha = alpha;
      context!.translate(particle.x, particle.y);
      context!.rotate(particle.spin + particle.age * (particle.kind === "coin" ? 11 : 7));
      if (particle.kind === "coin") {
        context!.fillStyle = "#ffd700";
        context!.strokeStyle = "#ff6a00";
        context!.lineWidth = 2;
        context!.beginPath();
        context!.ellipse(0, 0, particle.size, particle.size * 0.66, 0, 0, Math.PI * 2);
        context!.fill();
        context!.stroke();
        context!.fillStyle = "#a95700";
        context!.font = `900 ${particle.size}px serif`;
        context!.textAlign = "center";
        context!.textBaseline = "middle";
        context!.fillText("¥", 0, 1);
      } else if (particle.kind === "confetti") {
        context!.fillStyle = `hsl(${particle.hue} 100% 60%)`;
        context!.fillRect(-particle.size / 2, -particle.size / 2, particle.size, particle.size * 0.45);
      } else if (particle.kind === "rain") {
        context!.strokeStyle = `hsl(${particle.hue} 100% 65%)`;
        context!.lineWidth = particle.size;
        context!.beginPath();
        context!.moveTo(0, -particle.size * 3);
        context!.lineTo(0, particle.size * 3);
        context!.stroke();
      } else {
        context!.fillStyle = `hsl(${particle.hue} 100% 67%)`;
        context!.shadowBlur = particle.kind === "firework" ? 14 : 8;
        context!.shadowColor = context!.fillStyle;
        context!.beginPath();
        context!.arc(0, 0, particle.size, 0, Math.PI * 2);
        context!.fill();
      }
      context!.restore();
    }
    raf = requestAnimationFrame(tick);
  }

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    running = false;
    particles = [];
    context?.clearRect(0, 0, width, height);
    layer.dataset.running = "false";
  }
  function refresh() {
    layer.hidden = root.dataset.terminalTheme !== "disco" || root.classList.contains("terminal-app-active");
    if (!context || !allowed()) {
      stop();
      return;
    }
    width = root.clientWidth;
    height = root.clientHeight;
    const ratio = Math.min(devicePixelRatio || 1, 1.35);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (!running) {
      running = true;
      previous = 0;
      nextBurst = 0;
      layer.dataset.running = "true";
      add("firework", 100);
      add("confetti", 110);
      add("coin", 60);
      add("rain", 80);
      raf = requestAnimationFrame(tick);
    }
  }
  const observer = new MutationObserver(refresh);
  observer.observe(root, { attributes: true, attributeFilter: ["data-terminal-theme", "class", "hidden"] });
  const resize = new ResizeObserver(refresh);
  resize.observe(root);
  motion.addEventListener("change", refresh);
  document.addEventListener("visibilitychange", refresh);
  refresh();
  return {
    refresh,
    destroy() {
      stop();
      observer.disconnect();
      resize.disconnect();
      motion.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      layer.remove();
    },
  };
}
