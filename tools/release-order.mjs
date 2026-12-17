// Publish adapters after both their direct dependencies and Stack peers.
export function releaseOrder(manifests) {
  const packages = new Map(manifests.map((pkg) => [pkg.name, pkg]));
  const ordered = new Set();
  const active = new Set();
  function visit(name) {
    if (ordered.has(name)) return;
    if (active.has(name)) throw new Error("Circular package dependency: " + name);
    const pkg = packages.get(name);
    if (!pkg) throw new Error("Missing release dependency: " + name);
    active.add(name);
    const dependencies = {
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    };
    for (const dep of Object.keys(dependencies)) {
      if (dep.startsWith("@makerkit/")) visit(dep);
    }
    active.delete(name);
    ordered.add(name);
  }
  for (const name of packages.keys()) visit(name);
  return [...ordered];
}
