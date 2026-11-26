import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expectedFieldsSchema, fixtureManifestSchema } from '@lomi/contracts'

export async function loadExpectedFields(directory: string) {
  return expectedFieldsSchema.parse(JSON.parse(await readFile(join(directory, 'expected-fields.json'), 'utf8')))
}

export async function loadFixtureManifest(directory: string) {
  return fixtureManifestSchema.parse(JSON.parse(await readFile(join(directory, 'documents.json'), 'utf8')))
}
