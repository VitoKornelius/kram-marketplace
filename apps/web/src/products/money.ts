// Decimal strings stay exact all the way to the API, including values beyond Number.MAX_SAFE_INTEGER.
export function parseMoney(input: string): string {
  const value = input.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error("Вкажіть суму у гривнях: ціле число або до двох цифр після коми.");
  const [whole, fraction = ""] = value.split(".");
  const minor = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (minor > 9223372036854775807n) throw new Error("Сума перевищує допустиму межу.");
  return minor.toString();
}
export function moneyInput(minor: string): string {
  const value = BigInt(minor); return `${value / 100n},${(value % 100n).toString().padStart(2, "0")}`;
}
export function formatMoney(minor: string): string {
  const [whole, fraction] = moneyInput(minor).split(",");
  return `${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, " ")},${fraction} грн`;
}
