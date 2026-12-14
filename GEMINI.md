# Project Context: TransferYA

## 1. Overview & Architecture
- **Propósito:** Plataforma B2B antifraude y verificación en tiempo real de pagos entrantes (Nequi, DaviPlata, Bre-B y Bancolombia) para comercios en Colombia, con alertas WhatsApp, panel PWA sonoro (`Pantalla Mostrador POS`), página puente `/go`, cobros y conciliación automatizada (Nequi Dogfooding).
- **Canales de ingesta:**
  1. App Android nativa `TransferYA Centinela` (`android/`) vía `NotificationListenerService` + firma HMAC-SHA256 + `FCM High-Priority` ("Soundbox en la nube").
  2. Respaldo Cloud ($0 COP) vía Cloudflare Email Workers (`workers/email-router/`) + `/api/v1/webhooks/inbound-email`.
  3. Webhook para Atajos de iPhone (`/api/v1/webhooks/ios-shortcut`).
- **Restricción crítica de producción:** Hay comercios pagos activos. Trabajar siempre en rama `dev`; **NUNCA** modificar ni hacer push a `main` sin autorización explícita (Vercel despliega `main` a `www.transferya.app`).

## 2. Tech Stack Real
- **Web / PWA (`public/`):** HTML/JS Vanilla + Tailwind CSS v3 (`tailwindcss` CLI) + Supabase JS v2 (CDN) + Service Worker (`public/sw.js`). *(No usa React ni Next.js).*
- **Backend (`api/`, `src/`):** Node.js 20 + TypeScript (`NodeNext` ESM) en **Vercel Hobby** (**máximo 12 archivos `.ts` en `api/`**). *(No usa Next.js API Routes ni Supabase Edge Functions).*
- **Base de datos y Auth:** Supabase (PostgreSQL) con RLS + adaptador REST en `src/backend/supabase/repository.ts`.
- **App Nativa (`android/`):** Kotlin (`minSdk 26`, `targetSdk 36`), Gradle `8.11.1`, JUnit 5, `firebase-messaging:24.1.0`.
- **Integraciones:** Meta WhatsApp Cloud API, Firebase Cloud Messaging HTTP v1, Cloudflare Email Workers, Web Push (`web-push`). *(No existe Wompi).*
- **Package Manager:** `npm` (`package-lock.json`).

## 3. Directory Map (Do NOT scan the full repo; use these paths)
- `api/` — Exactamente **12** Serverless Functions Vercel (`/api/health`, `/api/v1/qr-events`, `/api/v1/devices/[action]`, `/api/v1/merchants/[action]`, `/api/v1/webhooks/*`, `/api/v1/push/*`, `/api/v1/admin/subscriptions`, `/api/v1/cron/trial-reminders`).
- `public/` — PWA estática (`index.html`, `sw.js`, `go.html`, `landing.html`, `admin.html`, `calculadora.html`, `sticker.html`, `css/app.css`).
- `src/domain/` — Reglas puras sin I/O (`parser/`, `idempotency/`, `routing/`, `closing/`, `onboarding/`).
- `src/backend/` — Orquestador y adaptadores (`pipeline/`, `webhook/`, `heartbeat/`, `push/`, `billing/`, `admin/`, `auth/`, `enrollment/`, `devices/`, `merchants/`, `supabase/`).
- `src/config/plans.ts` — Fuente única de verdad (SSOT) de planes, cupos, add-ons y trial.
- `src/whatsapp/` y `src/protocol/` — Cliente WhatsApp Cloud API y firma/verificación HMAC-SHA256.
- `android/` — Código Kotlin de `TransferYA Centinela`, `AndroidManifest.xml`, `build.gradle.kts` y tests JUnit 5.
- `workers/email-router/` — Cloudflare Email Worker para Respaldo Gmail.
- `supabase/migrations/` y `docs/db/schema.sql` — Esquema PostgreSQL y políticas RLS.
- `docs/adr/` y `GLOSSARY.md` — ADRs de arquitectura y vocabulario del dominio.

## 4. Essential Commands (Windows PowerShell 5.1)
- Usar `;` en lugar de `&&`; evitar `head`, `tail` y `grep`.
- **Dev server:** `npm run dev` (o `npm run start`)
- **Typecheck:** `npm run typecheck`
- **Build CSS + TS:** `npm run build`
- **Tests Backend / PWA:** `npx vitest run --pool=forks`
- **Tests Android:** `Push-Location android; .\gradlew.bat testDebugUnitTest --no-daemon; Pop-Location`

## 5. Coding Standards & Business Guardrails
- **Seguridad y Secretos:** Nunca exponer `SUPABASE_SERVICE_ROLE_KEY`, `FIREBASE_SERVICE_ACCOUNT_JSON` ni subir `android/google-services.json` o `*.keystore`. Respetar RLS y validar propiedad por `merchant_id` / `owner_id`.
- **Conteo válido de pagos:** En el panel (`public/index.html`), `VALID_PAYMENT_STATUSES` incluye `PROCESSED`, `DISPATCH_FAILED` y `ROUTING_FAILED` con `amount > 0` (incluye Stale Alerts entre 90s y 30 min; excluye `DUPLICATE_PAYMENT`, `IGNORED_NON_PAYMENT`, `IGNORED_EXPIRED`, `RECEIVED` y `PROCESSING`).
- **Parsers (anti-egresos):** Mantener la doble barrera (negativa + positiva obligatoria de ingreso) en `src/domain/parser/email-parser.ts`, `engine.ts` y `VoiceAlertManager.kt` sin romper ventas reales de Nequi Negocios, DaviPlata o Bancolombia.
- **Planes (SSOT `@src/config/plans.ts`):** Emprendedor `$29.900`, Negocio `$49.900`, Pro Multi-Caja `$89.900` COP/mes (anual: paga 10 meses, recibe 12; Trial 7 días sin tarjeta / 150 alertas).
- **Cambios mínimos:** No refactorizar código ajeno ni modificar texto/estilos no solicitados.

## 6. Token & Context Efficiency Rules
- **Búsqueda previa:** Ubicar símbolos con `Select-String` antes de leer archivos. Nunca leer `public/index.html` completo (>14.000 líneas); usar rangos acotados (`StartLine`/`EndLine` <150 líneas) y validar con `gmail-filter-xml.test.ts` tras editarlo.
- **No escanear generados:** Ignorar `node_modules/`, `dist/`, `android/build/` y `android/.gradle/`.
- **Salidas filtradas:** Reducir salidas largas de terminal (`Select-String`, `Select-Object -First/-Last`).
- **Respuestas concisas:** Responder en español, directo al punto y sin repetir bloques extensos de código ya escritos.
