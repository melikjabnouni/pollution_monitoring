# Pollution Monitoring System

A full-stack industrial pollution monitoring platform for Tunisian industrial sites, built in compliance with **Décret n° 2018-928 (Annexe 1)**. The system covers the entire pipeline from hardware sensor nodes (ESP32) through an MQTT broker, a Node.js/Express API, a Python AI microservice, to a React dashboard.

---

## Table of Contents

- [Overview](#overview)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Modules](#modules)
  - [Backend](#backend)
  - [Frontend](#frontend)
  - [IoT Firmware](#iot-firmware)
  - [AI Microservice](#ai-microservice)
- [Data Flow](#data-flow)
- [API Reference](#api-reference)
- [RBAC — Roles & Permissions](#rbac--roles--permissions)
- [KPI Calculations](#kpi-calculations)
- [Environment Variables](#environment-variables)
- [Getting Started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [1. Backend](#1-backend)
  - [2. Frontend](#2-frontend)
  - [3. AI Microservice](#3-ai-microservice)
  - [4. IoT Firmware](#4-iot-firmware)
  - [5. Simulator (no hardware)](#5-simulator-no-hardware)
- [Docker](#docker)
- [Database Seeding](#database-seeding)
- [Scripts Reference](#scripts-reference)
- [Testing](#testing)
- [License](#license)

---

## Overview

The system monitors six regulated pollutants — **CO₂, NOx, SO₂, PM2.5, PM10, COV** — plus **temperature and humidity**, across multiple industrial zones (e.g., cement plants in Gabès/Sfax). It provides:

- **Real-time readings** from physical ESP32 sensor nodes or a software simulator, published over MQTT.
- **Automated alert engine** that fires threshold-based and AI-detected anomaly alerts.
- **4 environmental KPIs** (TD, EMJ, IPE, RCO2) calculated per *Décret 2018-928*.
- **AI module** — a 4-hour LSTM forecast and Isolation Forest anomaly detection.
- **Compliance reports** exportable as PDF and CSV.
- **Role-based access control** with 5 hierarchical roles.
- **Live WebSocket push** to keep the dashboard up-to-date without polling.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                      Industrial Site (ESP32 nodes)                  │
│  MH-Z19B · MQ-136 · MQ-131 · SGP30 · SDS011 · DHT22               │
│               ↓  MQTT QoS 1  (emissions/<zone>/<type>)             │
└──────────────────────────┬──────────────────────────────────────────┘
                           │
              ┌────────────▼────────────┐
              │   Mosquitto MQTT Broker  │  :1883
              └────────────┬────────────┘
                           │
              ┌────────────▼────────────────────────────┐
              │        Node.js / Express Backend         │  :5000
              │  mqttService → ReadingService → MongoDB  │
              │  AlertService · KPIService · ReportSvc   │
              │  WebSocket push (/ws)                    │
              └──────┬─────────────────────┬────────────┘
                     │  REST + WS           │  HTTP /predict /detect
              ┌──────▼──────┐   ┌──────────▼─────────────────┐
              │  React SPA  │   │  Python FastAPI AI Service  │
              │ EmissionsIQ │   │  LSTM 4h + Isolation Forest │
              │   :3000     │   │  :8000                      │
              └─────────────┘   └────────────────────────────┘
```

**Database:** MongoDB (Mongoose 9)  
**Message broker:** Eclipse Mosquitto  
**Hardware alternative:** Node.js simulator (`backend/simulator.js`)

---

## Project Structure

```
pollution_monitoring/
├── backend/              # Node.js / Express API
│   ├── config/           # DB, JWT, AI config
│   ├── controllers/      # Route handlers
│   ├── dtos/             # Request/response DTOs
│   ├── middleware/       # Auth, RBAC, validation, error handling
│   ├── migrations/       # One-time DB migration scripts
│   ├── models/           # Mongoose schemas
│   ├── repositories/     # DB query abstraction layer
│   ├── routes/           # Express routers
│   ├── schedulers/       # node-cron KPI aggregation jobs
│   ├── scripts/          # Utility scripts (align sensors, IA forecast)
│   ├── services/         # Business logic (MQTT, Reading, Alert, KPI, AI, WS, Report)
│   ├── utils/            # Helpers
│   ├── simulator.js      # IoT data simulator (dev/testing)
│   ├── server.js         # Application entry point
│   └── package.json
├── frontend/             # React / TypeScript SPA
│   ├── src/
│   │   ├── components/   # UI, charts, KPI, alerts, layout
│   │   ├── features/     # Domain modules (auth, kpi, alerts, sites, ws…)
│   │   ├── lib/          # Axios, RBAC, constants, utils, Zod schemas
│   │   ├── pages/        # Route-level pages (lazy-loaded)
│   │   ├── routes/       # Route config + guards
│   │   └── store/        # Zustand global state
│   ├── docker/           # Nginx config
│   ├── Dockerfile
│   ├── docker-compose.yml
│   └── package.json
├── ia/                   # Python AI microservice
│   ├── notebooks/        # Training notebooks (01–06)
│   ├── models/           # Trained model files (keras / pkl)
│   ├── scripts/          # Retrain, evaluate, test scripts
│   ├── api.py            # FastAPI entry point
│   ├── inference.py      # LSTM inference
│   ├── if_inference.py   # Isolation Forest inference
│   └── requirements.txt
├── iot/                  # ESP32 PlatformIO firmware
│   ├── src/main.cpp      # Firmware entry point
│   ├── include/          # config.h, pins.h, sensors.h
│   └── platformio.ini
└── testing/              # Testing guides + seed/simulation scripts
```

---

## Modules

### Backend

**Stack:** Node.js 20, Express 5, Mongoose 9, MongoDB, mqtt.js 5, ws 8, jsonwebtoken 9, bcryptjs, node-cron, Puppeteer, Chart.js (server-side), xlsx, csv-writer

**Entry point:** `backend/server.js`

Startup sequence: connect to MongoDB → start HTTP server → start MQTT service → initialize WebSocket → start KPI broadcaster (every 5s) → start KPI cron schedulers.

**Key services:**

| Service | Responsibility |
|---|---|
| `mqttService` | Subscribes to `emissions/#`, routes messages to ReadingService or WebSocket |
| `ReadingService` | Validates readings, persists to MongoDB, triggers alert engine |
| `AlertService` | Threshold-based and anomaly alert generation |
| `KPIService` | Computes TD, EMJ, IPE, RCO2 per Décret 2018-928 |
| `AIService` | HTTP client calling the Python microservice |
| `websocketService` | Real-time push to frontend clients |
| `kpiBroadcaster` | Streams KPI snapshots to all WS clients every 5 s |
| `ReportService` | Generates PDF and CSV compliance reports (Puppeteer + Chart.js) |
| `kpiScheduler` | node-cron jobs for automatic KPI aggregation (hourly/daily/monthly) |

**MongoDB models:**

| Model | Description |
|---|---|
| `User` | Application user with role and site/zone scope |
| `Industrie` | Root of the hierarchy |
| `Site` | Belongs to an Industrie |
| `Zone` | Belongs to a Site (e.g. Zone-Four, Zone-Broyage) |
| `SensorNode` | ESP32 unit, linked to a Zone |
| `Sensor` | Individual sensor on a SensorNode |
| `Polluant` | Pollutant catalog with VLE (regulatory limit) and warning threshold |
| `Reading` | Raw sensor measurement |
| `Alert` | Triggered alert (Threshold / SensorFault / Anomaly / Forecast) |
| `AggregateData` | Pre-computed daily/monthly KPI aggregates |
| `ThresholdConfig` | Site/zone-level VLE overrides |
| `SiteConfig` | Site settings (airflow Nm³/s, pollutant weights, CO2 targets) |
| `Report` | Generated report metadata and file path |
| `RefreshToken` | JWT refresh tokens |
| `LstmForecast` | LSTM prediction results persisted per zone |
| `AnomalyDetection` | Isolation Forest results persisted per zone |
| `IARetrainJob` | Scheduled/manual retraining jobs |
| `IADatasetSnapshot` | Dataset snapshots for retraining |

**Hierarchy:** `Industrie → Site → Zone → SensorNode → Sensor → Reading`

---

### Frontend

**Stack:** React 18, TypeScript 5, Vite 5, Tailwind CSS 3, React Router v6, TanStack Query 5, Zustand 4, Axios, React Hook Form + Zod, Chart.js 4, Lucide React

**App name:** *EmissionsIQ Dashboard*

**Pages:**

| Route | Page | Minimum permission |
|---|---|---|
| `/overview` | Real-time KPI dashboard | `VIEW_KPI` |
| `/alerts` | Alert list + acknowledge | `VIEW_ALERTS` |
| `/history` | Pollutant history charts | `VIEW_KPI` |
| `/compliance` | Regulatory compliance table | `VIEW_COMPLIANCE` |
| `/ai` | LSTM forecast + anomaly detection | `VIEW_AI` |
| `/reports` | Report generation + approval | `GENERATE_REPORT` |
| `/config` | Site/threshold configuration | `SUPER_ADMIN` |
| `/users` | User management | `VIEW_ALL_USERS` |
| `/approvals` | Report approval workflow | `SUPER_ADMIN` |
| `/industries` | Industry/site management | `VIEW_ALL_SITES` |

**Real-time:** `WebSocketProvider` wraps the app, maintains a persistent connection to `/ws`, and applies incoming events directly to the TanStack Query cache — no polling.

---

### IoT Firmware

**Target hardware:** ESP32 DevKit V1  
**Build system:** PlatformIO + Arduino framework  
**MQTT library:** `marvinroger/AsyncMqttClient` (QoS 1 with PUBACK)

**Sensor matrix:**

| Sensor | Pollutant | Interface | Publish interval |
|---|---|---|---|
| MH-Z19B | CO₂ | UART (Serial2) | 10 s |
| MQ-136 | SO₂ | ADC GPIO33 + divider | 30 s |
| MQ-131 | NOx | ADC GPIO34 + divider | 30 s |
| SGP30 | COV/TVOC | I²C | 30 s |
| SDS011 | PM2.5 + PM10 | UART (Serial1) | 15 s |
| DHT22 | Temp + Humidity | 1-wire GPIO4 | 10 s |

**Topic format:** `emissions/<NODE_ZONE>/<sensorType>`  
**Example:** `emissions/Zone-A/SO2`

**Payload (JSON):**
```json
{
  "sensorType": "SO2",
  "model": "MQ-136",
  "zone": "Zone-A",
  "nodeName": "Station-Sfax-01",
  "value": 245.3,
  "rawValue": 1.82,
  "unit": "mg/Nm³",
  "level": "normal",
  "timestamp": "2026-07-27T09:00:00Z",
  "isValid": true,
  "rssi": -62
}
```

Configuration is split between `include/config.h` (node ID, zone, MQTT broker IP, calibration coefficients) and `include/secrets.h` (WiFi credentials — gitignored, use `secrets.example.h` as a template).

---

### AI Microservice

**Stack:** Python 3.11, FastAPI, uvicorn, TensorFlow 2.16, scikit-learn, NumPy, pandas

**Endpoints:**

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Model load status |
| `POST` | `/predict` | LSTM 4-hour forecast |
| `POST` | `/detect` | Isolation Forest anomaly detection |

**LSTM model** (`model_lstm_4h.keras`): takes a 48-hour lookback matrix of multi-pollutant readings and outputs 4-hour-ahead concentration predictions per pollutant.

**Isolation Forest model** (`model_isolation_forest.pkl`): detects unusual multi-pollutant co-occurrence patterns in real-time readings.

Training notebooks are in `ia/notebooks/` (01 through 06). Retrain scripts are in `ia/scripts/`.

---

## Data Flow

```
Sensor reads → ESP32 firmware (or simulator.js)
  → MQTT publish QoS 1 → emissions/<zone>/<type>
    → Mosquitto broker
      → mqttService.js subscribes emissions/#
        ├── ENV (TEMPERATURE/HUMIDITY): broadcast via WebSocket → frontend
        └── Pollutant: resolve Sensor + Polluant from MongoDB
              → ReadingService.ingestReading()
                ├── validate → save Reading to MongoDB
                ├── AlertService: compare vs VLE / warningThreshold → create Alert
                └── WebSocket broadcast → frontend updates live
```

KPI cron schedulers aggregate readings daily and monthly. The KPI broadcaster pushes live KPI snapshots to all connected dashboard clients every 5 seconds.

---

## API Reference

All endpoints are prefixed with `/api`. Protected routes require `Authorization: Bearer <token>`.

| Prefix | Resource |
|---|---|
| `/api/auth` | Login, register, refresh, logout |
| `/api/users` | User management |
| `/api/industries` | Industry CRUD |
| `/api/sites` | Site management |
| `/api/zones` | Zone management |
| `/api/sensor-nodes` | SensorNode CRUD |
| `/api/sensors` | Sensor CRUD |
| `/api/polluants` | Pollutant catalog |
| `/api/readings` | Reading queries (live + history) |
| `/api/alerts` | Alert list, acknowledge |
| `/api/kpi` | KPI calculation (TD / EMJ / IPE / RCO2) |
| `/api/ia` | AI inference proxy (LSTM + IF) |
| `/api/reports` | Report generation and download |
| `/api/thresholds` | Threshold configuration |
| `/api/site-config` | Site-level settings |

**Response envelope:**
```json
// Success
{ "success": true, "data": { ... } }

// Error
{ "success": false, "message": "..." }
```

---

## RBAC — Roles & Permissions

Five hierarchical roles (highest → lowest): `SUPER_ADMIN > HEAD_SUPERVISOR > SITE_SUPERVISOR > AUDITOR > OPERATOR`

| Permission | SUPER_ADMIN | HEAD_SUPERVISOR | SITE_SUPERVISOR | AUDITOR | OPERATOR |
|---|:---:|:---:|:---:|:---:|:---:|
| Manage industries/sites | ✅ | ✅ | — | — | — |
| Manage nodes/sensors | ✅ | ✅ | ✅ | — | — |
| Configure VLE thresholds | ✅ | — | — | — | — |
| View live data & KPIs | ✅ | ✅ | ✅ | — | ✅ |
| View history | ✅ | ✅ | ✅ | ✅ | ✅ |
| Acknowledge alerts | ✅ | ✅ | ✅ | — | ✅ |
| Generate reports | ✅ | ✅ | ✅ | ✅ | — |
| Approve reports | — | — | — | ✅ | — |
| View AI module | — | ✅ | ✅ | ✅ | ✅ |
| Trigger AI pipelines | ✅ | ✅ | — | — | — |

`OPERATOR` access is further scoped to their assigned zone only (`checkZone` middleware).

---

## KPI Calculations

All four KPIs are defined by *Décret tunisien n° 2018-928, Annexe 1*.

| KPI | Formula | Target |
|---|---|---|
| **TD** — Taux de Dépassement | `(N_breach / N_total) × 100` | ≤ 2 % / month |
| **EMJ** — Émission Massique Journalière | `C_avg × Q_air × 86400 × 10⁻⁶` (kg/day) | −10 % / quarter |
| **IPE** — Indice de Performance Environnementale | `100 × Σ(w_p × score_p) / P` (score 0–100) | ≥ 95 / month |
| **RCO2** — Réduction CO₂ | `(EMJ_ref − EMJ_current) / EMJ_ref × 100` | ≥ +5 % / quarter |

Pollutant weights and airflow (`Q_air`) are configured per site via `SiteConfig`. VLE values are stored in `Polluant.regulatoryLimit` and can be overridden per site/zone in `ThresholdConfig`.

---

## Environment Variables

### Backend (`backend/.env`)

| Variable | Default | Description |
|---|---|---|
| `MONGO_URI` | `mongodb://localhost:27017/pollution_db` | MongoDB connection string |
| `MQTT_BROKER` | `mqtt://localhost:1883` | Mosquitto broker URL |
| `JWT_SECRET` | — | **Required.** JWT signing secret |
| `JWT_REFRESH_SECRET` | — | Refresh token secret |
| `PORT` | `5000` | HTTP server port |
| `FRONTEND_URL` | — | Frontend origin for CORS |
| `IA_API_URL` | `http://localhost:8000` | Python AI microservice URL |
| `DEBUG_MQTT` | `true` | Verbose per-message MQTT logs |
| `NODE_ENV` | `development` | `production` tightens rate limits |
| `SIM_INTERVAL_MS` | `10000` | Simulator publish interval (ms) |

### Frontend (`frontend/.env.local`, copy from `.env.example`)

| Variable | Default | Description |
|---|---|---|
| `VITE_API_URL` | `http://localhost:5000` | Backend base URL |
| `VITE_WS_URL` | derived | Explicit WebSocket URL |
| `VITE_ENABLE_DEVTOOLS` | `false` | React Query devtools |

### IoT (`iot/include/secrets.h`, copy from `secrets.example.h`)

| Constant | Description |
|---|---|
| `WIFI_SSID` | WiFi network name |
| `WIFI_PASSWORD` | WiFi password |
| `MQTT_BROKER` | IP address of the Mosquitto server |

---

## Getting Started

### Prerequisites

- **Node.js** 20+
- **npm** 10+
- **Python** 3.11+
- **MongoDB** 6+ (running locally or via Atlas)
- **Eclipse Mosquitto** MQTT broker
- **PlatformIO** (for IoT firmware, optional if using simulator)

### 1. Backend

```bash
cd backend
cp .env.example .env        # create if not present; fill in MONGO_URI and JWT_SECRET
npm install
npm run init                # seed DB: industries, sensors, users, thresholds, KPI config
npm start                   # starts on :5000
```

### 2. Frontend

```bash
cd frontend
cp .env.example .env.local  # adjust VITE_API_URL if needed
npm install
npm run dev                  # dev server on :3000 with HMR
```

For a production build:

```bash
npm run build
npm run preview
```

### 3. AI Microservice

```bash
cd ia
python -m venv .venv
source .venv/bin/activate    # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn api:app --host 0.0.0.0 --port 8000
```

Train the models first if `ia/models/` is empty — run notebooks `01` through `06` in order, or use the retrain scripts:

```bash
python scripts/retrain_lstm.py
python scripts/retrain_if.py
```

### 4. IoT Firmware

```bash
cd iot
cp secrets.example.h include/secrets.h   # fill in WiFi credentials and MQTT broker IP
# Open in PlatformIO (VS Code extension or CLI)
pio run --target upload
```

Calibrate the MQ sensors (MQ-136, MQ-131) in clean air for ≥ 24 h before use. See `include/config.h` for R0 and coefficient constants.

### 5. Simulator (no hardware)

The simulator replaces physical ESP32 nodes — it reads SensorNodes from MongoDB and publishes realistic MQTT readings to all zones.

```bash
cd backend
node simulator.js           # mixed mode (per-zone realistic profiles)
node simulator.js normal    # all readings compliant
node simulator.js warning   # readings approaching VLEs
node simulator.js critical  # all readings above VLE
```

---

## Docker

The frontend includes a Docker setup that serves the production build via Nginx and proxies `/api` and `/ws` to the backend container.

```bash
cd frontend
docker compose up --build
```

The backend is expected at `backend:5000` inside the Docker network. Adjust `docker/nginx.conf` and `docker-compose.yml` if the backend runs elsewhere.

```bash
# Frontend only
docker build -t emissionsiq/frontend:latest .
docker run -p 3000:80 emissionsiq/frontend:latest
```

---

## Database Seeding

Run these in order for a clean setup:

```bash
cd backend
node init-fresh.js        # industries, sites, zones, sensor nodes, sensors, pollutants
node init-users.js        # default users for each role
node init-thresholds.js   # regulatory VLE threshold configs
node init-kpi-config.js   # site config (airflow, pollutant weights, CO2 targets)
```

Or use the combined shortcut: `npm run init`

For migration after schema changes:

```bash
node migrations/migrate-sensornode-zone.js   # migrate zone string → ObjectId ref
node migrations/update-polluant-limits.js    # update VLE values
node migrations/add-pm10.js                  # add PM10 pollutant + sensors
```

---

## Scripts Reference

### Backend

| Script | Command | Description |
|---|---|---|
| `npm start` | `node server.js` | Start API server |
| `npm run simulate` | `node simulator.js` | Run IoT simulator (mixed mode) |
| `npm run simulate:normal` | `node simulator.js normal` | All readings compliant |
| `npm run simulate:warning` | `node simulator.js warning` | Near-VLE readings |
| `npm run simulate:critical` | `node simulator.js critical` | Force all critical |
| `npm run monitor` | `node mqtt-monitor.js` | Debug MQTT messages |
| `npm run init` | all init scripts | Full fresh DB setup |
| `npm run ia:forecast` | `node scripts/run-ia-forecast.js` | Manually trigger LSTM forecast |
| `npm run demo:report` | `node demo-report.js` | Generate a demo PDF report |

### AI

| Script | Description |
|---|---|
| `python scripts/retrain_lstm.py` | Retrain the LSTM model |
| `python scripts/retrain_if.py` | Retrain the Isolation Forest model |
| `python scripts/evaluate_models.py` | Evaluate model performance |
| `python scripts/test_api_predict.py` | Test LSTM inference endpoint |

### Frontend

| Script | Description |
|---|---|
| `npm run dev` | Vite dev server with HMR |
| `npm run build` | TypeScript check + production build |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run test` | Vitest (unit + component) |
| `npm run test:coverage` | Vitest with coverage report |
| `npm run test:e2e` | Playwright end-to-end tests |
| `npm run format` | Prettier (Tailwind class sorting) |

---

## Testing

**Backend tests:** `backend/tests/` — run with `npm test` inside `backend/`.

**Frontend unit/component tests:** Vitest + Testing Library (`npm run test`). MSW is used to mock API calls.

**Frontend E2E tests:** Playwright (`npm run test:e2e`). Configure the target URL in `playwright.config.ts`.

**Integration testing:** See `testing/README.md` and `testing/QUICKSTART.md` for a guided workflow using the seed and multi-simulator scripts in `testing/scripts/`.

---

## License

Proprietary — internal environmental compliance tooling.  
Contact the project maintainers before redistribution or reuse.
