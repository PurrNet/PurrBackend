// Amounts between our prices and each store's. A catalog price is in the currency's own smallest unit (ISO 4217: 500 is
// 5.00 USD, 500 JPY, 0.500 KWD). A store may count differently (Steam takes hundredths of every currency), so what it
// is sent, and what it says was paid, is converted here: a price passed on as it is would charge a hundredth of it.

/** ISO 4217 decimals of the currencies that do not have two. */
const CURRENCY_DECIMALS: Readonly<Record<string, number>> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0,
  XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function currencyDecimals(currency: string): number {
  return Object.hasOwn(CURRENCY_DECIMALS, currency) ? CURRENCY_DECIMALS[currency] : 2;
}

/** Our price as a store that counts `decimals` for this currency takes it, or null when it has no exact amount there. */
export function toStoreAmount(price: number, currency: string, decimals: number): number | null {
  const shift = decimals - currencyDecimals(currency);
  const amount = shift >= 0 ? price * 10 ** shift : price / 10 ** -shift;
  return Number.isSafeInteger(amount) ? amount : null;
}

/** A store's amount in our unit, for the order's record: to the nearest one, since tax may leave a fraction. */
export function fromStoreAmount(amount: number, currency: string, decimals: number): number {
  const shift = currencyDecimals(currency) - decimals;
  return Math.round(shift >= 0 ? amount * 10 ** shift : amount / 10 ** -shift);
}
