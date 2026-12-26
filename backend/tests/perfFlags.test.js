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
const counters = new Map();

const mockRedis = {
    get: jest.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    setEx: jest.fn(async (key, _ttl, value) => {
        store.set(key, value);
        return 'OK';
    }),
    del: jest.fn(async (key) => (store.delete(key) ? 1 : 0)),
    incr: jest.fn(async (key) => {
        const next = (counters.get(key) || 0) + 1;
        counters.set(key, next);
        return next;
    }),
    ttl: jest.fn(async () => 60),
    expire: jest.fn(async () => 1),
};

const sampleProduct = {
    _id: validId,
    name: 'Safety Test Tee',
    description: 'Cotton jersey crew neck tee.',
    price: 45,
    image: ['https://example.invalid/tee.jpg'],
    category: 'Men',
    subCategory: 'Topwear',
    sizes: ['M'],
    bestseller: false,
};

const makeLeanResult = (value) => ({
    lean: jest.fn(async () => value),
});

function MockProductModel(doc) {
    this.doc = doc;
    this.save = jest.fn(async () => doc);
}
MockProductModel.find = jest.fn(() => ({
    sort: jest.fn(() => ({
        skip: jest.fn(() => ({
            limit: jest.fn(() => makeLeanResult([sampleProduct])),
        })),
    })),
}));
MockProductModel.countDocuments = jest.fn(async () => {
    throw new Error('countDocuments() must not be used for unfiltered listing; use estimatedDocumentCount()');
});
MockProductModel.estimatedDocumentCount = jest.fn(async () => 1);
MockProductModel.findById = jest.fn(() => makeLeanResult(sampleProduct));
MockProductModel.findByIdAndUpdate = jest.fn((_id, update) =>
    makeLeanResult({ ...sampleProduct, ...update.$set })
);

await jest.unstable_mockModule('../config/redis.js', () => ({ default: mockRedis }));
await jest.unstable_mockModule('../models/productModel.js', () => ({ default: MockProductModel }));
await jest.unstable_mockModule('../middleware/multer.js', () => ({
    default: { fields: () => (_req, _res, next) => next() },
}));
await jest.unstable_mockModule('cloudinary', () => ({
    v2: { uploader: { upload: jest.fn() } },
}));

const { isCacheEnabled } = await import('../controllers/productController.js');
const { isRateLimitBypassActive, rateLimiter } = await import('../middleware/rateLimiter.js');
const { default: productRouter } = await import('../routes/productRoute.js');

const adminToken = jwt.sign(TEST_ADMIN_EMAIL + TEST_ADMIN_PASSWORD, TEST_JWT_SECRET);

const app = express();
app.use(express.json());
app.use(rateLimiter({ keyPrefix: 'test-global', limit: 2, windowSeconds: 60 }));
app.use('/api/product', productRouter);

describe('Performance flag safety', () => {
    const origCacheEnabled = process.env.CACHE_ENABLED;
    const origRateLimitBypass = process.env.RATE_LIMIT_BYPASS;
    const origNodeEnv = process.env.NODE_ENV;

    beforeEach(() => {
        store.clear();
        counters.clear();
        jest.clearAllMocks();
        delete process.env.CACHE_ENABLED;
        delete process.env.RATE_LIMIT_BYPASS;
        process.env.NODE_ENV = 'test';
    });

    afterAll(() => {
        if (origCacheEnabled === undefined) delete process.env.CACHE_ENABLED;
        else process.env.CACHE_ENABLED = origCacheEnabled;
        if (origRateLimitBypass === undefined) delete process.env.RATE_LIMIT_BYPASS;
        else process.env.RATE_LIMIT_BYPASS = origRateLimitBypass;
        if (origNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origNodeEnv;
    });

    test('CACHE_ENABLED defaults to true and uses Redis for reads', async () => {
        expect(isCacheEnabled()).toBe(true);

        const first = await request(app).get('/api/product/list?page=1&limit=10');
        expect(first.body.source).toBe('mongodb');
        expect(mockRedis.setEx).toHaveBeenCalledTimes(1);

        const second = await request(app).get('/api/product/list?page=1&limit=10');
        expect(second.body.source).toBe('redis');
    });

    test('CACHE_ENABLED treats unexpected values safely as enabled', () => {
        process.env.CACHE_ENABLED = 'yes';
        expect(isCacheEnabled()).toBe(true);
        process.env.CACHE_ENABLED = '';
        expect(isCacheEnabled()).toBe(true);
    });

    test('CACHE_ENABLED=false skips cache reads and fills but still invalidates on writes', async () => {
        process.env.CACHE_ENABLED = 'false';
        process.env.RATE_LIMIT_BYPASS = 'true';
        expect(isCacheEnabled()).toBe(false);

        const list1 = await request(app).get('/api/product/list?page=1&limit=10');
        const list2 = await request(app).get('/api/product/list?page=1&limit=10');
        const detail1 = await request(app).get(`/api/product/${validId}`);
        const detail2 = await request(app).get(`/api/product/${validId}`);
        const update = await request(app)
            .put(`/api/product/${validId}`)
            .set('token', adminToken)
            .send({ price: 50 });

        expect(list1.body.source).toBe('mongodb');
        expect(list2.body.source).toBe('mongodb');
        expect(detail1.body.source).toBe('mongodb');
        expect(detail2.body.source).toBe('mongodb');
        expect(update.body.success).toBe(true);
        expect(mockRedis.get).not.toHaveBeenCalled();
        expect(mockRedis.setEx).not.toHaveBeenCalled();
        expect(mockRedis.del).toHaveBeenCalledWith(`product:${validId}`);
        expect(mockRedis.incr).toHaveBeenCalledWith('products:list:version');
    });

    test('RATE_LIMIT_BYPASS defaults to false and enforces HTTP 429', async () => {
        expect(isRateLimitBypassActive()).toBe(false);

        const r1 = await request(app).get('/api/product/list');
        const r2 = await request(app).get('/api/product/list');
        const r3 = await request(app).get('/api/product/list');

        expect(r1.statusCode).toBe(200);
        expect(r2.statusCode).toBe(200);
        expect(r3.statusCode).toBe(429);
        expect(mockRedis.incr).toHaveBeenCalledTimes(3);
    });

    test('RATE_LIMIT_BYPASS=true bypasses limiting only outside production', async () => {
        process.env.NODE_ENV = 'test';
        process.env.RATE_LIMIT_BYPASS = 'true';
        expect(isRateLimitBypassActive()).toBe(true);

        for (let i = 0; i < 5; i += 1) {
            const res = await request(app).get('/api/product/list');
            expect(res.statusCode).toBe(200);
        }
        expect(mockRedis.incr).not.toHaveBeenCalled();
    });

    test('RATE_LIMIT_BYPASS=true refuses to activate when NODE_ENV=production', async () => {
        process.env.NODE_ENV = 'production';
        process.env.RATE_LIMIT_BYPASS = 'true';
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            expect(isRateLimitBypassActive()).toBe(false);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('NODE_ENV=production'));

            const r1 = await request(app).get('/api/product/list');
            const r2 = await request(app).get('/api/product/list');
            const r3 = await request(app).get('/api/product/list');

            expect(r1.statusCode).toBe(200);
            expect(r2.statusCode).toBe(200);
            expect(r3.statusCode).toBe(429);
            expect(mockRedis.incr).toHaveBeenCalledTimes(3);
        } finally {
            errorSpy.mockRestore();
        }
    });
});
