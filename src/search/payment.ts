// estimate_payment: monthly cost of buying a home. Pure arithmetic, no data lookups. Anything the
// caller leaves out gets a stated default, and every default is listed in `assumptions`.
import { z } from 'zod'

export const DEFAULT_DOWN_PAYMENT_PERCENT = 20
export const DEFAULT_TERM_YEARS = 30
/** Rough US average effective property-tax rate, percent of price per year. */
export const DEFAULT_PROPERTY_TAX_RATE_PERCENT = 1.1
/** Rough home-insurance cost, percent of price per year. */
export const DEFAULT_INSURANCE_RATE_PERCENT = 0.5
/** Rough private mortgage insurance, percent of the loan per year, when less than 20% is put down. */
export const DEFAULT_PMI_RATE_PERCENT = 0.5

export const EstimatePaymentInputSchema = z.object({
  price: z.number().positive().max(100_000_000).describe('Purchase price in US dollars.'),
  interest_rate_percent: z.number().min(0).max(25)
    .describe('Yearly mortgage interest rate in percent, e.g. 6.5. Use the rate the user gave; if they gave none, ask or say which example rate you used.'),
  down_payment: z.number().min(0).optional().describe('Down payment in US dollars. Give this or down_payment_percent, not both.'),
  down_payment_percent: z.number().min(0).max(100).optional()
    .describe(`Down payment as a percent of the price. Defaults to ${DEFAULT_DOWN_PAYMENT_PERCENT}.`),
  term_years: z.number().int().min(1).max(40).optional().describe(`Loan length in years. Defaults to ${DEFAULT_TERM_YEARS}.`),
  hoa_monthly: z.number().min(0).optional().describe('Monthly HOA fee in US dollars (search results give it as hoa_fee). Defaults to 0.'),
  property_tax_annual: z.number().min(0).optional().describe('Yearly property tax in US dollars, when known.'),
  property_tax_rate_percent: z.number().min(0).max(10).optional()
    .describe(`Yearly property tax as a percent of the price, used when property_tax_annual is not given. Defaults to ${DEFAULT_PROPERTY_TAX_RATE_PERCENT} (a rough US average).`),
  insurance_annual: z.number().min(0).optional()
    .describe(`Yearly home insurance in US dollars. Defaults to ${DEFAULT_INSURANCE_RATE_PERCENT}% of the price.`),
  pmi_rate_percent: z.number().min(0).max(5).optional()
    .describe(`Yearly mortgage insurance as a percent of the loan. Defaults to ${DEFAULT_PMI_RATE_PERCENT} when less than 20% is put down, else 0. Use 0 for loans without it (such as VA loans).`)
}).strict().superRefine((input, ctx) => {
  if (input.down_payment !== undefined && input.down_payment_percent !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['down_payment'], message: 'Give down_payment or down_payment_percent, not both.' })
  }
  if (input.down_payment !== undefined && input.down_payment > input.price) {
    ctx.addIssue({ code: 'custom', path: ['down_payment'], message: 'down_payment cannot be more than the price.' })
  }
  if (input.property_tax_annual !== undefined && input.property_tax_rate_percent !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['property_tax_annual'], message: 'Give property_tax_annual or property_tax_rate_percent, not both.' })
  }
})
export type EstimatePaymentInput = z.input<typeof EstimatePaymentInputSchema>

export const EstimatePaymentOutputSchema = z.object({
  monthly_total: z.number().describe('Everything below added up, US dollars a month.'),
  principal_and_interest: z.number(),
  property_tax: z.number(),
  home_insurance: z.number(),
  hoa: z.number(),
  mortgage_insurance: z.number(),
  price: z.number(),
  down_payment: z.number(),
  down_payment_percent: z.number(),
  loan_amount: z.number(),
  interest_rate_percent: z.number(),
  term_years: z.number(),
  total_interest: z.number().describe('Interest paid over the whole loan if it runs to term.'),
  assumptions: z.array(z.string()).describe('Defaults this estimate used. Mention them to the user.')
})
export type EstimatePaymentOutput = z.output<typeof EstimatePaymentOutputSchema>

const dollars = (n: number) => Math.round(n)
const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`

/** Monthly principal and interest for a fixed-rate loan. */
export function monthlyPrincipalAndInterest(loan: number, ratePercent: number, years: number): number {
  const n = years * 12
  const r = ratePercent / 100 / 12
  if (loan <= 0) return 0
  if (r === 0) return loan / n
  return (loan * r) / (1 - (1 + r) ** -n)
}

export function estimatePayment(input: EstimatePaymentInput): EstimatePaymentOutput {
  const a = EstimatePaymentInputSchema.parse(input)
  const assumptions: string[] = []
  const termYears = a.term_years ?? DEFAULT_TERM_YEARS
  if (a.term_years === undefined) assumptions.push(`${DEFAULT_TERM_YEARS}-year fixed-rate loan.`)

  let down: number
  if (a.down_payment !== undefined) {
    down = a.down_payment
  } else {
    const pct = a.down_payment_percent ?? DEFAULT_DOWN_PAYMENT_PERCENT
    if (a.down_payment_percent === undefined) assumptions.push(`${DEFAULT_DOWN_PAYMENT_PERCENT}% down payment.`)
    down = (a.price * pct) / 100
  }
  const downPercent = (down / a.price) * 100
  const loan = a.price - down

  const pi = monthlyPrincipalAndInterest(loan, a.interest_rate_percent, termYears)

  let taxYear: number
  if (a.property_tax_annual !== undefined) {
    taxYear = a.property_tax_annual
  } else {
    const rate = a.property_tax_rate_percent ?? DEFAULT_PROPERTY_TAX_RATE_PERCENT
    if (a.property_tax_rate_percent === undefined) {
      assumptions.push(`Property tax of ${DEFAULT_PROPERTY_TAX_RATE_PERCENT}% of the price a year, a rough US average; local rates vary widely.`)
    }
    taxYear = (a.price * rate) / 100
  }

  const insuranceYear = a.insurance_annual ?? (a.price * DEFAULT_INSURANCE_RATE_PERCENT) / 100
  if (a.insurance_annual === undefined) {
    assumptions.push(`Home insurance of ${money(insuranceYear)} a year (${DEFAULT_INSURANCE_RATE_PERCENT}% of the price).`)
  }

  let pmiRate = a.pmi_rate_percent
  if (pmiRate === undefined) {
    pmiRate = downPercent < 20 && loan > 0 ? DEFAULT_PMI_RATE_PERCENT : 0
    if (pmiRate > 0) assumptions.push(`Mortgage insurance of ${DEFAULT_PMI_RATE_PERCENT}% of the loan a year, because less than 20% is put down.`)
  }
  const pmi = (loan * pmiRate) / 100 / 12
  const hoa = a.hoa_monthly ?? 0
  if (a.hoa_monthly === undefined) assumptions.push('No HOA fee.')

  const parts = {
    principal_and_interest: dollars(pi),
    property_tax: dollars(taxYear / 12),
    home_insurance: dollars(insuranceYear / 12),
    hoa: dollars(hoa),
    mortgage_insurance: dollars(pmi)
  }
  return {
    // The sum of the rounded parts, so the breakdown always adds up to the total shown.
    monthly_total: Object.values(parts).reduce((a, b) => a + b, 0),
    ...parts,
    price: dollars(a.price),
    down_payment: dollars(down),
    down_payment_percent: Math.round(downPercent * 10) / 10,
    loan_amount: dollars(loan),
    interest_rate_percent: a.interest_rate_percent,
    term_years: termYears,
    total_interest: dollars(Math.max(0, pi * termYears * 12 - loan)),
    assumptions
  }
}
