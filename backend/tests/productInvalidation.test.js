import { jest } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';

const TEST_JWT_SECRET = 'test-secret-only';
const TEST_ADMIN_EMAIL = 'admin@test.local';
const TEST_ADMIN_PASSWORD = 'test-password-only';

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.ADMIN_EMAIL = TEST_ADMIN_EMAIL;
process.env.ADMIN_PASSWORD = TEST_ADMIN_PASSWORD;

const validId = new mongoose.Types.ObjectId().toString();
const store = new Map();

const mockRedis = {
    get: jest.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    setEx: jest.fn(async (key, _ttl, value) => {
        store.set(key, value);
        return 'OK';
    }),
    del: jest.fn(async (key) => (store.delete(key) ? 1 : 0)),
    incr: jest.fn(async (key) => {
        const next = Number(store.get(key) || '0') + 1;
        store.set(key, String(next));
        return next;
    }),
    ttl: jest.fn(async () => 60),
    expire: jest.fn(async () => 1),
    scan: jest.fn(async () => {
        throw new Error('SCAN must not be used for cache invalidation');
    }),
};

const mockProducts = new Map([
    [
        validId,
        {
            _id: validId,
            name: 'Initial Jacket',
            description: 'Heavyweight cotton twill jacket.',
            price: 120,
            image: ['https://example.invalid/jacket-1.jpg'],
            category: 'Men',
            subCategory: 'Winterwear',
            sizes: ['M', 'L'],
            bestseller: false,
        },
    ],
]);

const makeLeanResult = (value) => ({
    lean: jest.fn(async () => value),
});

function MockProductModel(doc) {
    this.doc = { ...doc, _id: new mongoose.Types.ObjectId().toString() };
    this.save = jest.fn(async () => {
        mockProducts.set(this.doc._id, this.doc);
        return this.doc;
    });
}
MockProductModel.find = jest.fn(() => ({
    sort: jest.fn(() => ({
        skip: jest.fn(() => ({
            limit: jest.fn(() => makeLeanResult(Array.from(mockProducts.values()))),
        })),
    })),
}));
MockProductModel.countDocuments = jest.fn(async () => {
    throw new Error('countDocuments() must not be used for unfiltered listing; use estimatedDocumentCount()');
});
MockProductModel.estimatedDocumentCount = jest.fn(async () => mockProducts.size);
MockProductModel.findById = jest.fn((id) => makeLeanResult(mockProducts.get(id) || null));
MockProductModel.findByIdAndUpdate = jest.fn((id, update) => {
    const existing = mockProducts.get(id);
    if (!existing) return makeLeanResult(null);
    const updated = { ...existing, ...update.$set };
    mockProducts.set(id, updated);
    return makeLeanResult(updated);
});
MockProductModel.findByIdAndDelete = jest.fn(async (id) => {
    const existing = mockProducts.get(id) || null;
    if (existing) mockProducts.delete(id);
    return existing;
});

const mockUpload = {
    fields: () => (req, _res, next) => {
        req.files = {};
        next();
    },
};

await jest.unstable_mockModule('../config/redis.js', () => ({ default: mockRedis }));
await jest.unstable_mockModule('../models/productModel.js', () => ({ default: MockProductModel }));
await jest.unstable_mockModule('../middleware/multer.js', () => ({ default: mockUpload }));
await jest.unstable_mockModule('cloudinary', () => ({
    v2: { uploader: { upload: jest.fn() } },
}));

const { default: productRouter } = await import('../routes/productRoute.js');
const { LIST_VERSION_KEY } = await import('../controllers/productController.js');

const adminToken = jwt.sign(TEST_ADMIN_EMAIL + TEST_ADMIN_PASSWORD, TEST_JWT_SECRET);

const app = express();
app.use(express.json());
app.use('/api/product', productRouter);

describe('Product update endpoint & versioned cache invalidation', () => {
    beforeEach(() => {
        store.clear();
        jest.clearAllMocks();
        mockProducts.clear();
        mockProducts.set(validId, {
            _id: validId,
            name: 'Initial Jacket',
            description: 'Heavyweight cotton twill jacket.',
            price: 120,
            image: ['https://example.invalid/jacket-1.jpg'],
            category: 'Men',
            subCategory: 'Winterwear',
            sizes: ['M', 'L'],
            bestseller: false,
        });
    });

    test('PUT /api/product/:id rejects unauthenticated requests', async () => {
        const res = await request(app)
            .put(`/api/product/${validId}`)
            .send({ price: 99 });

        expect(res.body.success).toBe(false);
        expect(res.body.msg).toBe('Unauthorized Access');
        expect(MockProductModel.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    test('PUT /api/product/:id validates ObjectId format', async () => {
        const res = await request(app)
            .put('/api/product/not-an-object-id')
            .set('token', adminToken)
            .send({ price: 99 });

        expect(res.statusCode).toBe(400);
        expect(res.body.success).toBe(false);
        expect(MockProductModel.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    test('PUT /api/product/:id enforces field allowlist and rejects empty/invalid updates', async () => {
        const disallowedOnly = await request(app)
            .put(`/api/product/${validId}`)
            .set('token', adminToken)
            .send({ _id: 'evil', createdAt: '2020-01-01', __proto__: { polluted: true } });

        expect(disallowedOnly.statusCode).toBe(400);
        expect(disallowedOnly.body.success).toBe(false);
        expect(MockProductModel.findByIdAndUpdate).not.toHaveBeenCalled();

        const negativePrice = await request(app)
            .put(`/api/product/${validId}`)
            .set('token', adminToken)
            .send({ price: -5 });

        expect(negativePrice.statusCode).toBe(400);
        expect(negativePrice.body.success).toBe(false);
    });

    test('PUT /api/product/:id returns 404 when product does not exist', async () => {
        const missingId = new mongoose.Types.ObjectId().toString();
        const res = await request(app)
            .put(`/api/product/${missingId}`)
            .set('token', adminToken)
            .send({ price: 150 });

        expect(res.statusCode).toBe(404);
        expect(res.body.success).toBe(false);
        expect(mockRedis.del).not.toHaveBeenCalled();
        expect(mockRedis.incr).not.toHaveBeenCalled();
    });

    test('PUT /api/product/:id updates allowlisted fields, deletes detail key, bumps list version without SCAN', async () => {
        // Prime list (v0) and detail caches
        const list1 = await request(app).get('/api/product/list?page=1&limit=10');
        expect(list1.body.source).toBe('mongodb');
        expect(store.has('products:v0:1:10')).toBe(true);
        expect(MockProductModel.estimatedDocumentCount).toHaveBeenCalledTimes(1);
        expect(MockProductModel.countDocuments).not.toHaveBeenCalled();

        const list2 = await request(app).get('/api/product/list?page=1&limit=10');
        expect(list2.body.source).toBe('redis');

        const detail1 = await request(app).get(`/api/product/${validId}`);
        expect(detail1.body.source).toBe('mongodb');
        expect(store.has(`product:${validId}`)).toBe(true);

        const updateRes = await request(app)
            .put(`/api/product/${validId}`)
            .set('token', adminToken)
            .send({ price: 149, name: 'Updated Jacket', ignoredField: 'nope' });

        expect(updateRes.statusCode).toBe(200);
        expect(updateRes.body.success).toBe(true);
        expect(updateRes.body.product.price).toBe(149);
        expect(updateRes.body.product.name).toBe('Updated Jacket');
        expect(updateRes.body.product.ignoredField).toBeUndefined();
        expect(MockProductModel.findByIdAndUpdate).toHaveBeenCalledWith(
            validId,
            { $set: { name: 'Updated Jacket', price: 149 } },
            { new: true, runValidators: true }
        );
        expect(mockRedis.del).toHaveBeenCalledWith(`product:${validId}`);
        expect(mockRedis.incr).toHaveBeenCalledWith(LIST_VERSION_KEY);
        expect(mockRedis.scan).not.toHaveBeenCalled();

        // Subsequent reads see fresh MongoDB data under new version key v1
        const detailAfter = await request(app).get(`/api/product/${validId}`);
        expect(detailAfter.body.source).toBe('mongodb');
        expect(detailAfter.body.product.price).toBe(149);

        const listAfter = await request(app).get('/api/product/list?page=1&limit=10');
        expect(listAfter.body.source).toBe('mongodb');
        expect(listAfter.body.products[0].price).toBe(149);
        expect(store.has('products:v1:1:10')).toBe(true);
        // Old version key stays until TTL expiration rather than SCAN+DEL
        expect(store.has('products:v0:1:10')).toBe(true);
    });

    test('POST /api/product/add bumps list version key instead of deleting products:all', async () => {
        const res = await request(app)
            .post('/api/product/add')
            .set('token', adminToken)
            .send({
                name: 'New Shirt',
                description: 'Linen shirt',
                price: '60',
                category: 'Men',
                subCategory: 'Topwear',
                sizes: JSON.stringify(['S', 'M']),
                bestseller: 'true',
            });

        expect(res.body.success).toBe(true);
        expect(mockRedis.incr).toHaveBeenCalledWith(LIST_VERSION_KEY);
        expect(mockRedis.del).not.toHaveBeenCalledWith('products:all');
        expect(mockRedis.scan).not.toHaveBeenCalled();
    });

    test('POST /api/product/remove deletes detail key and bumps list version key', async () => {
        store.set(`product:${validId}`, JSON.stringify(mockProducts.get(validId)));
        const res = await request(app)
            .post('/api/product/remove')
            .set('token', adminToken)
            .send({ id: validId });

        expect(res.body.success).toBe(true);
        expect(mockRedis.del).toHaveBeenCalledWith(`product:${validId}`);
        expect(mockRedis.del).not.toHaveBeenCalledWith('products:all');
        expect(mockRedis.incr).toHaveBeenCalledWith(LIST_VERSION_KEY);
        expect(mockRedis.scan).not.toHaveBeenCalled();
    });
});
