// The conflicted paths in `git ls-files -z --unmerged` output: one record per stage, so a
// path appears up to three times ("<mode> <oid> <stage>\t<path>").
function parseUnmergedPaths(text) {
  const paths = new Set();
  for (const rec of String(text).split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab > 0) paths.add(rec.slice(tab + 1));
  }
  return [...paths];
}

module.exports = { parseUnmergedPaths };
