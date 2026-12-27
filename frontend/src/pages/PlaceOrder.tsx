import React, { useState, useRef, useCallback, useMemo, useEffect } from 'react';
import axios from 'axios';
import { toast } from 'react-toastify';
import { Truck, CheckCircle, Lock, AlertTriangle, RefreshCw } from 'lucide-react';
import { assets } from '../assets/assets';
import { useShop } from '../hooks/useShop';
import CartTotal from '../components/CartTotal';
import TextField from '../components/ui/TextField';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import Badge from '../components/ui/Badge';
import SectionHeader from '../components/ui/SectionHeader';
import PriceDisplay from '../components/ui/PriceDisplay';
import LoadingState from '../components/ui/LoadingState';

// ─── Types ────────────────────────────────────────────────────────────────────

type PaymentMethod = 'cod' | 'stripe' | 'razorpay';

interface FormData {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  street: string;
  city: string;
  state: string;
  zipcode: string;
  country: string;
}

type FormErrors = Partial<Record<keyof FormData, string>>;

// ─── Validation ───────────────────────────────────────────────────────────────

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^\d{10}$/;
const ZIPCODE_REGEX = /^\d{4,10}$/;

function validateField(name: keyof FormData, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    const labels: Record<keyof FormData, string> = {
      firstName: 'First name',
      lastName: 'Last name',
      email: 'Email address',
      phone: 'Phone number',
      street: 'Street address',
      city: 'City',
      state: 'State',
      zipcode: 'Postal code',
      country: 'Country',
    };
    return `${labels[name]} is required.`;
  }
  if (name === 'email' && !EMAIL_REGEX.test(trimmed)) {
    return 'Enter a valid email address.';
  }
  if (name === 'phone' && !PHONE_REGEX.test(trimmed)) {
    return 'Enter a valid 10-digit phone number.';
  }
  if (name === 'zipcode' && !ZIPCODE_REGEX.test(trimmed)) {
    return 'Enter a valid postal code (4–10 digits).';
  }
  return '';
}

function validateAll(data: FormData): FormErrors {
  const errors: FormErrors = {};
  (Object.keys(data) as Array<keyof FormData>).forEach((key) => {
    const err = validateField(key, data[key]);
    if (err) errors[key] = err;
  });
  return errors;
}

// ─── Progress Step Indicator ─────────────────────────────────────────────────

interface StepProps {
  label: string;
  step: number;
  current: number;
  done: boolean;
}

function ProgressStep({ label, step, current, done }: StepProps) {
  const isActive = step === current;
  const isDone = done || step < current;

  return (
    <div className="flex items-center gap-2">
      <div
        className={`h-6 w-6 rounded-full flex items-center justify-center text-[10px] font-bold font-mono border transition-colors duration-300 ${
          isDone
            ? 'bg-focal-accent border-focal-accent text-base-ink'
            : isActive
            ? 'bg-base-ink border-base-ink text-base-alabaster'
            : 'bg-transparent border-base-ink/20 text-muted-ink'
        }`}
        aria-current={isActive ? 'step' : undefined}
      >
        {isDone ? '✓' : step}
      </div>
      <span
        className={`font-sans text-[10px] uppercase tracking-widest hidden sm:block ${
          isActive ? 'text-base-ink font-semibold' : isDone ? 'text-muted-ink' : 'text-muted-ink/50'
        }`}
      >
        {label}
      </span>
    </div>
  );
}

function StepDivider() {
  return <div className="h-[1px] flex-1 bg-base-ink/10 mx-1 hidden sm:block" aria-hidden="true" />;
}

// ─── Payment Option Card ──────────────────────────────────────────────────────

interface PaymentCardProps {
  id: PaymentMethod;
  current: PaymentMethod;
  onSelect: (m: PaymentMethod) => void;
  children: React.ReactNode;
  disabled?: boolean;
}

function PaymentCard({ id, current, onSelect, children, disabled = false }: PaymentCardProps) {
  const isActive = id === current && !disabled;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={isActive}
      disabled={disabled}
      onClick={() => !disabled && onSelect(id)}
      className={`flex items-center gap-3 px-4 py-3 border rounded-sm transition-all duration-200 cursor-pointer w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focal-accent disabled:opacity-40 disabled:cursor-not-allowed ${
        isActive
          ? 'border-base-ink bg-base-ink text-base-alabaster'
          : 'border-base-ink/15 bg-base-alabaster text-base-ink hover:border-base-ink/40'
      }`}
    >
      <div
        className={`h-3.5 w-3.5 rounded-full border-2 shrink-0 transition-colors duration-200 ${
          isActive ? 'border-base-alabaster bg-focal-accent' : 'border-base-ink/30 bg-transparent'
        }`}
        aria-hidden="true"
      />
      {children}
    </button>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function PlaceOrder() {
  const {
    navigate,
    backendUrl,
    token,
    cartItems,
    setCartItems,
    cartReady,
    productsLoaded,
    productsById,
    missingProductIds,
    productErrors,
    fetchProductsByIds,
    retryProductsByIds,
    updateQuantity,
    getCartAmount,
    delivery_fee,
    currency,
  } = useShop();

  const [method, setMethod] = useState<PaymentMethod>('cod');
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const liveRef = useRef<HTMLDivElement>(null);

  const [formData, setFormData] = useState<FormData>({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    street: '',
    city: '',
    state: '',
    zipcode: '',
    country: '',
  });

  // Memoised cart line items for the order summary sidebar
  const cartLines = useMemo(() => {
    const lines: Array<{ productId: string; size: string; qty: number }> = [];
    for (const itemId in cartItems) {
      for (const size in cartItems[itemId]) {
        if (cartItems[itemId][size] > 0) {
          lines.push({ productId: itemId, size, qty: cartItems[itemId][size] });
        }
      }
    }
    return lines;
  }, [cartItems]);

  const cartIdsKey = useMemo(
    () => [...new Set(cartLines.map((line) => line.productId))].sort().join(','),
    [cartLines],
  );
  const uniqueCartIds = useMemo(
    () => (cartIdsKey ? cartIdsKey.split(',') : []),
    [cartIdsKey],
  );

  // Hydrate missing cart items when /place-order is opened directly.
  // Keyed on cartIdsKey (not productErrors) so temporary failures do not loop.
  useEffect(() => {
    if (!productsLoaded || !cartReady) return;
    const missingIds = uniqueCartIds.filter(
      (id) => !productsById[id] && !missingProductIds[id],
    );
    if (missingIds.length === 0) return;
    fetchProductsByIds(missingIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartIdsKey, productsLoaded, cartReady, fetchProductsByIds]);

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
  const isCartEmpty = cartLines.length === 0;
  const canPlaceOrder = !isCartEmpty && !hasIncompleteItems;

  const handleRetryMissing = useCallback(async () => {
    if (temporaryErrorIds.length === 0) return;
    setRetrying(true);
    try {
      await retryProductsByIds(temporaryErrorIds);
    } finally {
      setRetrying(false);
    }
  }, [retryProductsByIds, temporaryErrorIds]);

  const subtotal = useMemo(() => getCartAmount(), [getCartAmount]);
  const grandTotal = subtotal + (subtotal > 0 ? delivery_fee : 0);

  // ─── Field Handlers ─────────────────────────────────────────────────────────

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
    // Clear error on change so user sees real-time progress
    setErrors((prev) => ({ ...prev, [name]: undefined }));
  }, []);

  const handleBlur = useCallback((e: React.FocusEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    const err = validateField(name as keyof FormData, value);
    if (err) setErrors((prev) => ({ ...prev, [name]: err }));
  }, []);

  // ─── Razorpay SDK Handler (preserved exactly) ────────────────────────────────

  const initPay = useCallback(
    (order: { amount: number; currency: string; id: string; receipt: string }) => {
      const options = {
        key: import.meta.env.VITE_RAZORPAY_KEY_ID,
        amount: order.amount,
        currency: order.currency,
        name: 'Order Payment',
        description: 'Order Payment',
        order_id: order.id,
        receipt: order.receipt,
        handler: async (response: Record<string, string>) => {
          try {
            const { data } = await axios.post(
              backendUrl + '/api/order/verifyRazorpay',
              response,
              { headers: { token } },
            );
            if (data.success) {
              navigate('/orders');
              setCartItems({});
            }
          } catch (error) {
            console.error(error);
            toast.error((error as Error).message);
          }
        },
      };
      const rzp = new (window as Window & { Razorpay: new (opts: typeof options) => { open(): void } }).Razorpay(options);
      rzp.open();
    },
    [backendUrl, token, navigate, setCartItems],
  );

  // ─── Submit Handler ─────────────────────────────────────────────────────────

  const onSubmitHandler = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (!canPlaceOrder) {
      const msg = isCartEmpty
        ? 'Your cart is empty. Add items before placing an order.'
        : hasTemporaryError
        ? 'Some cart items failed to load. Please retry before placing your order.'
        : hasNotFoundItem
        ? 'Remove unavailable items from your cart before placing your order.'
        : 'Please wait for all cart items to finish loading.';
      toast.error(msg);
      if (liveRef.current) liveRef.current.textContent = msg;
      return;
    }

    // Full re-validation on submit
    const allErrors = validateAll(formData);
    if (Object.keys(allErrors).length > 0) {
      setErrors(allErrors);
      // Announce first error and focus first failing field
      const firstKey = Object.keys(allErrors)[0] as keyof FormData;
      if (liveRef.current) {
        liveRef.current.textContent = `Please fix the following: ${Object.values(allErrors).join('. ')}`;
      }
      const firstInput = document.querySelector<HTMLInputElement>(`[name="${firstKey}"]`);
      firstInput?.focus();
      return;
    }

    setSubmitting(true);

    try {
      // Build order items from cart (preserved exactly from original)
      const orderItems: Array<Record<string, unknown>> = [];
      for (const items in cartItems) {
        for (const item in cartItems[items]) {
          if (cartItems[items][item] > 0) {
            const itemInfo = structuredClone(productsById[items]);
            if (itemInfo) {
              (itemInfo as Record<string, unknown>).size = item;
              (itemInfo as Record<string, unknown>).quantity = cartItems[items][item];
              orderItems.push(itemInfo as Record<string, unknown>);
            }
          }
        }
      }

      const orderData = {
        address: formData,
        items: orderItems,
        amount: getCartAmount() + delivery_fee,
      };

      switch (method) {
        case 'cod': {
          const response = await axios.post(backendUrl + '/api/order/place', orderData, {
            headers: { token },
          });
          if (response.data.success) {
            setCartItems({});
            navigate('/orders');
          } else {
            toast.error(response.data.message);
          }
          break;
        }
        case 'stripe': {
          const responseStripe = await axios.post(backendUrl + '/api/order/stripe', orderData, {
            headers: { token },
          });
          if (responseStripe.data.success) {
            window.location.replace(responseStripe.data.session_url);
          } else {
            toast.error(responseStripe.data.message);
          }
          break;
        }
        case 'razorpay': {
          const responseRazorpay = await axios.post(
            backendUrl + '/api/order/razorpay',
            orderData,
            { headers: { token } },
          );
          if (responseRazorpay.data.success) {
            initPay(responseRazorpay.data.order);
          }
          break;
        }
      }
    } catch (error) {
      console.error(error);
      toast.error((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  // ─── Render ─────────────────────────────────────────────────────────────────

  return (
    <main className="py-8 pb-28 md:pb-10 flex flex-col gap-8">
      {/* Screen-reader error announcer */}
      <div ref={liveRef} role="alert" aria-live="assertive" className="sr-only" />

      {/* ── Progress Indicator ──────────────────────────────────────── */}
      <nav aria-label="Checkout Progress" className="flex items-center gap-2 pb-6 border-b border-base-ink/10">
        <ProgressStep label="Cart" step={1} current={2} done={true} />
        <StepDivider />
        <ProgressStep label="Shipping" step={2} current={2} done={false} />
        <StepDivider />
        <ProgressStep label="Payment" step={3} current={2} done={false} />
        <StepDivider />
        <ProgressStep label="Review" step={4} current={2} done={false} />
      </nav>

      <form onSubmit={onSubmitHandler} noValidate>
        <div className="grid grid-cols-1 md:grid-cols-12 gap-8 lg:gap-12">

          {/* ─ Left: Form Sections ──────────────────────────────────── */}
          <div className="md:col-span-7 flex flex-col gap-8">

            {/* ── Delivery Information ──────────────────────────────── */}
            <section aria-labelledby="delivery-heading">
              <SectionHeader
                id="delivery-heading"
                title="Delivery Information"
                showDivider={false}
                className="mb-5"
              />
              <div className="grid grid-cols-2 gap-3">
                <TextField
                  label="First Name"
                  name="firstName"
                  value={formData.firstName}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.firstName}
                  autoComplete="given-name"
                  required
                />
                <TextField
                  label="Last Name"
                  name="lastName"
                  value={formData.lastName}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.lastName}
                  autoComplete="family-name"
                  required
                />
                <TextField
                  label="Email Address"
                  name="email"
                  type="email"
                  value={formData.email}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.email}
                  className="col-span-2"
                  autoComplete="email"
                  required
                />
                <TextField
                  label="Phone Number"
                  name="phone"
                  type="tel"
                  value={formData.phone}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.phone}
                  className="col-span-2"
                  autoComplete="tel"
                  required
                />
                <TextField
                  label="Street Address"
                  name="street"
                  value={formData.street}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.street}
                  className="col-span-2"
                  autoComplete="street-address"
                  required
                />
                <TextField
                  label="City"
                  name="city"
                  value={formData.city}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.city}
                  autoComplete="address-level2"
                  required
                />
                <TextField
                  label="State"
                  name="state"
                  value={formData.state}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.state}
                  autoComplete="address-level1"
                  required
                />
                <TextField
                  label="Postal Code"
                  name="zipcode"
                  value={formData.zipcode}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.zipcode}
                  autoComplete="postal-code"
                  required
                />
                <TextField
                  label="Country"
                  name="country"
                  value={formData.country}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  error={errors.country}
                  autoComplete="country-name"
                  required
                />
              </div>
            </section>

            {/* ── Shipping Method ───────────────────────────────────── */}
            <section aria-labelledby="shipping-heading">
              <SectionHeader
                id="shipping-heading"
                title="Shipping Method"
                showDivider={false}
                className="mb-4"
              />
              <div
                className="flex flex-col gap-3"
                role="radiogroup"
                aria-label="Select shipping method"
              >
                {/* Standard — active */}
                <Card
                  padding="sm"
                  className="flex items-center gap-4 border-2 border-base-ink cursor-pointer"
                  role="radio"
                  aria-checked="true"
                  tabIndex={0}
                >
                  <div
                    className="h-3.5 w-3.5 rounded-full border-2 border-base-ink bg-focal-accent shrink-0"
                    aria-hidden="true"
                  />
                  <Truck className="h-4 w-4 text-focal-accent shrink-0 stroke-[1.5]" aria-hidden="true" />
                  <div className="flex-1">
                    <p className="font-sans text-xs font-semibold text-base-ink uppercase tracking-wider">
                      Standard Delivery
                    </p>
                    <p className="font-sans text-[10px] text-muted-ink">3–5 business days</p>
                  </div>
                  <div className="text-right">
                    <p className="font-mono text-xs font-semibold text-base-ink">
                      {currency}{delivery_fee.toFixed(2)}
                    </p>
                  </div>
                </Card>

                {/* Express — disabled placeholder */}
                {/* TODO: Enable when backend supports express shipping tier */}
                <Card
                  padding="sm"
                  className="flex items-center gap-4 border border-base-ink/10 opacity-50 cursor-not-allowed select-none"
                  role="radio"
                  aria-checked="false"
                  aria-disabled="true"
                  tabIndex={-1}
                >
                  <div
                    className="h-3.5 w-3.5 rounded-full border-2 border-base-ink/20 bg-transparent shrink-0"
                    aria-hidden="true"
                  />
                  <Truck className="h-4 w-4 text-muted-ink shrink-0 stroke-[1.5]" aria-hidden="true" />
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <p className="font-sans text-xs font-semibold text-muted-ink uppercase tracking-wider">
                        Express Delivery
                      </p>
                      <Badge variant="warning">Coming Soon</Badge>
                    </div>
                    <p className="font-sans text-[10px] text-muted-ink">1–2 business days</p>
                  </div>
                  <p className="font-mono text-xs text-muted-ink">—</p>
                </Card>
              </div>
            </section>

            {/* ── Payment Method ────────────────────────────────────── */}
            <section aria-labelledby="payment-heading">
              <SectionHeader
                id="payment-heading"
                title="Payment Method"
                showDivider={false}
                className="mb-4"
              />
              <div
                className="flex flex-col gap-3 lg:flex-row"
                role="radiogroup"
                aria-label="Select payment method"
              >
                <PaymentCard id="stripe" current={method} onSelect={setMethod}>
                  <img
                    src={assets.stripe_logo}
                    alt="Pay with Stripe"
                    className="h-4 object-contain"
                  />
                </PaymentCard>

                <PaymentCard id="razorpay" current={method} onSelect={setMethod}>
                  <img
                    src={assets.razorpay_logo}
                    alt="Pay with Razorpay"
                    className="h-4 object-contain"
                  />
                </PaymentCard>

                <PaymentCard id="cod" current={method} onSelect={setMethod}>
                  <span className="font-sans text-xs font-semibold uppercase tracking-wider">
                    Cash on Delivery
                  </span>
                </PaymentCard>
              </div>

              {/* Mobile-only Place Order button at bottom of form */}
              <div className="mt-6 md:hidden">
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  disabled={submitting || !canPlaceOrder}
                  isLoading={submitting}
                  className="w-full font-semibold"
                >
                  {submitting ? 'Placing Order…' : 'Place Order'}
                </Button>
              </div>
            </section>
          </div>

          {/* ─ Right: Sticky Order Summary ──────────────────────────── */}
          <aside
            className="md:col-span-5 md:sticky md:top-24 self-start flex flex-col gap-5"
            aria-label="Order Summary"
          >
            <Card padding="md" className="flex flex-col gap-5 border border-base-ink/10">

              {/* Compact product rows */}
              <div className="flex flex-col gap-3">
                <span className="font-sans text-[10px] font-bold uppercase tracking-widest text-base-ink">
                  Your Items
                </span>
                <div className="flex flex-col gap-2 max-h-52 overflow-y-auto scrollbar-none">
                  {isCartEmpty && !hasIncompleteItems && (
                    <p className="font-sans text-xs text-muted-ink">
                      Your cart is empty. Add products before checking out.
                    </p>
                  )}
                  {cartLines.map(({ productId, size, qty }) => {
                    const product = productsById[productId];
                    if (!product) {
                      const isNotFound = Boolean(missingProductIds[productId]);
                      const errorMsg = !isNotFound ? productErrors[productId] : undefined;
                      return (
                        <div
                          key={`${productId}-${size}`}
                          role="alert"
                          className={`flex items-start justify-between gap-2 rounded-sm border p-2.5 ${
                            isNotFound
                              ? 'border-red-300 bg-red-50/60'
                              : 'border-amber-300 bg-amber-50/60'
                          }`}
                        >
                          <div className="flex items-start gap-2 min-w-0">
                            <AlertTriangle
                              className={`h-4 w-4 shrink-0 mt-0.5 stroke-[1.5] ${
                                isNotFound ? 'text-red-600' : 'text-amber-700'
                              }`}
                              aria-hidden="true"
                            />
                            <div className="min-w-0">
                              <p className="font-sans text-[10px] font-semibold uppercase tracking-wider text-base-ink">
                                {isNotFound ? 'Product No Longer Available' : 'Could Not Load Item'}
                              </p>
                              <p className="font-sans text-[10px] text-muted-ink">
                                {isNotFound
                                  ? 'Remove this item to continue.'
                                  : errorMsg || 'Unable to load item details. Please retry.'}
                              </p>
                              <p className="font-mono text-[10px] text-muted-ink mt-0.5">
                                Size: {size} · Qty: {qty}
                              </p>
                            </div>
                          </div>
                          {isNotFound ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => updateQuantity(productId, size, 0)}
                              className="shrink-0 text-[10px] text-red-700 border-red-300 hover:bg-red-100"
                            >
                              Remove
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={handleRetryMissing}
                              disabled={retrying}
                              className="shrink-0 text-[10px]"
                            >
                              {retrying ? 'Retrying…' : 'Retry'}
                            </Button>
                          )}
                        </div>
                      );
                    }
                    return (
                      <div
                        key={`${productId}-${size}`}
                        className="flex items-center gap-3 py-1.5 border-b border-base-ink/5 last:border-0"
                      >
                        <img
                          src={product.image[0]}
                          alt={product.name}
                          loading="lazy"
                          className="h-10 w-10 object-cover rounded-sm border border-base-ink/5 shrink-0"
                        />
                        <div className="flex-1 min-w-0">
                          <p className="font-sans text-[10px] font-semibold text-base-ink uppercase tracking-wider truncate">
                            {product.name}
                          </p>
                          <p className="font-sans text-[10px] text-muted-ink">
                            Size: {size} · Qty: {qty}
                          </p>
                        </div>
                        <PriceDisplay price={product.price * qty} size="xs" />
                      </div>
                    );
                  })}
                </div>
              </div>

              <hr className="border-base-ink/10" />

              {/* Totals — hidden while any cart item is unresolved */}
              {hasIncompleteItems ? (
                <div role="alert" className="flex flex-col gap-2.5 rounded-sm border border-amber-300 bg-amber-50/60 p-3.5">
                  <p className="font-sans text-xs font-semibold uppercase tracking-wider text-base-ink">
                    {hasTemporaryError ? 'Total Unavailable' : 'Action Required'}
                  </p>
                  <p className="font-sans text-xs text-muted-ink leading-relaxed">
                    {hasTemporaryError
                      ? 'Some items could not be loaded. Retry to verify the full total before placing your order.'
                      : hasNotFoundItem
                      ? 'Remove unavailable items from your cart to view the updated total and place your order.'
                      : 'Loading all cart items before calculating your total.'}
                  </p>
                  {hasTemporaryError && (
                    <Button
                      type="button"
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
                <CartTotal />
              )}

              <hr className="border-base-ink/10" />

              {/* Desktop CTA */}
              <div className="hidden md:flex flex-col gap-3">
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  disabled={submitting || !canPlaceOrder}
                  isLoading={submitting}
                  className="w-full font-semibold"
                >
                  {submitting ? 'Placing Order…' : 'Place Order'}
                </Button>
                <div className="flex items-center justify-center gap-1.5 text-muted-ink">
                  <Lock className="h-3 w-3 stroke-[1.5]" aria-hidden="true" />
                  <span className="font-sans text-[10px] tracking-wider">
                    256-bit SSL encrypted checkout
                  </span>
                </div>
              </div>
            </Card>
          </aside>
        </div>
      </form>

      {/* ── Mobile Sticky Checkout Bar ──────────────────────────────── */}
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
        {submitting ? (
          <LoadingState layout="inline" message="Placing…" />
        ) : (
          <Button
            type="submit"
            form="checkout-form"
            variant="primary"
            size="sm"
            disabled={submitting || !canPlaceOrder}
            onClick={() => {
              if (canPlaceOrder) {
                (document.querySelector('form') as HTMLFormElement)?.requestSubmit();
              }
            }}
            className="font-semibold px-6 rounded-sm text-[10px] tracking-widest"
          >
            Place Order →
          </Button>
        )}
      </div>
    </main>
  );
}
