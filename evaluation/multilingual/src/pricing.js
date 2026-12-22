import { currency } from "./settings.js";

export const discountedPrice = (price, percent) => price * (1 - percent / 100);

export function formatMoney(price) {
  return new Intl.NumberFormat("en", { style: "currency", currency }).format(price);
}
