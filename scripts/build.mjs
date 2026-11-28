// Transpile src/*.ts to lib/*.js with no bundling and no type checking.
// Type checking runs separately (see README, "Development").
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src')
const out = join(root, 'lib')
mkdirSync(out, { recursive: true })
for (const file of readdirSync(src).filter(name => name.endsWith('.ts'))) {
  const input = readFileSync(join(src, file), 'utf8')
  const { outputText } = ts.transpileModule(input, {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: false,
      rewriteRelativeImportExtensions: true,
    },
  })
  writeFileSync(join(out, file.replace(/\.ts$/, '.js')), outputText)
  console.log(`lib/${file.replace(/\.ts$/, '.js')}`)
}
