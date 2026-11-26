import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { loadEnvFile } from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { extractPdfFields } from '../apps/worker/src/extract.js'
import { loadExpectedFields, loadFixtureManifest } from '../apps/worker/src/fixture-config.js'
import { createExtractionProvider, readProviderConfiguration, redactProviderKeys } from '../apps/worker/src/provider.js'

async function main() {
  try {
    loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not load .env', { cause: err })
  }

  let args
  try {
    args = parseArgs({ allowPositionals: true, options: { fixture: { type: 'string' } } })
  } catch {
    throw new Error('Usage: pnpm smoke:llm <anthropic|openai|gemini> [--fixture <manifest id or PDF filename>]')
  }
  const [selected] = args.positionals
  if (args.positionals.length !== 1) {
    throw new Error('Usage: pnpm smoke:llm <anthropic|openai|gemini> [--fixture <manifest id or PDF filename>]')
  }
  const config = readProviderConfiguration({ ...process.env, LLM_PROVIDER: selected })
  if ('error' in config) throw new Error(config.error)

  const directory = fileURLToPath(new URL('../fixtures/', import.meta.url))
  const [manifest, expectedFields] = await Promise.all([loadFixtureManifest(directory), loadExpectedFields(directory)])
  const requestedFixture = args.values.fixture ?? 'doc-invoice-001'
  const fixture = manifest.flatMap((document) => document.versions.map((version) => ({ ...version, document })))
    .find(({ document, version, file }) =>
      (document.id === requestedFixture && version === 1) || file === requestedFixture || basename(file) === requestedFixture)
  if (!fixture) throw new Error('Unknown fixture. Pass a manifest document ID or a fixture PDF filename.')

  const pdf = await readFile(join(directory, fixture.file))
  const provider = createExtractionProvider(config)
  const { values } = await extractPdfFields(pdf, fixture.document.type, expectedFields[fixture.document.type], provider, {
    prompt: null,
    rawResponse: null,
  })
  const gaps = values.filter(({ gapReason }) => gapReason !== null).length
  write(JSON.stringify({
    provider: provider.provider,
    model: provider.model,
    fixture: fixture.file,
    extracted: values.length - gaps,
    gaps,
    fields: values,
  }, null, 2))
}

function write(message: string, stream = process.stdout) {
  stream.write(redactProviderKeys(message, process.env) + '\n')
}

void main().catch((err: unknown) => {
  write(err instanceof Error ? err.message : 'LLM smoke check failed', process.stderr)
  process.exitCode = 1
})
