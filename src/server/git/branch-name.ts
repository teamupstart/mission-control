/** Validate a literal branch name without Git's previous-checkout expansion. */
export function isGitBranchName(branch: string): boolean {
  return !!branch && branch !== "HEAD" && !branch.startsWith("-") && !branch.endsWith(".")
    && !branch.includes("..") && !branch.includes("@{") && !/[~^:?*[\\]/.test(branch)
    && ![...branch].some(ch => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f)
    && branch.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}
