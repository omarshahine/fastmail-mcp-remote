/** npm reports package metadata as an array, an object, or a package-keyed map. */
export function packFilename(output) {
  const result = JSON.parse(output);
  const packages = Array.isArray(result) ? result
    : result?.filename ? [result]
    : Object.values(result ?? {}).flat();
  const filename = packages.length === 1 ? packages[0]?.filename : undefined;
  if (typeof filename !== "string" || !/^[^/\\]+\.tgz$/.test(filename)) {
    throw new Error(`npm pack did not report one tarball filename (keys: ${Object.keys(result ?? {}).join(", ")})`);
  }
  return filename;
}
