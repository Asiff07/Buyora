/* eslint-disable react-refresh/only-export-components */
import React, { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "react-toastify";
import { useNavigate } from "react-router-dom";
import axios from "axios";

// Create Context
export const ShopContext = createContext();

const ShopContextProvider = (props) => {
    const currency = '₹';
    const delivery_fee = 50;
    const backendUrl = import.meta.env.VITE_BACKEND_URL;
    const [search, setSearch] = useState('');
    const [showSearch, setShowSearch] = useState(false);
    const [cartItems, setCartItems] = useState({});
    const [products, setProducts] = useState([]);
    const [extraProductsById, setExtraProductsById] = useState({});
    const [missingProductIds, setMissingProductIds] = useState({});
    const [productErrors, setProductErrors] = useState({});
    const [productsLoaded, setProductsLoaded] = useState(false);
    const [cartReady, setCartReady] = useState(() => !localStorage.getItem('token'));
    const [token, setToken] = useState('');
    const inFlightProductFetches = useRef(new Map());
    const missingProductIdsRef = useRef({});
    const productErrorsRef = useRef({});

    const productsById = useMemo(() => {
        const map = { ...extraProductsById };
        for (const product of products) {
            map[product._id] = product;
        }
        return map;
    }, [products, extraProductsById]);

    const productsByIdRef = useRef(productsById);
    useEffect(() => {
        productsByIdRef.current = productsById;
    }, [productsById]);

    const getProductById = useCallback(
        (productId) => (productId ? productsById[productId] : undefined),
        [productsById]
    );

    const setProductError = useCallback((productId, message) => {
        productErrorsRef.current = { ...productErrorsRef.current, [productId]: message };
        setProductErrors(productErrorsRef.current);
    }, []);

    const clearProductError = useCallback((productId) => {
        if (!productErrorsRef.current[productId]) return;
        const next = { ...productErrorsRef.current };
        delete next[productId];
        productErrorsRef.current = next;
        setProductErrors(next);
    }, []);

    const markProductMissing = useCallback((productId) => {
        clearProductError(productId);
        if (missingProductIdsRef.current[productId]) return;
        missingProductIdsRef.current = { ...missingProductIdsRef.current, [productId]: true };
        setMissingProductIds(missingProductIdsRef.current);
    }, [clearProductError]);

    const getTemporaryErrorMessage = (error) => {
        const status = error?.response?.status;
        if (error?.code === 'ECONNABORTED' || /timeout/i.test(error?.message || '')) {
            return 'Request timed out while loading this item. Please retry.';
        }
        if (status === 429) {
            return 'Too many requests while loading this item. Please wait a moment and retry.';
        }
        if (status >= 500) {
            return 'Server error while loading this item. Please retry.';
        }
        return 'Unable to load this item right now. Please check your connection and retry.';
    };

    const fetchProductById = useCallback(
        async (productId) => {
            if (!productId) return null;
            if (productsByIdRef.current[productId]) {
                clearProductError(productId);
                return productsByIdRef.current[productId];
            }
            if (missingProductIdsRef.current[productId]) {
                return null;
            }
            const existing = inFlightProductFetches.current.get(productId);
            if (existing) {
                return existing;
            }

            const request = axios
                .get(`${backendUrl}/api/product/${productId}`, { timeout: 10000 })
                .then((response) => {
                    if (response.data?.success && response.data.product) {
                        const fetched = response.data.product;
                        productsByIdRef.current = {
                            ...productsByIdRef.current,
                            [fetched._id]: fetched,
                        };
                        clearProductError(productId);
                        clearProductError(fetched._id);
                        setExtraProductsById((prev) =>
                            prev[fetched._id] ? prev : { ...prev, [fetched._id]: fetched }
                        );
                        return fetched;
                    }
                    // Non-404 unexpected payload: treat as temporary so user can retry
                    setProductError(productId, 'Unable to load this item right now. Please retry.');
                    return null;
                })
                .catch((error) => {
                    // Only HTTP 404 confirms the product no longer exists
                    if (error?.response?.status === 404) {
                        markProductMissing(productId);
                    } else {
                        console.log("Error fetching product by id:", error);
                        setProductError(productId, getTemporaryErrorMessage(error));
                    }
                    return null;
                })
                .finally(() => {
                    inFlightProductFetches.current.delete(productId);
                });

            inFlightProductFetches.current.set(productId, request);
            return request;
        },
        [backendUrl, clearProductError, markProductMissing, setProductError]
    );

    const fetchProductsByIds = useCallback(
        async (productIds, { skipErrored = false } = {}) => {
            const uniqueIds = [...new Set(productIds.filter(Boolean))];
            const missingIds = uniqueIds.filter(
                (id) =>
                    !productsByIdRef.current[id] &&
                    !missingProductIdsRef.current[id] &&
                    (!skipErrored || !productErrorsRef.current[id])
            );
            if (missingIds.length === 0) return;
            await Promise.all(missingIds.map((id) => fetchProductById(id)));
        },
        [fetchProductById]
    );

    const retryProductsByIds = useCallback(
        async (productIds) => {
            const uniqueIds = [...new Set(productIds.filter(Boolean))];
            if (uniqueIds.length === 0) return;
            const nextErrors = { ...productErrorsRef.current };
            let changed = false;
            for (const id of uniqueIds) {
                if (nextErrors[id]) {
                    delete nextErrors[id];
                    changed = true;
                }
            }
            if (changed) {
                productErrorsRef.current = nextErrors;
                setProductErrors(nextErrors);
            }
            await fetchProductsByIds(uniqueIds, { skipErrored: false });
        },
        [fetchProductsByIds]
    );

    const addToCart = async (itemId, size) => {

        if (!size) {
            toast.error("Please select a size");
            return;
        }

        let cartData = structuredClone(cartItems);
        if (cartData[itemId]) {
            if (cartData[itemId][size]) {
                cartData[itemId][size] += 1;
            }
            else {
                cartData[itemId][size] = 1;
            }
        }
        else {
            cartData[itemId] = {};
            cartData[itemId][size] = 1;
        }
        setCartItems(cartData);
        if(token){
            try{
                await axios.post(backendUrl + '/api/cart/add',{itemId, size},{ headers:{token}})
            }catch(error){
                console.log(error);
                toast.error(error.message);
            }
        }
    }

    const getCartCount = () => {
        let totalCount = 0;
        for (const items in cartItems) {
            for (const item in cartItems[items]) {
                try {
                    if (cartItems[items][item] > 0) {
                        totalCount += cartItems[items][item];
                    }
                } catch (error) {
                    console.log(error);
                }
            }
        }
        return totalCount;
    }


    const updateQuantity = async (itemId, size, quantity) => {
        let cartData = structuredClone(cartItems);
        cartData[itemId][size] = quantity;
        setCartItems(cartData);
        if(token){
            try{
                await axios.post(backendUrl + '/api/cart/update',{itemId, size, quantity},{ headers:{token}})
            }catch(error){
                console.log(error);
                toast.error(error.message);
            }
        }
    }


    const getCartAmount = useCallback(() => {
        let totalAmount = 0;
        for (const items in cartItems) {
            const itemInfo = productsById[items];

            if (!itemInfo) continue; // Skip if product not found or not loaded yet

            for (const item in cartItems[items]) {
                try {
                    if (cartItems[items][item] > 0) {
                        totalAmount += cartItems[items][item] * itemInfo.price;
                    }
                } catch (error) {
                    console.log(error);
                }
            }
        }
        return totalAmount;
    }, [cartItems, productsById]);


    const navigate = useNavigate();

    const getProductsData = async () => {
        try {
            const response = await axios.get(backendUrl + '/api/product/list');
            if (response.data.success) {
                setProducts(response.data.products);
            }
            else{
                toast.error(response.data.message);
            }

        } catch (error) {
            console.log("Error fetching products data:", error);
            toast.error(error.message);
        } finally {
            setProductsLoaded(true);
        }
    }
    useEffect(() => {
        getProductsData()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    useEffect(() => {
        if (!productsLoaded || !cartReady) return;
        const activeIds = [];
        for (const itemId in cartItems) {
            const sizes = cartItems[itemId];
            if (sizes && Object.values(sizes).some((qty) => qty > 0)) {
                activeIds.push(itemId);
            }
        }
        if (activeIds.length > 0) {
            fetchProductsByIds(activeIds, { skipErrored: true });
        }
    }, [cartItems, productsLoaded, cartReady, fetchProductsByIds]);



    const getUserCart = async (token) =>{
        try{
            const response = await axios.post(backendUrl + '/api/cart/get',{},{ headers:{token}})
            if(response.data.success){
                setCartItems(response.data.cartData);
            }
        }catch(error){
            console.log(error);
            toast.error(error.message);
        }finally{
            setCartReady(true);
        }
    }



    useEffect(()=>{
        if(!token && localStorage.getItem('token')){
            setToken(localStorage.getItem('token'));
            getUserCart(localStorage.getItem('token'));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    },[])

    const value = {
        products, productsById, missingProductIds, productErrors, productsLoaded, cartReady,
        getProductById, fetchProductById, fetchProductsByIds, retryProductsByIds,
        currency, delivery_fee,
        search, setSearch,
        showSearch, setShowSearch,
        cartItems, addToCart,setCartItems,
        getCartCount, updateQuantity,
        getCartAmount, navigate, backendUrl,
        token, setToken
    }



    return (
        <ShopContext.Provider value={value}>
            {props.children}
        </ShopContext.Provider>
    )
}
export default ShopContextProvider;