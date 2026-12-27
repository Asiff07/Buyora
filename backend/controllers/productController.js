import mongoose from 'mongoose';
import { v2 as cloudinary } from 'cloudinary';
import productModel from '../models/productModel.js';
import redisClient from '../config/redis.js';

export const LIST_VERSION_KEY = 'products:list:version';
const PRODUCT_CACHE_TTL_SECONDS = 600;

export const isCacheEnabled = () => (process.env.CACHE_ENABLED ?? '').trim().toLowerCase() !== 'false';

const ALLOWED_UPDATE_FIELDS = new Set([
    'name',
    'description',
    'price',
    'image',
    'category',
    'subCategory',
    'sizes',
    'bestseller'
]);

const getListVersion = async () => {
    try {
        const version = await redisClient.get(LIST_VERSION_KEY);
        return version || '0';
    } catch (err) {
        console.error("Redis cache read error for list version:", err);
        return '0';
    }
};

const bumpListVersion = async () => {
    try {
        await redisClient.incr(LIST_VERSION_KEY);
    } catch (err) {
        console.error("Redis list version bump error:", err);
    }
};

const deleteDetailCache = async (id) => {
    try {
        await redisClient.del(`product:${id}`);
    } catch (err) {
        console.error("Redis cache delete error for product detail:", err);
    }
};

const buildAllowedProductUpdates = (body = {}) => {
    const updates = {};

    for (const field of ALLOWED_UPDATE_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
        const value = body[field];

        if (field === 'name' || field === 'description' || field === 'category' || field === 'subCategory') {
            if (typeof value !== 'string' || value.trim().length === 0) {
                return { error: `Invalid value for ${field}` };
            }
            updates[field] = value;
        } else if (field === 'price') {
            const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
            if (typeof num !== 'number' || !Number.isFinite(num) || num < 0) {
                return { error: 'Invalid value for price' };
            }
            updates[field] = num;
        } else if (field === 'bestseller') {
            if (typeof value === 'boolean') {
                updates[field] = value;
            } else if (value === 'true' || value === 'false') {
                updates[field] = value === 'true';
            } else {
                return { error: 'Invalid value for bestseller' };
            }
        } else if (field === 'sizes' || field === 'image') {
            if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === 'string' && item.trim().length > 0)) {
                return { error: `Invalid value for ${field}` };
            }
            updates[field] = value;
        }
    }

    if (Object.keys(updates).length === 0) {
        return { error: 'No valid update fields provided' };
    }

    return { updates };
};

//Fnx for adding products
const addProduct = async (req, res) => {
    try {
        const { name, description, price, category, subCategory, sizes, bestseller } = req.body;

        const image1 = req.files.image1 && req.files.image1[0];
        const image2 = req.files.image2 && req.files.image2[0];
        const image3 = req.files.image3 && req.files.image3[0];
        const image4 = req.files.image4 && req.files.image4[0];

        const images = [image1, image2, image3, image4].filter((item) => item !== undefined);

        const imagesUrl = await Promise.all(
            images.map(async (item) => {
                let result = await cloudinary.uploader.upload(item.path, { resource_type: 'image' });
                return result.secure_url;
            })
        )

        //Save to Database
        const productData = {
            name,
            description,
            price: Number(price),
            category,
            subCategory,
            bestseller: bestseller === 'true' ? true : false,
            sizes: JSON.parse(sizes),
            image: imagesUrl,
            date: Date.now()
        }
        console.log(productData);

        const product = new productModel(productData);
        await product.save();
        await bumpListVersion();

        res.json({ success: true, msg: "Product Added Successfully" });
    } catch (err) {
        res.json({ success: false, msg: err.message });
        console.log(err);
    }
}

//Fnx for list products
const listProducts = async (req, res) => {
    try {
        // ---- 1. Validate query params ----
        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 10;

        if (page < 1) page = 1;
        if (limit < 1 || limit > 50) limit = 10; // prevent abuse

        const skip = (page - 1) * limit;
        const cacheEnabled = isCacheEnabled();

        // ---- 2. Check Redis cache ----
        let cacheKey = null;
        if (cacheEnabled) {
            const version = await getListVersion();
            cacheKey = `products:v${version}:${page}:${limit}`;
            let cachedData = null;
            try {
                cachedData = await redisClient.get(cacheKey);
            } catch (err) {
                console.error("Redis cache read error in listProducts:", err);
            }
            if (cachedData) {
                return res.json({
                    success: true,
                    ...JSON.parse(cachedData),
                    source: "redis"
                });
            }
        }

        // ---- 3. Fetch from DB ----
        const [products, total] = await Promise.all([
            productModel
                .find({})
                .sort({ createdAt: -1 }) // IMPORTANT
                .skip(skip)
                .limit(limit)
                .lean(),

            productModel.estimatedDocumentCount()
        ]);

        const responseData = {
            products,
            total,
            page,
            pages: Math.ceil(total / limit)
        };

        // ---- 4. Store in Redis ----
        if (cacheEnabled && cacheKey) {
            try {
                await redisClient.setEx(cacheKey, PRODUCT_CACHE_TTL_SECONDS, JSON.stringify(responseData));
            } catch (err) {
                console.error("Redis cache write error in listProducts:", err);
            }
        }

        // ---- 5. Send response ----
        res.json({
            success: true,
            ...responseData,
            source: "mongodb"
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: err.message
        });
    }
};
//Fnx for updating product details (admin only)
// NOTE: Cache-aside race on detail keys (`product:<id>`): an in-flight GET miss
// that read the pre-update document from MongoDB can still call setEx after
// deleteDetailCache(id) completes, re-populating stale data until TTL expires.
// List caches avoid key scanning by bumping LIST_VERSION_KEY (INCR); old
// versioned keys expire naturally via TTL.
const updateProduct = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, msg: 'Invalid Product ID' });
        }

        const { updates, error } = buildAllowedProductUpdates(req.body);
        if (error) {
            return res.status(400).json({ success: false, msg: error });
        }

        const product = await productModel.findByIdAndUpdate(
            id,
            { $set: updates },
            { new: true, runValidators: true }
        ).lean();

        if (!product) {
            return res.status(404).json({ success: false, msg: 'Product Not Found' });
        }

        await Promise.all([
            deleteDetailCache(id),
            bumpListVersion()
        ]);

        return res.status(200).json({
            success: true,
            msg: 'Product Updated Successfully',
            product
        });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ success: false, msg: err.message });
    }
};
//Fnx for removing products
const removeProduct = async (req, res) => {
    try {
        const deleted = await productModel.findByIdAndDelete(req.body.id);
        if (deleted) {
            await Promise.all([
                deleteDetailCache(req.body.id),
                bumpListVersion()
            ]);
        }
        res.json({ success: true, msg: "Product Removed Successfully" });
    } catch (err) {
        console.log(err);
        res.json({ success: false, msg: err.message });
    }
}
//Fnx for single product details
// NOTE: Subject to the classic cache-aside race: a concurrent miss reading stale
// data before a write invalidates `product:<id>` may call setEx afterward and
// re-cache the stale document until PRODUCT_CACHE_TTL_SECONDS expires.
const singleProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const cacheEnabled = isCacheEnabled();
    const cacheKey = `product:${id}`;

    if (cacheEnabled) {
        let cachedData = null;
        try {
            cachedData = await redisClient.get(cacheKey);
        } catch (err) {
            console.error("Redis cache read error in singleProduct:", err);
        }
        if (cachedData) {
          return res.json({
            success: true,
            product: JSON.parse(cachedData),
            source: 'redis'
          });
        }
    }

    const product = await productModel.findById(id).lean();
    if (!product) {
      return res.status(404).json({ success: false, msg: 'Product Not Found' });
    }

    if (cacheEnabled) {
        try {
            await redisClient.setEx(cacheKey, PRODUCT_CACHE_TTL_SECONDS, JSON.stringify(product));
        } catch (err) {
            console.error("Redis cache write error in singleProduct:", err);
        }
    }
    res.json({ success: true, product, source: 'mongodb' });

  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, msg: err.message });
  }
};


export { addProduct, listProducts, updateProduct, removeProduct, singleProduct };