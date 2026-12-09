# WhatsLandlord Backend Architecture & Integration Overview

**Live Base URL (Railway):** `https://whatslandlord-backend-production.up.railway.app/api/v1`  
**Health Check:** `GET /api/v1/health`  
**Postman Collection:** Attach `./WhatsLandlord_API_Postman_Collection.json` (Postman v2.1)

---

## 1. Architecture & Technology Stack
- **Runtime & Framework:** Node.js + TypeScript + Express.js (`src/app.ts`, `src/server.ts`)
- **Database & ORM:** MySQL with Prisma ORM (`@prisma/client` / `prisma/schema.prisma`)
- **Real-Time Communication:** Socket.IO (authenticated via JWT access token, scoped to `companyId` and conversations)
- **Scheduled Automation:** `node-cron` (monthly rent invoices, late fees)
- **Validation & Security:** Zod schemas, Helmet, CORS, Express Rate Limit (`authRateLimiter` + `globalRateLimiter`), Bcrypt (`passwordHash`), Cloudinary (document/image uploads)
- **Hosting:** Railway

---

## 2. Authentication & Authorization Mechanism
- **Login:** `POST /api/v1/auth/login` with `{ "email": "...", "password": "..." }`
  - Returns `data.accessToken`, `data.refreshToken`, and `data.user` (`id`, `email`, `roleName`, `companyId`, `isPrimary`, `permissions`).
- **Token Refresh:** `POST /api/v1/auth/refresh` with `{ "refreshToken": "..." }`
- **Request Header:** `Authorization: Bearer <accessToken>` on all protected endpoints.
- **Multi-Tenant & Role Isolation (`src/middlewares/auth.middleware.ts`):**
  - Every authenticated request decodes the JWT, resolves `companyId` (plus `tenantId` / `ownerId` / `staffId` if applicable), and runs inside `tenantContext`.
  - Roles: `Super Admin`, `Property Manager`, `Co-Manager`, `Owner`, `Tenant`, `Maintenance Staff`, `Vendor`.

---

## 3. Core Database Relationships & Entity Identifiers
All primary IDs are **UUID strings** (`@id @default(uuid())`):

- `Company (id)`
  - `-> Owner (id, companyId, email)`
  - `-> Property (id, ownerId, companyId, status)`
    - `-> Building (id, propertyId)`
    - `-> Unit (id, propertyId, buildingId, unitNumber, status, rentAmount)`
      - `-> Tenant (id, unitId, companyId, email, phone, status)`
      - `-> Lease (id, propertyId, unitId, tenantId, status, startDate, endDate, rentAmount)`
        - `-> RentPayment (id, tenantId, propertyId, unitId, leaseId, amount, status)`
  - `-> Invoice (id, tenantId, propertyId, unitNumber, dueDate, amount, paidAmount, balance, status)`
  - `-> ServiceRequest (id, propertyId, unitNumber, tenantId, vendor/technician fields, category, priority, status)`
  - `-> WorkOrder (id, propertyId, vendorId, title, description, priority, status)`
  - `-> Vendor (id, companyName, contactName, email, phone, serviceType, companyId)`
  - `-> Conversation (id, companyId)` -> `ConversationParticipant` -> `ChatMessage`

*(Note: Soft-deleted records are archived in `restore_bin` and excluded from active API queries via `getSoftDeletedSets`.)*

---

## 4. Core Endpoints Reference

### Tenants
- `GET /api/v1/tenants` — List active tenants for the company
- `GET /api/v1/tenants/:id` — Tenant details, leases, invoices, balance due
- `POST /api/v1/tenants` — Create tenant (Zod validated)
- `PUT /api/v1/tenants/:id` — Update tenant / unit assignment
- `DELETE /api/v1/tenants/:id` — Permanently delete (soft-delete UI uses `POST /api/v1/restore-bin`)

### Properties & Units
- `GET /api/v1/properties` / `GET /api/v1/properties/:id`
- `POST /api/v1/properties` / `PUT /api/v1/properties/:id` / `DELETE /api/v1/properties/:id`
- `GET /api/v1/units` / `GET /api/v1/units/:id`
- `POST /api/v1/units` / `POST /api/v1/units/create-occupied` / `PUT /api/v1/units/:id` / `DELETE /api/v1/units/:id`
- `POST /api/v1/units/:id/assign-tenant`

### Appliances (Important Note)
- There is **no dedicated `/appliances` database model or CRUD endpoint** in the current backend.
- Currently, `"Appliance"` is used as a ticket `category` within Service Requests and AI troubleshooting (`POST /api/v1/service-requests/troubleshoot`).
- If Hetzner AI Receptionist needs unit-level appliance records (brand, model, serial number, warranty), we can add an `Appliance` model linked to `Property` and `Unit` once the required fields are confirmed.

### Maintenance Tickets
- **Service Requests:**
  - `GET /api/v1/service-requests` / `GET /api/v1/service-requests/:id`
  - `POST /api/v1/service-requests` / `PUT /api/v1/service-requests/:id` / `DELETE /api/v1/service-requests/:id`
  - `POST /api/v1/service-requests/troubleshoot`
  - `POST /api/v1/service-requests/auto-assign`
- **Work Orders:**
  - `GET /api/v1/work-orders` / `GET /api/v1/work-orders/:id`
  - `POST /api/v1/work-orders` / `PUT /api/v1/work-orders/:id` / `DELETE /api/v1/work-orders/:id`
- **Tenant Portal Maintenance:**
  - `GET /api/v1/portal/tenant/maintenance` / `POST /api/v1/portal/tenant/maintenance`

### Vendors
- `GET /api/v1/vendors`
- `POST /api/v1/vendors`
- `PUT /api/v1/vendors/:id`
- `DELETE /api/v1/vendors/:id`

### Existing Communication, Chat & AI (Avoid Duplication)
- `GET /api/v1/chat/contacts`
- `GET /api/v1/chat/conversations` / `POST /api/v1/chat/conversations/init`
- `GET /api/v1/chat/conversations/:conversationId/messages` / `POST /api/v1/chat/conversations/:conversationId/messages`
- `POST /api/v1/portal/tenant/ai-concierge` & `POST /api/v1/portal/tenant/lease/ai-qa`

---

## 5. Restricted Integration Test Account
- **Base URL:** `https://whatslandlord-backend-production.up.railway.app/api/v1`
- **Role:** Property Manager (isolated company scope via `companyId`)
- **Email:** `[INSERT TEST ACCOUNT EMAIL]`
- **Password:** `[INSERT TEST ACCOUNT PASSWORD]`

---

## 6. Proposed Railway <-> Hetzner Integration Contract (Calling, Messaging & AI Receptionist)
1. **System of Record (Railway Backend):** Manages Companies, Properties, Units, Tenants, Vendors, Leases, Billing, Maintenance Tickets, and internal Chat.
2. **Telecom & AI Engine (Hetzner):** Manages Voice Calling, Phone Number Assignment, SMS/MMS gateway, Call Recordings, and AI Receptionist.
3. **Sync Flow:**
   - **Caller / Tenant Lookup (Hetzner -> Railway):** Hetzner calls Railway REST endpoints (`/tenants`, `/properties`, `/units`, `/service-requests`, `/vendors`) using a scoped auth token (or we can add a dedicated `X-Integration-Key` / service endpoint + `/tenants/by-phone` lookup).
   - **Ticket Creation & Call/SMS Sync (Hetzner -> Railway):** AI Receptionist creates maintenance tickets via `POST /api/v1/service-requests`; call logs, recordings, missed calls, and SMS delivery statuses can post to a Railway webhook endpoint (`POST /api/v1/integrations/hetzner/webhook`) so Web & Mobile apps display unified logs.
   - **Outbound UI Actions (Web/Mobile -> Hetzner):** Phone Numbers assignment UI, outbound calling, and outbound SMS/WhatsApp triggers in Web & Mobile apps call your Hetzner endpoints cleanly alongside our existing internal chat (`/api/v1/chat/*`).

