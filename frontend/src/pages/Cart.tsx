import React, {
  useEffect,
  useState,
  useMemo,
  useCallback,
  useRef,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, RefreshCw, Truck, X } from 'lucide-react';
import { useShop, Product } from '../hooks/useShop';
import CartTotal from '../components/CartTotal';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import PriceDisplay from '../components/ui/PriceDisplay';
import QuantitySelector from '../components/ui/QuantitySelector';
import Card from '../components/ui/Card';
import Skeleton from '../components/ui/Skeleton';
import EmptyState from '../components/ui/EmptyState';
import Input from '../components/ui/Input';

// ---------------------------------------------------------------------------
// Coupon validation — TEMPORARY demo logic.
// TODO: Replace `validateCoupon` with a real API call to /api/coupon/validate
//       when the backend endpoint is implemented.
//       Expected signature: async (code: string) => { valid: boolean; discountPct: number }
// ---------------------------------------------------------------------------
interface CouponResult {
  valid: boolean;
  discountPct: number;   // percentage, 0–100
  message: string;
}

function validateCoupon(code: string): CouponResult {
  const normalized = code.trim().toUpperCase();
  if (normalized === 'SAVE10') {
    return { valid: true, discountPct: 10, message: 'Coupon "SAVE10" applied — 10% off!' };
  }
  if (normalized === 'FREESHIP') {
    return { valid: false, discountPct: 0, message: 'Free shipping coupons are not supported yet.' };
  }
  return { valid: false, discountPct: 0, message: 'Invalid coupon code. Please try again.' };
}
// ---------------------------------------------------------------------------

interface CartLineItem {
  _id: string;
  size: string;
  quantity: number;
}

export default function Cart() {
  const navigate = useNavigate();
  const {
    cartItems,
    cartReady,
    productsLoaded,
    productsById,
    missingProductIds,
    productErrors,
    fetchProductsByIds,
    retryProductsByIds,
    currency,
    delivery_fee,
    updateQuantity,
    getCartAmount,
  } = useShop();

  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);

  // Coupon local state
  const [couponInput, setCouponInput] = useState('');
  const [couponDiscount, setCouponDiscount] = useState(0);   // absolute ₹ amount
  const [couponStatus, setCouponStatus] = useState<'idle' | 'valid' | 'invalid'>('idle');
  const [couponMessage, setCouponMessage] = useState('');

  // aria-live announcement ref
  const liveRef = useRef<HTMLDivElement>(null);

  // Derive ordered cart line items from raw cartItems map
  const cartData = useMemo(() => {
    const lines: CartLineItem[] = [];
    for (const itemId in cartItems) {
      for (const size in cartItems[itemId]) {
        if (cartItems[itemId][size] > 0) {
          lines.push({ _id: itemId, size, quantity: cartItems[itemId][size] });
        }
      }
    }
    return lines;
  }, [cartItems]);

  const cartIdsKey = useMemo(
    () => [...new Set(cartData.map((line) => line._id))].sort().join(','),
    [cartData],
  );

  // Hydrate any cart product IDs missing from the initial product list.
  // Keyed on cartIdsKey (not productErrors) so temporary failures do not loop.
  useEffect(() => {
    if (!productsLoaded || !cartReady) {
      setLoading(true);
      return;
    }

    const ids = cartIdsKey ? cartIdsKey.split(',') : [];
    const missingIds = ids.filter((id) => !productsById[id] && !missingProductIds[id]);
    if (missingIds.length === 0) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    fetchProductsByIds(missingIds).finally(() => {
      if (!cancelled) setLoading(false);
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartIdsKey, productsLoaded, cartReady, fetchProductsByIds]);

  const uniqueCartIds = useMemo(
    () => (cartIdsKey ? cartIdsKey.split(',') : []),
    [cartIdsKey],
  );
  const notFoundIds = useMemo(
    () => uniqueCartIds.filter((id) => !productsById[id] && Boolean(missingProductIds[id])),
    [uniqueCartIds, productsById, missingProductIds],
  );
  const temporaryErrorIds = useMemo(
    () =>
      uniqueCartIds.filter(
        (id) => !productsById[id] && !missingProductIds[id] && Boolean(productErrors[id]),
      ),
    [uniqueCartIds, productsById, missingProductIds, productErrors],
  );
  const hasTemporaryError = temporaryErrorIds.length > 0;
  const hasNotFoundItem = notFoundIds.length > 0;
  const hasIncompleteItems =
    !productsLoaded ||
    !cartReady ||
    hasTemporaryError ||
    hasNotFoundItem ||
    uniqueCartIds.some((id) => !productsById[id]);
  const isCartEmpty = cartData.length === 0;
  const canCheckout = !isCartEmpty && !hasIncompleteItems;

  const handleRetryMissing = useCallback(async () => {
    if (temporaryErrorIds.length === 0) return;
    setRetrying(true);
    try {
      await retryProductsByIds(temporaryErrorIds);
    } finally {
      setRetrying(false);
    }
  }, [retryProductsByIds, temporaryErrorIds]);

  // Memoised subtotal so order summary updates without re-renders in siblings
  const subtotal = useMemo(() => getCartAmount(), [getCartAmount]);
  const grandTotal = useMemo(() => {
    const shipping = subtotal === 0 ? 0 : delivery_fee;
    return subtotal + shipping - couponDiscount;
  }, [subtotal, delivery_fee, couponDiscount]);

  // ---------------------------------------------------------------------------
  // Quantity change handler — announces total update to screen readers
  // ---------------------------------------------------------------------------
  const handleQuantityChange = useCallback(
    async (itemId: string, size: string, newQty: number) => {
      await updateQuantity(itemId, size, newQty);
      if (liveRef.current) {
        liveRef.current.textContent = `Quantity updated. New total: ${currency}${grandTotal.toFixed(2)}`;
      }
    },
    [updateQuantity, currency, grandTotal],
  );

  // ---------------------------------------------------------------------------
  // Remove handler — focuses next sibling item or empty state after deletion
  // ---------------------------------------------------------------------------
  const handleRemove = useCallback(
    async (itemId: string, size: string, productName: string) => {
      await updateQuantity(itemId, size, 0);
      if (liveRef.current) {
        liveRef.current.textContent = `${productName} removed from your cart.`;
      }
    },
    [updateQuantity],
  );

  // ---------------------------------------------------------------------------
  // Coupon application
  // ---------------------------------------------------------------------------
  const handleApplyCoupon = useCallback(() => {
    const result = validateCoupon(couponInput);
    setCouponStatus(result.valid ? 'valid' : 'invalid');
    setCouponMessage(result.message);
    if (result.valid) {
      const discountAmount = (subtotal * result.discountPct) / 100;
      setCouponDiscount(discountAmount);
    } else {
      setCouponDiscount(0);
    }
    if (liveRef.current) {
      liveRef.current.textContent = result.message;
    }
  }, [couponInput, subtotal]);

  // ---------------------------------------------------------------------------
  // Loading skeleton — preserves CLS = 0
  // ---------------------------------------------------------------------------
  if (loading) {
    return (
      <div className="py-10 flex flex-col gap-8">
        <div className="flex flex-col gap-2">
          <Skeleton variant="text" className="h-8 w-48" />
          <Skeleton variant="text" className="h-4 w-24" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-12 gap-8">
          <div className="md:col-span-7 flex flex-col gap-4">
            {[1, 2, 3].map((i) => (
              <div key={i} className="flex gap-4 items-start border border-base-ink/10 p-4 rounded-md">
                <Skeleton variant="rect" className="h-20 w-20 shrink-0 rounded-sm" />
                <div className="flex flex-col gap-2 flex-1">
                  <Skeleton variant="text" className="h-4 w-3/4" />
                  <Skeleton variant="text" className="h-3 w-1/3" />
                  <Skeleton variant="text" className="h-6 w-1/4" />
                </div>
              </div>
            ))}
          </div>
          <div className="md:col-span-5">
            <Skeleton variant="rect" className="h-72 w-full rounded-md" />
          </div>
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Empty cart state
  // ---------------------------------------------------------------------------
  if (cartData.length === 0) {
    return (
      <div className="py-20">
        {/* aria-live region (hidden) */}
        <div ref={liveRef} role="status" aria-live="polite" className="sr-only" />
        <EmptyState
          title="Your Cart is Empty"
          description="Looks like you haven't added anything yet. Browse our collections and find something you love."
          actionLabel="Browse Products"
          onAction={() => navigate('/collection')}
        />
      </div>
    );
  }

  return (
    <main className="py-8 pb-28 md:pb-10 flex flex-col gap-8">
      {/* aria-live region — announces quantity/removal changes to screen readers */}
      <div ref={liveRef} role="status" aria-live="polite" className="sr-only" />

      {/* ── Page Header ───────────────────────────────────────────── */}
      <div className="flex items-center gap-3 border-b border-base-ink/10 pb-6">
        <h1 className="font-display text-3xl text-base-ink font-semibold uppercase tracking-wide">
          Shopping Cart
        </h1>
        <Badge variant="neutral">{cartData.length} {cartData.length === 1 ? 'Item' : 'Items'}</Badge>
      </div>

      {/* ── Split Grid ────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-8 lg:gap-12">

        {/* ─ Left: Cart Item List ─────────────────────────────────── */}
        <section className="md:col-span-7 flex flex-col gap-4" aria-label="Cart Items">
          {cartData.map((lineItem) => {
            const productData = productsById[lineItem._id];
            const isNotFound = !productData && Boolean(missingProductIds[lineItem._id]);
            const errorMsg = !productData && !isNotFound ? productErrors[lineItem._id] : undefined;

            if (!productData) {
              if (isNotFound) {
                return (
                  <Card
                    key={`${lineItem._id}-${lineItem.size}`}
                    padding="sm"
                    role="alert"
                    className="flex items-start justify-between gap-4 border border-red-300 bg-red-50/60"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <AlertTriangle className="h-5 w-5 text-red-600 shrink-0 mt-0.5 stroke-[1.5]" aria-hidden="true" />
                      <div className="flex flex-col gap-1 min-w-0">
                        <p className="font-sans text-xs font-semibold uppercase tracking-wider text-base-ink">
                          Product No Longer Available
                        </p>
                        <p className="font-sans text-xs text-muted-ink">
                          This item is no longer in our catalog. Remove it to continue to checkout.
                        </p>
                        <div className="flex items-center gap-2 mt-1">
                          <Badge variant="neutral">{lineItem.size}</Badge>
                          <span className="font-mono text-[10px] text-muted-ink">Qty: {lineItem.quantity}</span>
                        </div>
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleRemove(lineItem._id, lineItem.size, 'Unavailable product')}
                      aria-label={`Remove unavailable product (size ${lineItem.size}) from cart`}
                      className="shrink-0 text-red-700 border-red-300 hover:bg-red-100"
                    >
                      Remove
                    </Button>
                  </Card>
                );
              }

              return (
                <Card
                  key={`${lineItem._id}-${lineItem.size}`}
                  padding="sm"
                  role="alert"
                  className="flex items-start justify-between gap-4 border border-amber-300 bg-amber-50/60"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <AlertTriangle className="h-5 w-5 text-amber-700 shrink-0 mt-0.5 stroke-[1.5]" aria-hidden="true" />
                    <div className="flex flex-col gap-1 min-w-0">
                      <p className="font-sans text-xs font-semibold uppercase tracking-wider text-base-ink">
                        Could Not Load Item
                      </p>
                      <p className="font-sans text-xs text-muted-ink">
                        {errorMsg || 'Unable to load this item right now. Please retry.'}
                      </p>
                      <div className="flex items-center gap-2 mt-1">
                        <Badge variant="neutral">{lineItem.size}</Badge>
                        <span className="font-mono text-[10px] text-muted-ink">Qty: {lineItem.quantity}</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleRetryMissing}
                      disabled={retrying}
                      leftIcon={<RefreshCw className={`h-3 w-3 ${retrying ? 'animate-spin' : ''}`} />}
                    >
                      {retrying ? 'Retrying…' : 'Retry'}
                    </Button>
                    <button
                      type="button"
                      onClick={() => handleRemove(lineItem._id, lineItem.size, 'Unavailable item')}
                      aria-label={`Remove item (size ${lineItem.size}) from cart`}
                      className="shrink-0 p-1.5 text-muted-ink hover:text-red-600 hover:bg-red-50 rounded transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focal-accent"
                    >
                      <X className="h-3.5 w-3.5 stroke-[1.8]" />
                    </button>
                  </div>
                </Card>
              );
            }

            const itemSubtotal = productData.price * lineItem.quantity;

            return (
              <Card
                key={`${lineItem._id}-${lineItem.size}`}
                padding="sm"
                className="flex items-start gap-4 border border-base-ink/10"
              >
                {/* Thumbnail */}
                <Link
                  to={`/product/${lineItem._id}`}
                  aria-label={`Go to ${productData.name} product page`}
                  className="shrink-0 rounded-sm overflow-hidden border border-base-ink/5 focus-visible:ring-2 focus-visible:ring-focal-accent outline-none"
                >
                  <img
                    src={productData.image[0]}
                    alt={productData.name}
                    loading="lazy"
                    className="h-20 w-20 object-cover block"
                  />
                </Link>

                {/* Details */}
                <div className="flex-1 flex flex-col gap-2 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-col gap-1 min-w-0">
                      <p className="font-sans text-xs font-semibold uppercase tracking-wider text-base-ink leading-tight truncate">
                        {productData.name}
                      </p>
                      <div className="flex items-center gap-2">
                        <Badge variant="neutral">{lineItem.size}</Badge>
                        <PriceDisplay price={productData.price} size="xs" />
                      </div>
                    </div>

                    {/* Remove button */}
                    <button
                      type="button"
                      onClick={() => handleRemove(lineItem._id, lineItem.size, productData.name)}
                      aria-label={`Remove ${productData.name} (size ${lineItem.size}) from cart`}
                      className="shrink-0 p-1.5 text-muted-ink hover:text-red-600 hover:bg-red-50 rounded transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focal-accent"
                    >
                      <X className="h-3.5 w-3.5 stroke-[1.8]" />
                    </button>
                  </div>

                  {/* Quantity + item subtotal row */}
                  <div className="flex items-center justify-between gap-4 flex-wrap">
                    <QuantitySelector
                      value={lineItem.quantity}
                      onChange={(val) => handleQuantityChange(lineItem._id, lineItem.size, val)}
                      min={1}
                      max={10}
                    />
                    <div className="flex items-center gap-1.5">
                      <span className="font-sans text-[10px] uppercase tracking-wider text-muted-ink">
                        Subtotal
                      </span>
                      <PriceDisplay price={itemSubtotal} size="sm" />
                    </div>
                  </div>
                </div>
              </Card>
            );
          })}

          {/* Continue Shopping */}
          <div className="pt-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate('/collection')}
              className="text-muted-ink hover:text-base-ink"
            >
              ← Continue Shopping
            </Button>
          </div>
        </section>

        {/* ─ Right: Order Summary Sidebar ─────────────────────────── */}
        <aside
          className="md:col-span-5 md:sticky md:top-24 self-start"
          aria-label="Order summary and checkout"
        >
          <Card padding="md" className="flex flex-col gap-6 border border-base-ink/10">

            {/* Totals — hidden while any cart item is unresolved so a partial total is never shown */}
            {hasIncompleteItems ? (
              <div role="alert" className="flex flex-col gap-3 rounded-sm border border-amber-300 bg-amber-50/60 p-4">
                <p className="font-sans text-xs font-semibold uppercase tracking-wider text-base-ink">
                  {hasTemporaryError ? 'Total Unavailable' : 'Action Required'}
                </p>
                <p className="font-sans text-xs text-muted-ink leading-relaxed">
                  {hasTemporaryError
                    ? 'Some items in your cart could not be loaded. Retry to verify the full total before checking out.'
                    : hasNotFoundItem
                    ? 'One or more items are no longer available. Remove them to view your updated total and check out.'
                    : 'Loading all cart items before calculating your total.'}
                </p>
                {hasTemporaryError && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleRetryMissing}
                    disabled={retrying}
                    leftIcon={<RefreshCw className={`h-3 w-3 ${retrying ? 'animate-spin' : ''}`} />}
                    className="self-start"
                  >
                    {retrying ? 'Retrying…' : 'Retry'}
                  </Button>
                )}
              </div>
            ) : (
              <CartTotal couponDiscount={couponDiscount} />
            )}

            {/* Divider */}
            <hr className="border-base-ink/10" />

            {/* ── Coupon Section ─────────────────────────────────── */}
            <div className="flex flex-col gap-3">
              <span className="font-sans text-[10px] font-bold uppercase tracking-widest text-base-ink">
                Coupon Code
              </span>
              <div className="flex gap-2">
                <Input
                  type="text"
                  value={couponInput}
                  onChange={(e) => setCouponInput(e.target.value)}
                  placeholder="e.g. SAVE10"
                  hasError={couponStatus === 'invalid'}
                  disabled={hasIncompleteItems}
                  onKeyDown={(e) => e.key === 'Enter' && !hasIncompleteItems && handleApplyCoupon()}
                  aria-label="Enter coupon code"
                  className="flex-1 text-xs"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleApplyCoupon}
                  disabled={!couponInput.trim() || hasIncompleteItems}
                  className="shrink-0"
                >
                  Apply
                </Button>
              </div>

              {/* Coupon feedback */}
              {couponStatus !== 'idle' && (
                <Badge
                  variant={couponStatus === 'valid' ? 'success' : 'error'}
                  role="status"
                  aria-live="polite"
                  className="self-start"
                >
                  {couponMessage}
                </Badge>
              )}
            </div>

            {/* ── Shipping Estimator ─────────────────────────────── */}
            <div className="flex items-start gap-2 text-muted-ink bg-surface-light/40 border border-base-ink/5 rounded-sm p-3">
              <Truck className="h-4 w-4 shrink-0 mt-0.5 stroke-[1.5] text-focal-accent" aria-hidden="true" />
              <div className="flex flex-col gap-0.5">
                <span className="font-sans text-[10px] font-bold uppercase tracking-widest text-base-ink">
                  Estimated Delivery
                </span>
                <span className="font-sans text-xs text-muted-ink leading-relaxed">
                  3–5 business days. Free returns via pre-paid labels.
                </span>
              </div>
            </div>

            {/* ── Checkout CTA ───────────────────────────────────── */}
            <div className="flex flex-col gap-3">
              <Button
                variant="primary"
                size="lg"
                disabled={!canCheckout}
                onClick={() => canCheckout && navigate('/place-order')}
                className="w-full font-semibold"
                aria-label="Proceed to checkout"
              >
                Proceed to Checkout
              </Button>
            </div>
          </Card>
        </aside>
      </div>

      {/* ── Mobile Sticky Checkout Bar (hidden on md+) ────────────── */}
      <div
        className="fixed bottom-0 left-0 right-0 z-40 bg-base-alabaster border-t border-base-ink/15 px-4 py-3 shadow-lg flex items-center justify-between gap-4 md:hidden"
        aria-label="Mobile checkout bar"
      >
        <div className="flex flex-col">
          <span className="font-sans text-[9px] font-bold uppercase tracking-widest text-muted-ink">
            Total
          </span>
          {hasIncompleteItems ? (
            <span className="font-mono text-sm font-semibold text-muted-ink">Unavailable</span>
          ) : (
            <PriceDisplay price={grandTotal} size="md" />
          )}
        </div>
        <Button
          variant="primary"
          size="sm"
          disabled={!canCheckout}
          onClick={() => canCheckout && navigate('/place-order')}
          className="font-semibold px-6 rounded-sm text-[10px] tracking-widest"
          aria-label="Go to checkout"
        >
          Checkout →
        </Button>
      </div>
    </main>
  );
}
