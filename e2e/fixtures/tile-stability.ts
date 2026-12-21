import type { Page } from "@playwright/test";

interface Frame {
  at: number;
  box: [number, number, number, number] | null;
  tileClass: string | null;
  pulseClass: string | null;
  animations: string[];
}

type Sampled = Window & { __tileFrames?: Frame[] };

/**
 * Starts a per-frame record of an element's box, its tile's classes, the connection pulse and
 * the running animations. It keeps only the last 90 frames and never reads page text.
 */
export async function sampleTileStability(page: Page, selector: string) {
  await page.evaluate(selector => {
    const win = window as Sampled;
    if (win.__tileFrames) return;
    const frames: Frame[] = (win.__tileFrames = []);
    const tick = () => {
      const el = document.querySelector(selector);
      const rect = el?.getBoundingClientRect();
      frames.push({
        at: Math.round(performance.now()),
        box: rect ? [rect.x, rect.y, rect.width, rect.height].map(n => Math.round(n * 100) / 100) as Frame["box"] : null,
        tileClass: el?.closest(".tile")?.className ?? null,
        pulseClass: document.querySelector(".pulse")?.className ?? null,
        animations: document.getAnimations().filter(a => a.playState === "running").map(a => {
          const effect = a.effect as KeyframeEffect | null;
          const target = effect?.target as Element | null;
          const name = (a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? "script";
          return `${target?.tagName.toLowerCase() ?? "?"}.${String(target?.className ?? "").split(" ")[0]}:${name}`;
        }),
      });
      if (frames.length > 90) frames.shift();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, selector);
}

export async function readTileStability(page: Page) {
  return page.evaluate(() => (window as Sampled).__tileFrames ?? null);
}
