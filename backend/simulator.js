/**
 * ============================================================
 * REAL-TIME IoT SIMULATOR
 * ============================================================
 * Publishes sensor readings to MQTT broker every 10 seconds
 * for all SensorNodes in the database.
 *
 * Topic format: emissions/<zone>/<pollutantType>
 * Payload: { sensorType, model, value, unit, zone, timestamp, isValid }
 *
 * Usage:
 *   node simulator.js           (mixed — per-pollutant levels as defined in POLLUTANT_BEHAVIOR)
 *   node simulator.js mixed     (same as above)
 *   node simulator.js normal    (shift all levels down — all compliant)
 *   node simulator.js warning   (shift all levels up one step)
 *   node simulator.js critical  (force all to critical)
 *
 * npm run simulate
 * ============================================================
 */

"use strict";
require("dotenv").config();
const mqtt   = require("mqtt");
const mongoose = require("mongoose");

const SensorNode = require("./models/SensorNode");
const Sensor     = require("./models/Sensor");
const Polluant   = require("./models/Polluant");
require("./models/Zone");   // must be registered for SensorNode.zoneId populate

// ── Config ────────────────────────────────────────────────────
const BROKER      = process.env.MQTT_BROKER || "mqtt://localhost:1883";
const INTERVAL_MS     = parseInt(process.env.SIM_INTERVAL_MS)     || 30_000;      // 2 min — polluants réglementés
const INTERVAL_ENV_MS = parseInt(process.env.SIM_INTERVAL_ENV_MS) || 120_000;    // 1 h   — température & humidité
const MODE        = (process.argv[2] || "normal").toLowerCase();

// ── Emission profiles per pollutant ──────────────────────────
// Baselines calibrated against Décret 2018-928, Annexe 1 (valeurs générales) :
//   CO2  : 800 ppm   (suivi interne — pas de VLE réglementaire)
//   NOX  : 500 mg/Nm³ (Annexe 1, §4 — flux > 25 kg/h)
//   SO2  : 300 mg/Nm³ (Annexe 1, §3 — flux > 25 kg/h)
//   PM25 : 40 mg/m³   (Annexe 1, §1 — flux > 1 kg/h)
//   COV  : 110 mg/Nm³ (Annexe 1, §7 — flux > 2 kg/h)
//
// Baselines ≈ 80% VLE (zone "Four" à pleine charge) — zone normale sous seuil,
// avec variations sinusoïdales + bruit pour générer naturellement des warnings.
const PROFILES = {
  CO2:         { baseline: 650, amplitude: 120, noise: 40,  unit: "ppm",    model: "MH-Z19B"   },
  NOX:         { baseline: 400, amplitude: 80,  noise: 40,  unit: "mg/Nm³", model: "MQ-131"    },
  SO2:         { baseline: 240, amplitude: 50,  noise: 30,  unit: "mg/Nm³", model: "MQ-136"    },
  PM25:        { baseline: 32,  amplitude: 8,   noise: 4,   unit: "µg/m³",  model: "SDS011"    },
  PM10:        { baseline: 38,  amplitude: 10,  noise: 5,   unit: "µg/m³",  model: "SDS011"    },
  COV:         { baseline: 88,  amplitude: 15,  noise: 10,  unit: "mg/Nm³", model: "SGP30"     },
  TEMPERATURE: { baseline: 28,  amplitude: 4,   noise: 1.5, unit: "°C",     model: "DHT22"     },
  HUMIDITY:    { baseline: 55,  amplitude: 8,   noise: 3,   unit: "%RH",    model: "DHT22"     },
};

// Per-pollutant validity ceiling (10× the VLE — anything above is a sensor fault)
// Aligned with ReadingService.js validation logic.
const VALIDITY_MAX = {
  CO2:         8000,   // ppm
  NOX:         5000,   // mg/Nm³
  SO2:         3000,   // mg/Nm³
  PM25:        400,    // µg/m³
  PM10:        480,    // µg/m³
  COV:         1100,   // mg/Nm³
  TEMPERATURE: 80,     // °C  — au-delà = capteur défaillant
  HUMIDITY:    100,    // %RH
};

// Zone multipliers — hotter zones emit more
const ZONE_MULT = {
  "Zone-Four":      1.0,
  "Zone-Broyage":   0.65,
  "Zone-Stockage":  0.55,
  "Zone-Expedition":0.50,
};

// ── Regulatory limits — Décret 2018-928, Annexe 1 (valeurs générales) ───────
// Used in critical mode to guarantee threshold breaches.
// These are the authoritative VLEs for a generic industrial platform.
// Sector-specific overrides (e.g. Annexe 6 for cimenteries) must be
// configured via ThresholdConfig in MongoDB, not hardcoded here.
const REGULATORY_LIMITS = {
  CO2:  800,   // ppm     — seuil interne (pas de VLE réglementaire)
  NOX:  500,   // mg/Nm³  — Annexe 1, §4 (flux > 25 kg/h)
  SO2:  300,   // mg/Nm³  — Annexe 1, §3 (flux > 25 kg/h)
  PM25: 40,    // µg/m³   — seuil indicatif (capteur SDS011)
  PM10: 48,    // µg/m³   — seuil indicatif (capteur SDS011)
  COV:  110,   // mg/Nm³  — Annexe 1, §7 (flux > 2 kg/h)
};

// ── Per-zone, per-pollutant behavior ─────────────────────────
//
// Site Principal Gabès :
//   Zone-Four     → zone industrielle lourde  (fours de calcination — émissions élevées)
//   Zone-Broyage  → zone intermédiaire        (broyage & expédition)
//
// Site Annexe Gabès :
//   Zone-Stockage  → zone légère             (stockage matières — faibles émissions)
//   Zone-Expedition→ zone très basse          (expédition — quasi-conforme)
//
// level values:
//   "normal"   → 20–60 % of VLE
//   "low"      → 40–70 % of VLE
//   "near"     → 70–90 % of VLE  (approaching, no alert)
//   "warning"  → 80–99 % of VLE  (Warning alert)
//   "high"     → 100–130 % of VLE (High alert)
//   "critical" → 130–180 % of VLE (Critical alert)
const ZONE_BEHAVIOR = {
  "Zone-Four": {
    // Fours de calcination — charges lourdes, plusieurs polluants en dépassement
    CO2:  "high",      // 100–130% — dépasse la limite
    NOX:  "critical",  // 130–180% — alerte critique
    SO2:  "warning",   // 80–99%  — alerte warning
    PM25: "high",      // 100–130% — dépasse
    PM10: "warning",   // 80–99%  — warning
    COV:  "near",      // 70–90%  — approche
  },
  "Zone-Broyage": {
    // Broyage & Expédition — activité intermédiaire
    CO2:  "near",      // 70–90%  — approche
    NOX:  "warning",   // 80–99%  — warning
    SO2:  "near",      // 70–90%  — approche
    PM25: "high",      // 100–130% — poussières élevées (broyage)
    PM10: "high",      // 100–130% — poussières élevées
    COV:  "normal",    // 20–60%  — bas
  },
  "Zone-Stockage": {
    // Stockage Matières — faibles émissions
    CO2:  "low",       // 40–70%  — confortable
    NOX:  "normal",    // 20–60%  — conforme
    SO2:  "low",       // 40–70%  — confortable
    PM25: "near",      // 70–90%  — approche (poussières de stockage)
    PM10: "near",      // 70–90%  — approche
    COV:  "normal",    // 20–60%  — conforme
  },
  "Zone-Expedition": {
    // Expédition Annexe — très faibles émissions
    CO2:  "normal",    // 20–60%  — très bas
    NOX:  "low",       // 40–70%  — bas
    SO2:  "normal",    // 20–60%  — conforme
    PM25: "low",       // 40–70%  — bas
    PM10: "low",       // 40–70%  — bas
    COV:  "normal",    // 20–60%  — conforme
  },
};

// Fallback si zone inconnue
const DEFAULT_BEHAVIOR = {
  CO2: "near", NOX: "warning", SO2: "normal",
  PM25: "near", PM10: "normal", COV: "normal",
};

// Level → % of VLE range [min, max]
const LEVEL_RANGES = {
  normal:   [0.20, 0.60],
  low:      [0.40, 0.70],
  near:     [0.70, 0.90],
  warning:  [0.80, 0.99],
  high:     [1.00, 1.30],
  critical: [1.30, 1.80],
};

// Global MODE shifts all levels up/down one step
// node simulator.js             → use ZONE_BEHAVIOR as-is (mixed)
// node simulator.js normal      → shift all down 2 steps (all compliant)
// node simulator.js warning     → shift all up 1 step
// node simulator.js critical    → force all critical
// node simulator.js mixed       → use ZONE_BEHAVIOR as-is (default)
const LEVEL_ORDER = ["normal", "low", "near", "warning", "high", "critical"];

function shiftLevel(level, steps) {
  const idx = Math.max(0, Math.min(LEVEL_ORDER.length - 1,
    LEVEL_ORDER.indexOf(level) + steps));
  return LEVEL_ORDER[idx];
}

function getModeShift() {
  switch (MODE) {
    case "normal":   return -2;
    case "mixed":    return  0;
    case "warning":  return +1;
    case "critical": return +3;
    default:         return  0;
  }
}

function getValue(profile, zoneCode, pollutantCode) {
  // TEMPERATURE & HUMIDITY: always realistic ambient, never mode-shifted
  if (pollutantCode === "TEMPERATURE" || pollutantCode === "HUMIDITY") {
    const wave = Math.sin(Date.now() / (6 * 60 * 60 * 1000));
    const v = profile.baseline + profile.amplitude * wave
              + (Math.random() - 0.5) * 2 * profile.noise;
    return Math.max(0, Math.round(v * 10) / 10);
  }

  const limit = REGULATORY_LIMITS[pollutantCode];
  if (!limit) {
    return Math.max(0, Math.round((profile.baseline + (Math.random() - 0.5) * 2 * profile.noise) * 100) / 100);
  }

  // Resolve the target level for this zone + pollutant combination
  const zoneBehavior = ZONE_BEHAVIOR[zoneCode] ?? DEFAULT_BEHAVIOR;
  const baseLevel    = zoneBehavior[pollutantCode] ?? "normal";
  const shiftedLevel = shiftLevel(baseLevel, getModeShift());
  const [minPct, maxPct] = LEVEL_RANGES[shiftedLevel];

  const pct = minPct + Math.random() * (maxPct - minPct);
  const v   = limit * pct;
  return Math.max(0, Math.round(v * 100) / 100);
}

// ── Main ──────────────────────────────────────────────────────
async function main() {
  // Connect to MongoDB to read sensor nodes
  await mongoose.connect(process.env.MONGO_URI || "mongodb://localhost:27017/pollution_db");
  console.log("✓ MongoDB connected");

  // Load all active sensor nodes with their sensors
  const nodes = await SensorNode.find({ Status: "Active" })
    .populate("zoneId", "code nom")
    .lean();
  if (nodes.length === 0) {
    console.error("❌ No active SensorNodes found. Run: node init-fresh.js");
    process.exit(1);
  }

  // Build publish plan: [ { node, sensor, polluant, profile, zoneCode } ]
  const plan = [];
  for (const node of nodes) {
    // Support both new schema (zoneId populated) and legacy (zone string)
    const zoneCode = node.zoneId?.code || node.zoneId?.nom || node.zone || "Zone-Unknown";

    const sensors = await Sensor.find({ sensorNodeId: node._id, isActive: true })
      .populate("PolluantId", "name code unit")
      .lean();

    for (const sensor of sensors) {
      const code = sensor.PolluantId?.code || sensor.type;
      const profile = PROFILES[code];
      if (!profile) continue; // skip TEMPERATURE/HUMIDITY etc.
      plan.push({ node, sensor, polluant: sensor.PolluantId, profile, zoneCode });
    }
  }

  console.log(`✓ Loaded ${nodes.length} nodes, ${plan.length} sensor channels`);
  console.log(`✓ Mode: ${MODE.toUpperCase()} | Shift: ${getModeShift() >= 0 ? '+' : ''}${getModeShift()} | Interval: ${INTERVAL_MS / 1000}s`);
  const ICONS = { normal:"✅", low:"🟢", near:"🟡", warning:"🟠", high:"🔴", critical:"🚨" };
  const pollutants = Object.keys(REGULATORY_LIMITS);
  console.log(`\n${"Zone".padEnd(20)} ${pollutants.map(p => p.padEnd(9)).join(" ")}`);
  console.log("─".repeat(20 + pollutants.length * 10));
  Object.entries(ZONE_BEHAVIOR).forEach(([zone, behavior]) => {
    const cols = pollutants.map(p => {
      const shifted = shiftLevel(behavior[p] ?? "normal", getModeShift());
      return (ICONS[shifted] + " " + shifted).padEnd(11);
    });
    console.log(`${zone.padEnd(20)} ${cols.join(" ")}`);
  });
  console.log();

  // Connect to MQTT broker
  const client = mqtt.connect(BROKER, {
    clientId: "iot-simulator-" + Math.random().toString(16).slice(2, 8),
    keepalive: 60,
    reconnectPeriod: 3000,
  });

  client.on("connect", () => {
    console.log(`✅ Connected to MQTT broker: ${BROKER}`);
    console.log(`📡 Publishing to emissions/<zone>/<pollutant> every ${INTERVAL_MS / 1000}s\n`);

    // Publish immediately, then on interval
    publish();
    setInterval(publish, INTERVAL_MS);
  });

  client.on("error", (err) => {
    console.error("❌ MQTT error:", err.message);
  });

  client.on("reconnect", () => {
    console.log("🔄 Reconnecting to MQTT broker...");
  });

  let tick = 0;
  let lastEnvMs = 0; // track last env (TEMPERATURE/HUMIDITY) publish time

  function publish() {
    tick++;
    let offset = 0;
    const messages = []; // buffer for display

    // ── Pollutant readings from DB sensor plan ────────────────
    for (const { node, sensor, polluant, profile, zoneCode } of plan) {
      const pollutantCode = polluant?.code || sensor.type;
      const value = getValue(profile, zoneCode, pollutantCode);
      const topic = `emissions/${zoneCode}/${pollutantCode}`;

      // Give each reading a unique timestamp (1 ms apart) so the history
      // chart never receives two points with the exact same x value.
      const ts = new Date(Date.now() + offset).toISOString();
      offset++;

      const payloadObj = {
        sensorType: pollutantCode,
        model: sensor.model || profile.model,
        value,
        unit: profile.unit,
        zone: zoneCode,
        nodeId: node._id.toString(),
        sensorId: sensor._id.toString(),
        timestamp: ts,
        isValid: value >= 0 && value <= (VALIDITY_MAX[pollutantCode] ?? 2000),
      };
      const payload = JSON.stringify(payloadObj);

      client.publish(topic, payload, { qos: 1 });
      messages.push({ topic, pollutantCode, value, unit: profile.unit, zone: zoneCode });
    }

    // ── TEMPERATURE & HUMIDITY (one per zone, every INTERVAL_ENV_MS) ────
    const now = Date.now();
    const publishEnv = (now - lastEnvMs) >= INTERVAL_ENV_MS;
    if (publishEnv) lastEnvMs = now;

    const publishedZones = new Set();
    for (const { node, zoneCode } of plan) {
      if (publishedZones.has(zoneCode)) continue;
      publishedZones.add(zoneCode);

      if (!publishEnv) continue; // skip until INTERVAL_ENV_MS elapsed

      for (const envCode of ["TEMPERATURE", "HUMIDITY"]) {
        const profile = PROFILES[envCode];
        const value = getValue(profile, zoneCode, envCode);
        const ts = new Date(Date.now() + offset).toISOString();
        offset++;

        const payloadObj = {
          sensorType: envCode,
          model: profile.model,
          value,
          unit: profile.unit,
          zone: zoneCode,
          nodeId: node._id.toString(),
          timestamp: ts,
          isValid: value >= 0 && value <= VALIDITY_MAX[envCode],
        };
        const payload = JSON.stringify(payloadObj);

        client.publish(`emissions/${zoneCode}/${envCode}`, payload, { qos: 1 });
        messages.push({ topic: `emissions/${zoneCode}/${envCode}`, pollutantCode: envCode, value, unit: profile.unit, zone: zoneCode });
      }
    }

    // ── Console log — one line per published message ──────────
    const timeStr = new Date().toLocaleTimeString();
    console.log(`\n${"─".repeat(72)}`);
    console.log(`📤 [SIMULATOR] Tick #${tick} — ${timeStr} — ${messages.length} messages publiés (QoS 1)${publishEnv ? " + 🌡️ env" : " (env: prochain dans " + Math.round((INTERVAL_ENV_MS - (Date.now() - lastEnvMs)) / 1000) + "s)"}`);
    console.log(`${"─".repeat(72)}`);
    for (const m of messages) {
      const valStr = String(m.value).padStart(8);
      console.log(`   ✉  ${m.topic.padEnd(40)}  ${valStr} ${m.unit}`);
    }
    console.log(`${"─".repeat(72)}`);
  }
}

main().catch(e => {
  console.error("❌ Simulator failed:", e.message);
  process.exit(1);
});
