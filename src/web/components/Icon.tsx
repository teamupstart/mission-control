import type { LucideIcon } from "lucide-react";

/**
 * The one way the dashboard draws a chrome icon: a `lucide-react` stroke glyph at one of four
 * sizes, always decorative.
 *
 * Icons replace the Unicode dingbats the chrome used to print (`⌕ ☰ ⚙ ✕`), which varied in
 * optical size and stroke weight from font to font. Every icon here shares one stroke width and
 * one size scale, so a row of them reads as a set. Pass the glyph itself (`icon={Search}`), never
 * a name string, so the bundler keeps only the icons the dashboard uses.
 *
 * Always `aria-hidden`: an icon never carries meaning on its own. The control it sits in keeps
 * its accessible name - its visible label, or an `aria-label` on an icon-only button - so
 * replacing a glyph with an icon never changes what a screen reader or a Playwright role
 * locator finds.
 */
export const ICON_SIZES = { xs: 10, sm: 12, md: 14, lg: 16 } as const;
export type IconSize = keyof typeof ICON_SIZES;

export interface IconProps {
  icon: LucideIcon;
  size?: IconSize;
  strokeWidth?: number;
  className?: string;
}

export function Icon({ icon: Glyph, size = "md", strokeWidth = 1.75, className }: IconProps) {
  return <Glyph size={ICON_SIZES[size]} strokeWidth={strokeWidth} aria-hidden="true" className={className} />;
}
