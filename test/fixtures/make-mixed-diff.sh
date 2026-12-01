#!/bin/sh
# Regenerates mixed.diff from a real git repo. The binary file is random, so
# its index line changes on every run; the tests don't depend on it.
set -e
OUT="$(cd "$(dirname "$0")" && pwd)/mixed.diff"
R=$(mktemp -d)
cd "$R"
git init -q -b main
git config user.email t@example.com
git config user.name t
mkdir -p src lib "docs dir"
cat > src/cart.js <<'EOF'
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
EOF
cat > lib/old_helpers.py <<'EOF'
def slugify(s):
    return s.lower().replace(" ", "-")
EOF
echo 'export const RETRIES = 3;' > src/config.js
printf 'hello' > "docs dir/notes.txt"
head -c 64 /dev/urandom > logo.png
git add -A
git commit -qm base

cat > src/cart.js <<'EOF'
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
EOF
cat > src/discounts.js <<'EOF'
export function applyDiscount(sum, coupon) {
  if (!coupon.active) return sum;
  if (coupon.percent > 100) {
    throw new Error('bad coupon');
  }
  return Math.round(sum * (100 - coupon.percent)) / 100;
}
EOF
cat > lib/users.py <<'EOF'
def find_user(db, user_id):
    if user_id is None:
        return None
    row = db.get(user_id)
    return row
EOF
git rm -q lib/old_helpers.py
git mv src/config.js src/settings.js
printf 'hello world' > "docs dir/notes.txt"
head -c 64 /dev/urandom > logo.png
echo '{"lockfileVersion":3,"packages":{"":{"name":"x"}}}' > package-lock.json
git add -A
git diff --cached --no-color --no-ext-diff --no-textconv --find-renames -U3 > "$OUT"
echo "wrote $OUT"
