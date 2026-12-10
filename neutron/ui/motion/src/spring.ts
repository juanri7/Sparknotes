/**
 * Spring tokens as CSS. A CSS transition or animation can't take stiffness and
 * damping, so the spring is sampled into a `linear()` easing curve. Compositor
 * friendly (transform and opacity only), no JS per frame, and a window that
 * doesn't know `linear()` (older WKWebView) drops the declaration, so guard it:
 * `@supports (animation-timing-function: linear(0, 1)) { ... }`.
 */
export interface SpringSpec {
  readonly stiffness: number;
  readonly damping: number;
  /** Oscillator mass (default 1). */
  readonly mass?: number;
  /** Settle time from the token. Absent: the time the spring takes to come to rest. */
  readonly settleMs?: number;
}

export interface SpringCss {
  readonly durationMs: number;
  /** `linear(0, ..., 1)`; overshoots above 1 when the spring is underdamped. */
  readonly easing: string;
}

const POINTS = 20;
const POS_TOL = 0.001;
const VEL_TOL = 0.01;
const CRIT_EPS = 1e-6;
const MAX_SETTLE_S = 60;

interface SpringSample {
  readonly pos: number;
  readonly vel: number;
}

type SpringEvaluator =
  | {
      readonly regime: "underdamped";
      readonly w0: number;
      readonly wd: number;
      readonly alpha: number;
      readonly eval: (t: number) => SpringSample;
    }
  | {
      readonly regime: "critical";
      readonly w0: number;
      readonly eval: (t: number) => SpringSample;
    }
  | {
      readonly regime: "overdamped";
      readonly s1: number;
      readonly s2: number;
      readonly eval: (t: number) => SpringSample;
    };

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(
      `springCss: ${name} must be a positive finite number (got ${String(value)})`,
    );
  }
}

function createEvaluator(
  stiffness: number,
  damping: number,
  mass: number,
): SpringEvaluator {
  const w0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));

  if (Math.abs(zeta - 1) <= CRIT_EPS) {
    const w0Sq = w0 * w0;
    return {
      regime: "critical",
      w0,
      eval(t: number): SpringSample {
        const exp = Math.exp(-w0 * t);
        return {
          pos: 1 - exp * (1 + w0 * t),
          vel: w0Sq * t * exp,
        };
      },
    };
  }

  if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    const alpha = zeta * w0;
    const ratio = alpha / wd;
    const velScale = (w0 * w0) / wd;
    return {
      regime: "underdamped",
      w0,
      wd,
      alpha,
      eval(t: number): SpringSample {
        const exp = Math.exp(-alpha * t);
        const angle = wd * t;
        const sin = Math.sin(angle);
        return {
          pos: 1 - exp * (Math.cos(angle) + ratio * sin),
          vel: velScale * exp * sin,
        };
      },
    };
  }

  // Overdamped: compute slow root via w0^2 / s2 to avoid catastrophic cancellation at high zeta.
  const s2 = w0 * (zeta + Math.sqrt(zeta * zeta - 1));
  const s1 = (w0 * w0) / s2;
  const diff = s2 - s1;
  const velScale = (w0 * w0) / diff;
  return {
    regime: "overdamped",
    s1,
    s2,
    eval(t: number): SpringSample {
      const e1 = Math.exp(-s1 * t);
      const e2 = Math.exp(-s2 * t);
      return {
        pos: 1 - (s2 * e1 - s1 * e2) / diff,
        vel: velScale * (e1 - e2),
      };
    },
  };
}

function isSettled(ev: SpringEvaluator, t: number): boolean {
  const { pos, vel } = ev.eval(t);
  return Math.abs(1 - pos) <= POS_TOL && Math.abs(vel) <= VEL_TOL;
}

function findSettleTimeS(ev: SpringEvaluator): number {
  if (ev.regime === "underdamped") {
    const tPos = Math.log(ev.w0 / (ev.wd * POS_TOL)) / ev.alpha;
    const tVel = Math.log((ev.w0 * ev.w0) / (ev.wd * VEL_TOL)) / ev.alpha;
    const tEnv = Math.max(tPos, tVel, 0.001);
    const tHi = Math.min(tEnv, MAX_SETTLE_S);
    if (!isSettled(ev, tHi)) return tHi;

    const halfPeriod = Math.PI / ev.wd;
    const tLoBound = Math.max(0, tHi - 2 * halfPeriod);
    const span = tHi - tLoBound;
    if (span <= 0) return tHi;
    const dt = Math.max(1e-9, Math.min(halfPeriod / 32, span / 64));

    let t = tHi;
    let prevSettled = tHi;
    while (t > tLoBound) {
      t = Math.max(tLoBound, t - dt);
      if (!isSettled(ev, t)) {
        let lo = t;
        let hi = prevSettled;
        for (let i = 0; i < 24; i++) {
          const mid = 0.5 * (lo + hi);
          if (isSettled(ev, mid)) hi = mid;
          else lo = mid;
        }
        return hi;
      }
      prevSettled = t;
    }
    return tLoBound;
  }

  // Critically damped and overdamped springs are strictly monotonic after peak velocity.
  const tPeak =
    ev.regime === "critical"
      ? 1 / ev.w0
      : Math.log(ev.s2 / ev.s1) / (ev.s2 - ev.s1);
  let lo = Math.min(tPeak, MAX_SETTLE_S);
  let hi =
    ev.regime === "critical"
      ? Math.max(lo * 2, 10 / ev.w0)
      : Math.max(lo * 2, Math.log(1 / POS_TOL) / ev.s1);
  hi = Math.min(hi, MAX_SETTLE_S);
  while (hi < MAX_SETTLE_S && !isSettled(ev, hi)) {
    lo = hi;
    hi = Math.min(hi * 2, MAX_SETTLE_S);
  }
  if (!isSettled(ev, hi)) return MAX_SETTLE_S;
  for (let i = 0; i < 32; i++) {
    const mid = 0.5 * (lo + hi);
    if (isSettled(ev, mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Analytical damped harmonic oscillator from 0 to 1, sampled into CSS `linear()`. */
export function springCss({
  stiffness,
  damping,
  mass = 1,
  settleMs,
}: SpringSpec): SpringCss {
  assertPositiveFinite("stiffness", stiffness);
  assertPositiveFinite("damping", damping);
  assertPositiveFinite("mass", mass);
  if (settleMs !== undefined) {
    assertPositiveFinite("settleMs", settleMs);
  }

  const ev = createEvaluator(stiffness, damping, mass);
  const settleS = findSettleTimeS(ev);

  const samples = [0];
  for (let i = 1; i < POINTS; i++) {
    const p = ev.eval((i / POINTS) * settleS).pos;
    const rounded = Math.round(p * 1000) / 1000;
    samples.push(rounded === 0 ? 0 : rounded);
  }
  samples.push(1);
  return {
    durationMs: settleMs ?? Math.max(1, Math.round(settleS * 1000)),
    easing: `linear(${samples.join(", ")})`,
  };
}
