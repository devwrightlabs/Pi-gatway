/** Human-readable item name for Activity / Ledger rows (never shows internal `checkout:<slug>` codes). */
export function humanItemTitle(entry: { itemTitle?: string | null; item_title?: string | null; product_ref?: string | null } | null | undefined): string {
  if (!entry) return 'Payment';
  const direct = entry.itemTitle || entry.item_title;
  if (direct && direct.trim()) return direct.trim();
  const ref = entry.product_ref;
  if (!ref) return 'Pi Payment';
  if (ref.startsWith('checkout:')) {
    const slug = ref.slice('checkout:'.length).replace(/[-_]+/g, ' ').trim();
    return slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : 'Checkout Payment';
  }
  return ref;
}
