/** The slice of gifenc (no types shipped) that murGif.ts uses. */
declare module "gifenc" {
  export type Palette = number[][];
  export function quantize(rgba: Uint8Array, maxColors: number): Palette;
  export function nearestColorIndex(
    palette: Palette,
    color: readonly number[],
  ): number;
  export function applyPalette(
    rgba: Uint8ClampedArray | Uint8Array,
    palette: Palette,
  ): Uint8Array;
  export function GIFEncoder(): {
    writeFrame(
      index: Uint8Array,
      width: number,
      height: number,
      opts?: { palette?: Palette; delay?: number; repeat?: number },
    ): void;
    finish(): void;
    bytes(): Uint8Array;
  };
}
