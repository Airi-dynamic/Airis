// Integrate both encoders from the last command, independently of the paint rate.
const acceleration = 3; // degrees/s²
const cruise = 8; // degrees/s
export const clock = () => performance.now() / 1000;
const wrap = (value: number) => ((value % 360) + 360) % 360;
export const angle = (value: number) =>
  ((Math.round(wrap(value) * 10) / 10) % 360).toFixed(1).padStart(5, "0") + "°";

type EncoderReading = { az: number; el: number; rate: number; mode: string; target: number | null };

export class Axis {
  private start = 0;
  private azTravel = 0;
  private elTravel = 0;
  private distance = 0;
  private ramp = 0;
  private duration = 0;
  private mode: "HOLD" | "SLEW" | "SCAN" = "HOLD";
  private timeout = 0;
  private encoder?: {
    read: () => EncoderReading;
    release: () => void;
  };
  follow(read: () => EncoderReading, release: () => void) {
    this.hold();
    this.encoder = { read, release };
  }
  detach() {
    if (!this.encoder) return;
    const position = this.encoder.read();
    this.encoder = undefined;
    this.azimuth = position.az;
    this.elevation = position.el;
  }

  constructor(
    readonly id: number,
    private azimuth: number,
    private elevation: number,
  ) {}
  get name() {
    return "RX-" + String(this.id).padStart(2, "0");
  }
  read(now = clock()) {
    if (this.encoder) return this.encoder.read();
    const elapsed = Math.max(0, now - this.start);
    if (this.mode === "SCAN") {
      const speed = cruise;
      const ramp = speed / acceleration;
      const sweep = elapsed < ramp ? 0.5 * acceleration * elapsed ** 2 : speed * (elapsed - 0.5 * ramp);
      return {
        az: wrap(this.azimuth + sweep),
        el: this.elevation,
        rate: Math.min(speed, elapsed * acceleration),
        mode: "SCAN",
        target: null,
      };
    }
    const target = wrap(this.azimuth + this.azTravel);
    const elevation = this.elevation + this.elTravel;
    if (this.mode === "HOLD" || elapsed >= this.duration) {
      return { az: target, el: elevation, rate: 0, mode: "HOLD", target: null };
    }
    const rate = this.ramp * acceleration;
    const left = this.duration - elapsed;
    let traveled = rate * (elapsed - 0.5 * this.ramp);
    let speed = rate;
    if (elapsed < this.ramp) {
      traveled = 0.5 * acceleration * elapsed ** 2;
      speed = acceleration * elapsed;
    } else if (left < this.ramp) {
      traveled = this.distance - 0.5 * acceleration * left ** 2;
      speed = acceleration * left;
    }
    const progress = traveled / this.distance;
    return {
      az: wrap(this.azimuth + this.azTravel * progress),
      el: this.elevation + this.elTravel * progress,
      rate: (speed * this.azTravel) / this.distance,
      mode: "SLEW",
      target,
    };
  }
  hold(now = clock()) {
    this.encoder?.release();
    const { az, el } = this.read(now);
    this.azimuth = az;
    this.elevation = el;
    clearTimeout(this.timeout);
    this.start = now;
    this.azTravel = 0;
    this.elTravel = 0;
    this.mode = "HOLD";
  }
  scan(now = clock()) {
    this.hold(now);
    this.mode = "SCAN";
  }
  point(az: number, el: number, now: number) {
    const position = this.read(now);
    const azTravel = wrap(az - position.az + 180) - 180;
    const elTravel = el - position.el;
    const travel = Math.max(Math.abs(azTravel), Math.abs(elTravel));
    const limit = elTravel ? Math.min(cruise, (5 * travel) / Math.abs(elTravel)) : cruise;
    return this.slew(azTravel, elTravel, limit, now);
  }
  rotate(degrees: number, arrived: () => void) {
    const duration = this.slew(degrees, 0, cruise, clock());
    const settle = () => {
      const remaining = this.start + this.duration - clock();
      if (remaining > 0) this.timeout = window.setTimeout(settle, Math.min(remaining * 1000, 3600000));
      else {
        this.hold();
        arrived();
      }
    };
    this.timeout = window.setTimeout(settle, Math.min(duration * 1000, 3600000));
    return duration;
  }
  private slew(az: number, el: number, speedLimit: number, now: number) {
    this.hold(now);
    this.azTravel = az;
    this.elTravel = el;
    this.distance = Math.max(Math.abs(az), Math.abs(el));
    this.ramp = Math.min(speedLimit / acceleration, Math.sqrt(this.distance / acceleration));
    const speed = this.ramp * acceleration;
    this.duration = speed ? this.ramp + this.distance / speed : 0;
    this.mode = "SLEW";
    return this.duration;
  }
}

// Each servo retains momentum across changes of demand. These are virtual mount
// settings: degrees, degrees per second and degrees per second squared.
export class Servo {
  rate = 0;
  braking = false;
  constructor(
    public position: number,
    private limit: number,
    private circular = false,
  ) {}
  error(target: number) {
    return this.circular ? wrap(target - this.position + 180) - 180 : target - this.position;
  }
  advance(target: number, dt: number, feedForward = 0) {
    const error = this.error(target);
    const desired =
      feedForward +
      Math.sign(error) * Math.min(2.1 * Math.abs(error), Math.sqrt(1.65 * acceleration * Math.abs(error)));
    const speed = Math.max(-this.limit, Math.min(this.limit, desired));
    this.braking = Math.abs(speed) < Math.abs(this.rate) - 0.015;
    const previous = this.rate;
    this.rate += Math.max(-acceleration * dt, Math.min(acceleration * dt, speed - this.rate));
    this.position += (previous + this.rate) * 0.5 * dt;
    if (this.circular) this.position = wrap(this.position);
  }
}

export const axes = [
  new Axis(1, 254, 64),
  new Axis(2, 294, 48),
  new Axis(3, 334, 35),
  new Axis(4, 14, 28),
  new Axis(5, 73, 42),
  new Axis(6, 121, 53),
];
