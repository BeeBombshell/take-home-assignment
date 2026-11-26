import { readFile } from 'node:fs/promises'
import { expectedFieldsSchema } from '@lomi/contracts'
import type { ExtractionProvider } from '../src/provider.js'

const fixtureDirectory = new URL('../../../fixtures/', import.meta.url)

export function readPdf(file: string) {
  return readFile(new URL(`documents/${file}`, fixtureDirectory))
}

export async function readExpectedFields() {
  return expectedFieldsSchema.parse(JSON.parse(await readFile(new URL('expected-fields.json', fixtureDirectory), 'utf8')))
}

function present(field: string, value: string, quote: string) {
  return { field_key: field, value, evidence_quote: quote, reason_if_missing: null }
}

export const invoiceFields = [
  present('invoice_number', 'INV-2025-0847', 'Invoice Number: INV-2025-0847'),
  present('issue_date', '2025-09-14', 'Issue Date: 2025-09-14'),
  present('due_date', '2025-10-14', 'Due Date: 2025-10-14'),
  present('vendor_name', 'MERIDIAN OFFICE SUPPLIES LLC', 'MERIDIAN OFFICE SUPPLIES LLC'),
  present('total_amount', '$5,230.29', 'Total Due: $5,230.29'),
]

const revisedInvoiceFields = [
  ...invoiceFields.filter(({ field_key: field }) => field !== 'due_date' && field !== 'total_amount'),
  present('due_date', '2025-11-13', 'Due Date: 2025-11-13'),
  present('total_amount', '$6,126.45', 'Total Due: $6,126.45'),
]

const leaseFields = [
  present('tenant_name', 'Dana Okafor', 'Residential LP ("Landlord") and Dana Okafor ("Tenant").'),
  present('monthly_rent', '$2,350.00', '3. RENT. Tenant shall pay Landlord monthly rent of $2,350.00, due on'),
  present('security_deposit', '$3,525.00', 'deposit with Landlord the sum of $3,525.00 as a security deposit,'),
  present('lease_start', 'March 1, 2025', 'months, commencing on March 1, 2025 and ending on February 28, 2027,'),
  present('term_months', 'twenty-four (24)', '2. TERM. The initial term of this Lease shall be twenty-four (24)\nmonths, commencing on March 1, 2025 and ending on February 28, 2027,'),
]

const marketFields = [
  present('report_quarter', 'Q3 2025', 'Reporting Period: Q3 2025'),
  present('market_area', 'Eastport-Harborview Submarket', 'Market Area: Eastport-Harborview Submarket'),
  present('vacancy_rate', '4.2%', 'third quarter. The overall vacancy rate declined to 4.2%, down from'),
  present('average_rent_1br', '$1,985', 'Average asking rent for a one-bedroom unit reached $1,985 per month,'),
  present('year_over_year_rent_growth', '3.8%', 'a year-over-year increase of 3.8%. Two-bedroom units averaged $2,540'),
  { field_key: 'median_household_income', value: null, evidence_quote: null, reason_if_missing: 'The report does not state median household income.' },
]

export const fixtureCases = [
  { type: 'invoice', file: 'invoice-001.pdf', fields: invoiceFields, missingKeys: [] },
  { type: 'invoice', file: 'invoice-001.v2.pdf', fields: revisedInvoiceFields, missingKeys: [] },
  { type: 'lease', file: 'lease-excerpt-001.pdf', fields: leaseFields, missingKeys: [] },
  { type: 'market_report', file: 'market-report-excerpt-001.pdf', fields: marketFields, missingKeys: ['median_household_income'] },
]

export function fakeProvider(fields: readonly unknown[]): ExtractionProvider {
  return {
    provider: 'fake', model: 'fake', temperature: null,
    async extract() {
      const value = { fields }
      return { output: { kind: 'object', value }, rawResponse: JSON.stringify(value) }
    },
  }
}
