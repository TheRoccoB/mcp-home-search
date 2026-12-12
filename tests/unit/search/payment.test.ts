import { describe, expect, it } from 'vitest'
import { estimatePayment, monthlyPrincipalAndInterest } from '../../../src/search/index.js'

describe('estimatePayment', () => {
  it('computes a standard fixed-rate payment', () => {
    expect(Math.round(monthlyPrincipalAndInterest(320000, 6, 30))).toBe(1919)
    expect(monthlyPrincipalAndInterest(120000, 0, 10)).toBe(1000)
  })

  it('adds mortgage insurance below 20% down, and drops it when told to', () => {
    const low = estimatePayment({ price: 300000, interest_rate_percent: 7, down_payment_percent: 5 })
    expect(low.mortgage_insurance).toBe(Math.round((285000 * 0.005) / 12))
    expect(low.assumptions.join(' ')).toMatch(/Mortgage insurance/)
    const va = estimatePayment({ price: 300000, interest_rate_percent: 7, down_payment: 0, pmi_rate_percent: 0 })
    expect(va.mortgage_insurance).toBe(0)
    expect(va.loan_amount).toBe(300000)
  })

  it('uses given tax and insurance and lists no default for them', () => {
    const out = estimatePayment({
      price: 500000,
      interest_rate_percent: 6.5,
      down_payment: 100000,
      term_years: 15,
      property_tax_annual: 6000,
      insurance_annual: 1800,
      hoa_monthly: 250
    })
    expect(out.property_tax).toBe(500)
    expect(out.home_insurance).toBe(150)
    expect(out.hoa).toBe(250)
    expect(out.assumptions).toEqual([])
    expect(out.monthly_total).toBe(out.principal_and_interest + 500 + 150 + 250)
  })

  it('rejects contradictory input', () => {
    expect(() => estimatePayment({ price: 100000, interest_rate_percent: 5, down_payment: 10000, down_payment_percent: 10 })).toThrow(/not both/)
    expect(() => estimatePayment({ price: 100000, interest_rate_percent: 5, down_payment: 200000 })).toThrow(/more than the price/)
  })
})
