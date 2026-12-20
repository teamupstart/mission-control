import type { Locator } from "@playwright/test";

/** Every skin the dashboard ships, light and dark. `default` is the stylesheet's own `:root`. */
export const SKINS = ["default", "daylight", "paper", "blueprint", "neon-dusk", "orca-dark", "orca-light"] as const;

/**
 * WCAG contrast of an element's text against the backgrounds behind it, composited from the first
 * opaque one up to the element so a translucent tint counts.
 */
export async function textContrast(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const parse = (value: string): [number, number, number, number] => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255];
    };
    const luminance = ([r, g, b]: [number, number, number, number]): number => {
      const channel = (c: number): number => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const layers: [number, number, number, number][] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const bg = parse(getComputedStyle(node).backgroundColor);
      if (bg[3] > 0) layers.unshift(bg);
      if (bg[3] >= 1) break;
    }
    let base: [number, number, number, number] = layers.length && layers[0]![3] >= 1 ? layers.shift()! : [255, 255, 255, 1];
    for (const [r, g, b, a] of layers) {
      base = [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a), 1];
    }
    const fg = parse(getComputedStyle(element).color);
    const blended: [number, number, number, number] = [
      fg[0] * fg[3] + base[0] * (1 - fg[3]), fg[1] * fg[3] + base[1] * (1 - fg[3]), fg[2] * fg[3] + base[2] * (1 - fg[3]), 1,
    ];
    const [hi, lo] = [luminance(blended), luminance(base)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  });
}
