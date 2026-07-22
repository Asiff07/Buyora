# Buyora - Full-Stack Capsule E-Commerce Platform

[![React](https://img.shields.io/badge/React-19.1.1-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0.2-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-7.1.7-646CFF?logo=vite&logoColor=white)](https://vitejs.dev/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind-4.1.15-38B2AC?logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Node.js](https://img.shields.io/badge/Node.js-Express-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![MongoDB](https://img.shields.io/badge/MongoDB-Atlas-47A248?logo=mongodb&logoColor=white)](https://www.mongodb.com/)
[![Redis](https://img.shields.io/badge/Redis-Cache-DC382D?logo=redis&logoColor=white)](https://redis.io/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)

**Buyora** is a modern, high-performance, full-stack capsule wardrobe e-commerce storefront. Designed with a composition-first UI primitive design system, route-level code splitting, dual payment gateways (Stripe & Razorpay), and automated Redis query caching.

* **Live Frontend Store:** [https://buyora-buy.vercel.app](https://buyora-buy.vercel.app)
* **Live Admin Dashboard:** [https://buyora-admin.vercel.app](https://buyora-admin.vercel.app)
* **GitHub Repository:** [https://github.com/Asiff07/Buyora](https://github.com/Asiff07/Buyora)

---

## 📖 Overview

Buyora provides a seamless shopping experience for structural apparel collections. Built from the ground up to emphasize performance, accessibility, and architectural clean code:
* **23 UI Primitive Design System:** Monochrome typography, crisp structural borders (`rounded-sm`), and accessible focus indicators.
* **100% Type-Safe Architecture:** Frontend fully converted to TypeScript with route-level dynamic loading (`React.lazy` / `Suspense`).
* **Resilient Infrastructure:** Multi-container Docker Compose setup with Nginx reverse proxying and Redis query caching.

---

## ✨ Features

- **Product Catalog & Search:** Real-time collection filtering, sorting, price range limits, and search inputs.
- **Product Details (PDP):** Image carousels, size selectors, quantity steppers, and related item recommendations.
- **Shopping Cart & Checkout:** Interactive cart item steppers, subtotal updates, shipping cost calculations, and guest redirects.
- **Dual Payment Integrations:** 
  - **Stripe Checkout Sessions:** Redirects to secure hosted payment routes.
  - **Razorpay SDK:** Modal checkout verification with HMAC signature validation.
- **Order Management:** Authenticated customer order history with semantic status badges (`Delivered`, `Shipped`, `Pending`) and live status refresh.
- **User Authentication:** JWT login/signup with client input validation on blur and submit.
- **Accessibility & Resiliency:** Focus locks, screen-reader announcements (`aria-live="polite"`), React `ErrorBoundary` crash catchers, and custom 404 pages.

---

## 🛠️ Tech Stack

| Category | Technologies |
|---|---|
| **Frontend** | React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons, Axios, React Toastify |
| **Backend** | Node.js, Express.js (REST API), Mongoose ODM |
| **Database & Cache** | MongoDB Atlas, Redis (Query caching & sliding window rate limiting) |
| **Authentication** | JSON Web Tokens (JWT), Bcrypt password hashing |
| **Payments** | Stripe API, Razorpay API |
| **Deployment** | Docker, Docker Compose, Nginx, Vercel, Render |
| **Testing** | Playwright E2E Integration Tests, ESLint |

---

## 📸 Screenshots

*(Placeholders for application screenshots)*
* **Desktop Home Page:** `[Screenshot Placeholder: Home]`
* **Collections Catalog Filter:** `[Screenshot Placeholder: Collections]`
* **Product Details:** `[Screenshot Placeholder: Product PDP]`
* **Cart & Checkout:** `[Screenshot Placeholder: Cart]`
* **Order Management Dashboard:** `[Screenshot Placeholder: Orders]`
* **Mobile Responsive Layout:** `[Screenshot Placeholder: Mobile Navigation]`

---

## ⚡ Quick Start (Docker Compose)

Run the complete environment (Frontend, Backend, Admin Panel) with Docker Compose:

```bash
# 1. Clone repository
git clone https://github.com/Asiff07/Buyora.git
cd Buyora

# 2. Launch containers
docker compose up --build -d
```

Access local endpoints:
* **Storefront:** [http://localhost:5173](http://localhost:5173)
* **Admin Panel:** [http://localhost:5174](http://localhost:5174)

---

## 🔑 Environment Variables

Copy the `.env.example` templates to `.env` in both `frontend` and `backend` directories:

### Frontend (`frontend/.env.example`)
```env
VITE_BACKEND_URL=
VITE_RAZORPAY_KEY_ID=
VITE_ADMIN_URL=
```

### Backend (`backend/.env.example`)
```env
PORT=4000
MONGODB_URI=
JWT_SECRET=
ADMIN_EMAIL=
ADMIN_PASSWORD=
CLOUDINARY_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_SECRET_KEY=
STRIPE_SECRET_KEY=
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
REDIS_URL=
```

---

## 📁 High-Level Folder Structure

```
/
├── admin/               # React Vite Admin Management Dashboard
├── backend/             # Express.js REST API & Mongoose/Redis connectors
├── frontend/            # React 19 TypeScript Storefront App
│   ├── src/
│   │   ├── components/  # Page components & /ui primitives catalog (23 primitives)
│   │   ├── context/     # Global ShopContext provider
│   │   ├── pages/       # Lazy-loaded page routes (Home, Collections, Product, etc.)
│   │   └── hooks/       # Custom React hooks (useShop)
├── docker-compose.yml   # Container orchestration configuration
└── render.yaml          # Render deployment manifest
```

---

## 📚 Dedicated Documentation Links

* 🏗️ **[System Architecture](ARCHITECTURE.md):** Topology, state management, lazy loading, and payment sequence diagrams.
* 🔌 **[API Documentation](API.md):** Complete REST API endpoints, JSON payloads, and error formats.
* 🎨 **[Design System](DESIGN_SYSTEM.md):** Design tokens, color palettes, and 23 UI primitives guide.
* 🚀 **[Deployment Guide](DEPLOYMENT.md):** Docker, Nginx, Render, Vercel, MongoDB Atlas, and Cloudinary deployment steps.
* 🤝 **[Contributing Guidelines](CONTRIBUTING.md):** Development workflows, design system composition rules, and PR standards.
* 📜 **[Changelog](CHANGELOG.md):** Version release history (v1.0.0).

---

## 👤 Author & License

**Sk Asif Ahmed**
* **Portfolio:** [skasifahmed.dev](https://skasifahmed.dev)
* **LinkedIn:** [linkedin.com/in/skasifahmed](https://linkedin.com/in/skasifahmed)
* **GitHub:** [@Asiff07](https://github.com/Asiff07)

Distributed under the [MIT License](LICENSE).