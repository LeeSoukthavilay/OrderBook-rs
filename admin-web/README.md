# admin-web

Admin UI for the trading platform. MVP 0 — Service Status Grid.

## Dev

```bash
npm install
npm run dev
# open http://localhost:5173
```

Vite proxies `/api` and `/healthz` to `admin-api` (default `http://localhost:8008`).
Override with `VITE_ADMIN_API_TARGET=http://admin-api:8008` in Docker.

## Build

```bash
npm run build
npm run preview
```