const cxx = (name) => /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|inc)$/u.test(name);
export function clangdAuthoredDomain({ selected, config, snapshot }) {
  if (!Array.isArray(selected) || new Set(selected).size !== selected.length)
    throw Error("clangd source selection must be a distinct file inventory");
  const selectedSet = new Set(selected),
    declared = config.ranges;
  if (declared !== undefined) {
    if (!declared || typeof declared !== "object" || Array.isArray(declared))
      throw Error("clangd authored ranges must be a file map");
    for (const name of Object.keys(declared))
      if (!cxx(name) || !selectedSet.has(name) || !snapshot.files[name])
        throw Error("clangd authored range is not a selected frozen C/C++ file: " + name);
  }
  const seeds = selected
    .filter((name) => cxx(name) && (declared === undefined || Object.hasOwn(declared, name)))
    .sort();
  for (const name of seeds)
    if (!snapshot.files[name]) throw Error("clangd authored source is not frozen: " + name);
  if (!seeds.length) throw Error("clangd has no document seed files");
  const reader = config.options?.readerFeatures,
    files = reader && reader !== true ? reader.files : undefined;
  if (files !== undefined) {
    if (!Array.isArray(files) || !files.length || new Set(files).size !== files.length)
      throw Error("clangd reader must select distinct authored files");
    const seedSet = new Set(seeds);
    for (const name of files)
      if (!seedSet.has(name)) throw Error("clangd reader file has no full position query domain: " + name);
  }
  return {
    seeds,
    readerFiles: reader ? (files ?? seeds) : [],
    uncoveredReaderFiles:
      reader && files ? seeds.filter((name) => !files.includes(name)) : reader ? [] : seeds,
  };
}
