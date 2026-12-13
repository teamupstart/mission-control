export function slug(heading: string): string;
export function anchors(markdown: string): Set<string>;
export interface MarkdownSection {
  anchor: string;
  level: number;
  title: string;
  text: string;
  ownText: string;
}
export function markdownSections(markdown: string): MarkdownSection[];
