/**
 * @neutron/ui-motion — the ONLY animation module (AD-11).
 * Motion is CSS: springs from the DESIGN.md tokens are sampled into
 * `linear()` easings (`springCss`), and `env` tells components whether
 * motion is reduced and whether the window is visible.
 */
export * from "./env.js";
export * from "./spring.js";
