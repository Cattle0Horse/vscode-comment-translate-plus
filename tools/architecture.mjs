import { readdir, readFile } from "node:fs/promises"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"

const root = resolve("src")
const runtimeDependencies = new Map()
const allDependencies = new Map()
const shellModules = new Set(["extension.ts", "host/application.ts", "host/controls.ts"])
const pureLayers = new Set(["model", "documents", "translation"])
const allowedImports = {
  model: ["model"],
  documents: ["model", "documents"],
  translation: ["model", "documents", "translation"],
  "host-adapter": ["model", "documents", "translation", "host-adapter"],
  features: ["model", "documents", "translation", "host-adapter", "features"],
  shell: ["model", "documents", "translation", "host-adapter", "features", "shell"]
}

function layerOf(name) {
  if (shellModules.has(name)) return "shell"
  const top = name.split("/", 1)[0]
  return top === "host" ? "host-adapter" : top
}

async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      await inspect(path)
      continue
    }
    if (!path.endsWith(".ts")) continue
    const name = relative(root, path).replaceAll("\\", "/")
    const layer = layerOf(name)
    const source = ts.createSourceFile(path, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true)
    const runtime = []
    const all = []
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
      if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue
      const specifier = node.moduleSpecifier.text
      if (pureLayers.has(layer) && specifier === "vscode") throw Error(`${name} must not depend on the VS Code host.`)
      if (!specifier.startsWith(".")) continue
      const target = relative(root, resolve(dirname(path), specifier)).replaceAll("\\", "/")
      if (target.startsWith("..")) {
        if (name === "translation/manifest.ts" && target === "../package.json") continue
        throw Error(`${name} must not import outside src/: ${specifier}`)
      }
      if (!target.endsWith(".ts")) continue
      const targetLayer = layerOf(target)
      if (!allowedImports[layer]?.includes(targetLayer)) throw Error(`${name} (${layer}) crosses its dependency boundary: ${target} (${targetLayer})`)
      let onlyTypes = false
      if (ts.isImportDeclaration(node)) {
        const bindings = node.importClause?.namedBindings
        onlyTypes = Boolean(node.importClause?.isTypeOnly || (bindings && ts.isNamedImports(bindings) && bindings.elements.every((item) => item.isTypeOnly)))
      } else {
        onlyTypes = Boolean(node.isTypeOnly)
      }
      all.push(target)
      if (!onlyTypes) runtime.push(target)
    }
    runtimeDependencies.set(name, runtime)
    allDependencies.set(name, all)
  }
}

function assertAcyclic(graph, label) {
  const visited = new Set()
  const active = []

  function visit(name) {
    if (active.includes(name)) throw Error(`${label} import cycle: ` + [...active.slice(active.indexOf(name)), name].join(" -> "))
    if (visited.has(name)) return
    active.push(name)
    for (const target of graph.get(name) ?? []) visit(target)
    active.pop()
    visited.add(name)
  }

  for (const name of graph.keys()) visit(name)
}

await inspect(root)
assertAcyclic(runtimeDependencies, "Runtime")
assertAcyclic(allDependencies, "Module")
console.log(`Architecture checked ${allDependencies.size} source modules: 6-layer boundaries, runtime and type-level imports.`)
