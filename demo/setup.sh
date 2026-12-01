#!/bin/sh
# Builds a throwaway repo for the README demo / demo.tape and prints its path.
# Usage: cd "$(sh demo/setup.sh)"
set -e
POPQUIZ="$(cd "$(dirname "$0")/.." && pwd)/bin/popquiz-ai.js"
R=$(mktemp -d "${TMPDIR:-/tmp}/popquiz-demo.XXXXXX")
cd "$R"
git init -q -b main
git config user.name demo
git config user.email demo@example.com
mkdir -p src node_modules/.bin
ln -s "$POPQUIZ" node_modules/.bin/popquiz-ai
echo 'node_modules/' > .gitignore
cat > src/cart.js <<'JS'
import { getPrice } from './prices.js';

export function addItem(cart, item) {
  cart.items.push(item);
  return cart;
}

export function total(cart) {
  let sum = 0;
  for (const item of cart.items) {
    sum += getPrice(item.sku) * item.qty;
  }
  return sum;
}
JS
git add -A
git commit -qm "cart"
# The change an agent "wrote":
cat > src/cart.js <<'JS'
import { getPrice } from './prices.js';
import { applyDiscount } from './discounts.js';

export function addItem(cart, item) {
  if (item == null) {
    return cart;
  }
  const existing = cart.items.find((i) => i.sku === item.sku);
  if (existing) {
    existing.qty += item.qty;
  } else {
    cart.items.push(item);
  }
  return cart;
}

export function total(cart, coupon) {
  let sum = 0;
  for (const item of cart.items) {
    sum += getPrice(item.sku) * item.qty;
  }
  return coupon ? applyDiscount(sum, coupon) : sum;
}
JS
git add src/cart.js
echo "$R"
