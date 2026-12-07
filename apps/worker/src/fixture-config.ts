import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expectedFieldsSchema, fixtureManifestSchema } from '@lomi/contracts'

/** Load and validate the document-type catalog used to build extraction prompts. */
export async function loadExpectedFields(directory: string) {
  return expectedFieldsSchema.parse(JSON.parse(await readFile(join(directory, 'expected-fields.json'), 'utf8')))
}

/** Check the manifest shape so callers can read fixture IDs, version numbers, and PDF filenames. */
export async function loadFixtureManifest(directory: string) {
  return fixtureManifestSchema.parse(JSON.parse(await readFile(join(directory, 'documents.json'), 'utf8')))
}
