import { plugin } from "bun"

// Bun transpiles TSX against the tsconfig `jsxImportSource`, but `solid-js/jsx-runtime` has no runtime
// exports because Solid's compiler normally replaces JSX. Tests run without that compiler, so compile
// JSX against Solid's hyperscript runtime instead.
const transpiler = new Bun.Transpiler({
  loader: "tsx",
  trimUnusedImports: true,
  tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "solid-js/h" } },
})

plugin({
  name: "solid-jsx-runtime",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      // Bun.Transpiler emits references to its JSX runtime helpers without the import line, so inject it.
      contents:
        `import { jsx as jsx_w77yafs4, jsxs as jsxs_eh6c78nj, Fragment as Fragment_8vg9x3sq } from "solid-js/h/jsx-runtime"\n` +
        transpiler.transformSync(await Bun.file(args.path).text()),
      loader: "js",
    }))
  },
})
