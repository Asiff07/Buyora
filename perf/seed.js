import fs from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';
import productModel from '../models/productModel.js';

const TOTAL_PRODUCTS = 10_000;
const HOT_FRACTION = 0.2;
const BATCH_SIZE = 500;
const BASE_TIMESTAMP_MS = Date.parse('2026-01-01T00:00:00.000Z');
const STEP_MS = 10_000; // 10 s apart for deterministic, tie-free createdAt ordering
const PERF_DIR = path.resolve(process.cwd(), 'perf');
const DATA_DIR = path.join(PERF_DIR, 'data');

const rawUri = process.env.MONGODB_URI || '';
if (!/^mongodb:\/\/(mongo-perf|localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(rawUri)) {
    console.error(`Refusing to seed non-local MONGODB_URI: "${rawUri}"`);
    process.exit(1);
}

const mulberry32 = (seed) => {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const CATEGORIES = {
    Men: ['Topwear', 'Bottomwear', 'Winterwear'],
    Women: ['Topwear', 'Bottomwear', 'Winterwear'],
    Kids: ['Topwear', 'Bottomwear', 'Winterwear'],
};
const ADJECTIVES = ['Classic', 'Relaxed', 'Tailored', 'Essential', 'Heritage', 'Lightweight', 'Structured', 'Brushed', 'Garment-Dyed', 'Everyday'];
const MATERIALS = ['Organic Cotton', 'Merino Wool', 'Heavyweight Fleece', 'Irish Linen', 'Cotton Twill', 'Stretch Poplin', 'French Terry', 'Recycled Poly'];
const ITEMS = ['Oxford Shirt', 'Crew Neck Tee', 'Tapered Chino', 'Zip Hoodie', 'Overshirt', 'Knit Sweater', 'Cargo Trouser', 'Denim Jacket', 'Polo Shirt', 'Puffer Vest'];
const COLORS = ['Charcoal', 'Navy', 'Olive', 'Sand', 'Espresso', 'Slate', 'Stone', 'Burgundy', 'Ivory', 'Indigo'];
const SIZE_POOL = ['S', 'M', 'L', 'XL', 'XXL'];
const DESCRIPTION_TAILS = [
    'Cut with a balanced silhouette that layers cleanly across transitional weather and daily wear.',
    'Reinforced double-needle stitching at stress seams improves longevity through repeated laundering.',
    'Pre-washed for a soft hand feel right out of the package with minimal shrinkage over time.',
    'Breathable weave regulates temperature indoors while retaining structure through extended travel.',
    'Finished with tonal hardware, bound interior cuffs, and low-profile woven neck labeling.',
];

const deterministicObjectId = (index) => {
    const hex = index.toString(16).padStart(8, '0');
    return new mongoose.Types.ObjectId(`6700000000000000${hex}`);
};

const buildProduct = (index, rng) => {
    const categoryKeys = Object.keys(CATEGORIES);
    const category = categoryKeys[Math.floor(rng() * categoryKeys.length)];
    const subList = CATEGORIES[category];
    const subCategory = subList[Math.floor(rng() * subList.length)];
    const adj = ADJECTIVES[Math.floor(rng() * ADJECTIVES.length)];
    const mat = MATERIALS[Math.floor(rng() * MATERIALS.length)];
    const item = ITEMS[Math.floor(rng() * ITEMS.length)];
    const color = COLORS[Math.floor(rng() * COLORS.length)];

    const tail1 = DESCRIPTION_TAILS[Math.floor(rng() * DESCRIPTION_TAILS.length)];
    const tail2 = DESCRIPTION_TAILS[Math.floor(rng() * DESCRIPTION_TAILS.length)];
    const tail3 = DESCRIPTION_TAILS[Math.floor(rng() * DESCRIPTION_TAILS.length)];
    const description = `The ${adj} ${item} in ${color} is crafted from ${mat.toLowerCase()} for reliable comfort. ${tail1} ${tail2} ${tail3}`;

    const imageCount = 2 + Math.floor(rng() * 3); // 2 to 4 images
    const image = Array.from({ length: imageCount }, (_, j) =>
        `https://cdn.buyora.local/products/${category.toLowerCase()}/${subCategory.toLowerCase()}/${index + 1}-${j + 1}.webp`
    );

    const sizeStart = Math.floor(rng() * 2); // 0 or 1
    const sizeCount = 2 + Math.floor(rng() * 4); // 2 to 5 sizes
    const sizes = SIZE_POOL.slice(sizeStart, Math.min(SIZE_POOL.length, sizeStart + sizeCount));

    // Index 0 has newest createdAt so it always appears on page 1.
    const createdAt = new Date(BASE_TIMESTAMP_MS - index * STEP_MS);

    return {
        _id: deterministicObjectId(index + 1),
        name: `${adj} ${mat} ${item} - ${color} #${String(index + 1).padStart(5, '0')}`,
        description,
        price: 15 + Math.floor(rng() * 336), // 15..350
        image,
        category,
        subCategory,
        sizes,
        bestseller: rng() < 0.2,
        createdAt,
        updatedAt: createdAt,
    };
};

const summarizeExplain = (label, raw) => {
    const qp = raw.queryPlanner?.winningPlan;
    const stats = raw.executionStats || {};
    const extractStages = (node, out = []) => {
        if (!node || typeof node !== 'object') return out;
        if (node.stage) out.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
        if (node.inputStage) extractStages(node.inputStage, out);
        if (Array.isArray(node.inputStages)) node.inputStages.forEach((s) => extractStages(s, out));
        return out;
    };
    return {
        label,
        winningPlan: extractStages(qp).join(' <- '),
        nReturned: stats.nReturned ?? null,
        totalKeysExamined: stats.totalKeysExamined ?? null,
        totalDocsExamined: stats.totalDocsExamined ?? null,
        executionTimeMillis: stats.executionTimeMillis ?? null,
    };
};

const main = async () => {
    const targetUri = `${rawUri}/e-commerce`;
    await mongoose.connect(targetUri);
    console.log(`Connected to ${targetUri}`);

    await productModel.init();
    const collection = productModel.collection;

    const rng = mulberry32(20261225);
    let insertedTotal = 0;
    let matchedTotal = 0;
    const allIds = [];

    for (let offset = 0; offset < TOTAL_PRODUCTS; offset += BATCH_SIZE) {
        const ops = [];
        const end = Math.min(TOTAL_PRODUCTS, offset + BATCH_SIZE);
        for (let i = offset; i < end; i += 1) {
            const doc = buildProduct(i, rng);
            allIds.push(doc._id.toString());
            ops.push({
                updateOne: {
                    filter: { _id: doc._id },
                    update: { $setOnInsert: doc },
                    upsert: true,
                },
            });
        }
        const res = await collection.bulkWrite(ops, { ordered: false, timestamps: false });
        insertedTotal += res.upsertedCount || 0;
        matchedTotal += res.matchedCount || 0;
    }

    const totalInDb = await collection.countDocuments({});
    console.log(`Seed complete: inserted=${insertedTotal}, alreadyPresent=${matchedTotal}, totalInDb=${totalInDb}`);
    if (totalInDb !== TOTAL_PRODUCTS) {
        console.warn(`Warning: expected ${TOTAL_PRODUCTS} documents, found ${totalInDb}`);
    }

    const hotCount = Math.floor(TOTAL_PRODUCTS * HOT_FRACTION);
    const hotIds = allIds.slice(0, hotCount);
    const coldIds = allIds.slice(hotCount);

    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(
        path.join(DATA_DIR, 'product-ids.json'),
        JSON.stringify({ count: allIds.length, hotCount, coldCount: coldIds.length, hotIds, coldIds }, null, 2)
    );

    const db = mongoose.connection.db;
    const indexes = await collection.indexes();
    const collStats = await db.command({ collStats: collection.collectionName });

    const explains = {
        listPage1: await collection.find({}).sort({ createdAt: -1 }).skip(0).limit(10).explain('executionStats'),
        listPage20: await collection.find({}).sort({ createdAt: -1 }).skip(190).limit(10).explain('executionStats'),
        listPage500: await collection.find({}).sort({ createdAt: -1 }).skip(4990).limit(10).explain('executionStats'),
        countAll: await db.command({
            explain: { count: collection.collectionName, query: {} },
            verbosity: 'executionStats',
        }),
        detailById: await collection.find({ _id: deterministicObjectId(1) }).explain('executionStats'),
    };

    const summaries = Object.entries(explains).map(([label, raw]) => summarizeExplain(label, raw));
    console.table(summaries);

    await fs.writeFile(
        path.join(PERF_DIR, 'explain.json'),
        JSON.stringify(
            {
                generatedAt: new Date().toISOString(),
                collection: collection.collectionName,
                count: collStats.count,
                avgObjSizeBytes: collStats.avgObjSize,
                dataSizeBytes: collStats.size,
                storageSizeBytes: collStats.storageSize,
                totalIndexSizeBytes: collStats.totalIndexSize,
                indexes,
                summaries,
                raw: explains,
            },
            null,
            2
        )
    );
    console.log(`Wrote ${path.join(DATA_DIR, 'product-ids.json')} and ${path.join(PERF_DIR, 'explain.json')}`);

    await mongoose.disconnect();
};

main().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
});
