/**
 * Plan the changeset a Dependabot pull request needs. Used by
 * `.github/workflows/dependabot-changeset.yml`; reads the pull request through
 * the GitHub API only, so no pull request code is checked out or run.
 */

// Fields a consumer installs. A bump anywhere else (devDependencies) releases nothing.
const RELEASED_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];

/** Changeset text for the public packages' manifests before and after the update. */
export function changesetFor(manifests) {
  const packages = new Set();
  const updates = new Set();
  for (const { before, after } of manifests) {
    for (const field of RELEASED_FIELDS) {
      for (const [dependency, range] of Object.entries(after[field] ?? {})) {
        if (before[field]?.[dependency] === range) continue;
        packages.add(after.name);
        updates.add(`\`${dependency}\` to ${range}`);
      }
    }
  }
  if (packages.size === 0) return "---\n---\n";
  const bumps = [...packages].sort().map((name) => `"${name}": patch\n`);
  return `---\n${bumps.join("")}---\n\nUpdate runtime dependencies: ${[...updates].sort().join(", ")}.\n`;
}

/** The changeset file to add, or null when the pull request needs none or already has one. */
export async function planChangeset({ github, owner, repo, pull }) {
  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${pull.base.sha}...${pull.head.sha}`,
  });
  const files = comparison.files ?? [];
  if (files.some(({ filename, status }) => status === "added" && /^\.changeset\/[^/]+\.md$/.test(filename))) return null;

  async function readManifest(path, ref) {
    const { data } = await github.rest.repos.getContent({ owner, repo, path, ref, mediaType: { format: "raw" } });
    return JSON.parse(data);
  }

  const manifests = [];
  for (const { filename, status } of files) {
    if (status !== "modified" || !/^packages\/[^/]+\/package\.json$/.test(filename)) continue;
    const after = await readManifest(filename, pull.head.sha);
    if (after.private) continue;
    // The merge base, so dependency changes that landed on main meanwhile are not counted.
    manifests.push({ before: await readManifest(filename, comparison.merge_base_commit.sha), after });
  }
  if (manifests.length === 0) return null;
  return { path: `.changeset/dependabot-${pull.number}.md`, content: changesetFor(manifests) };
}
