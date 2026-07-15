// ============================================================
// SERVICE MQTT — BACKEND
// S'abonne au broker et traite les messages des capteurs
//
// Flux :
// Simulateur → MQTT Broker → mqttService → MongoDB
//                                        → Moteur alertes
//
// Topics écoutés : emissions/# (tous les polluants, toutes zones)
// ============================================================

require("dotenv").config();
const mqtt = require("mqtt");
const readingService = require("./ReadingService");
const Sensor = require("../models/Sensor");
const Polluant = require("../models/Polluant");

// ── Broker MQTT ───────────────────────────────────────────────
const MQTT_BROKER = process.env.MQTT_BROKER || "mqtt://localhost:1883";

// DEBUG_MQTT=true → detailed per-message logs ; false → summary only (default: true)
const DEBUG_MQTT = process.env.DEBUG_MQTT !== "false";
const mlog = DEBUG_MQTT ? console.log.bind(console) : () => {};

// ── Codes environnementaux — pas de polluants réglementés ────
// Ces types sont traités séparément : broadcast WebSocket direct,
// pas de stockage MongoDB ni de moteur d'alertes.
const ENV_TYPES = new Set(["TEMPERATURE", "HUMIDITY"]);

// Dernières valeurs connues par zone — { [zone]: { temperature, humidity } }
const latestEnvByZone = {};

/**
 * Broadcast la valeur environnementale à tous les clients WebSocket connectés.
 * Utilise le type "env_update" pour que le frontend le distingue des KPI.
 */
const broadcastEnvUpdate = (zone, type, value, unit) => {
  try {
    const { broadcastToAll } = require("./websocketService");
    if (typeof broadcastToAll === "function") {
      broadcastToAll("env_update", { zone, type, value, unit, timestamp: new Date().toISOString() });
    }
  } catch {
    // websocketService pas encore prêt — silencieux
  }
};

const extractZoneFromTopic = (topic) => {
  const match = topic.match(/^emissions\/([^/]+)\//i);
  return match ? match[1] : null;
};

const resolveSensorForMessage = async (data, topic) => {
  // If the simulator sends sensorId directly, use it (fastest path)
  if (data.sensorId) {
    const sensor = await Sensor.findById(data.sensorId).lean();
    if (sensor) return sensor;
  }

  // Fallback: resolve by type + model, optionally scoped to a zone via nodeId
  if (data.nodeId) {
    const sensor = await Sensor.findOne({
      type: data.sensorType,
      model: data.model,
      sensorNodeId: data.nodeId,
    }).lean();
    if (sensor) return sensor;
  }

  // Last resort: match by type + model across all nodes
  return await Sensor.findOne({
    type: data.sensorType,
    model: data.model,
  }).lean();
};

// ── Traitement d'un message MQTT reçu ────────────────────────
// Délègue toute la logique métier à ReadingService
// Cela inclut validation, création de Reading, et déclenchement des alertes
const processMessage = async (topic, payload) => {
  try {
    const data = JSON.parse(payload.toString());

    // ── Log réception — toujours visible ─────────────────────
    const timeStr = new Date().toLocaleTimeString();
    console.log(`📥 [MQTT BACKEND] ${timeStr} | Topic: ${topic.padEnd(40)} | ${String(data.value).padStart(8)} ${(data.unit || "").padEnd(6)} | zone: ${data.zone || "?"}`);

    // ── Court-circuit : données environnementales ─────────────────────
    // TEMPERATURE et HUMIDITY ne sont pas des polluants réglementés.
    // Ils n'ont pas de Sensor/Polluant en DB → on les diffuse directement
    // via WebSocket sans passer par ReadingService.
    if (ENV_TYPES.has(data.sensorType?.toUpperCase())) {
      const zone = data.zone || topic.split("/")[1] || "unknown";
      const type = data.sensorType.toUpperCase();

      if (!latestEnvByZone[zone]) latestEnvByZone[zone] = {};
      latestEnvByZone[zone][type === "TEMPERATURE" ? "temperature" : "humidity"] = data.value;

      broadcastEnvUpdate(zone, type, data.value, data.unit);
      mlog(`   🌡️  Env broadcast — ${zone} ${type}: ${data.value} ${data.unit}`);
      return;
    }

    // ── MAPPER : MQTT Message → ReadingService Format ──────────────────
    const sensor = await resolveSensorForMessage(data, topic);

    if (!sensor) {
      console.warn(`   ⚠️  Capteur non trouvé en DB: ${data.sensorType} (${data.model})`);
      return;
    }

    let resolvedPolluant = await Polluant.findOne({ code: data.sensorType }).lean();
    if (!resolvedPolluant) {
      resolvedPolluant = await Polluant.findOne({ name: data.sensorType }).lean();
    }
    if (!resolvedPolluant) {
      console.warn(`   ⚠️  Polluant non trouvé (code ou name): ${data.sensorType}`);
      return;
    }

    const readingPayload = {
      sensorId:   sensor._id.toString(),
      polluantId: resolvedPolluant._id.toString(),
      nodeId:     sensor.sensorNodeId?.toString() || null,
      value:      data.value,
      unit:       data.unit,
      rawValue:   data.rawValue || data.value,
      isValid:    data.isValid !== false,
      timestamp:  data.timestamp || new Date(),
    };

    await readingService.ingestReading(readingPayload);

    mlog(`   ✅  Stocké en MongoDB — ${data.sensorType}: ${data.value} ${data.unit}`);
  } catch (err) {
    console.error(`❌ [MQTT BACKEND] Erreur traitement message (${topic}):`, err.message);
  }
};

// ── Démarrer le service MQTT ──────────────────────────────────
const startMQTTService = () => {
  const client = mqtt.connect(MQTT_BROKER, {
    clientId: "pollution-backend-" + Math.random().toString(16).slice(2, 8),
    keepalive: 60,
    reconnectPeriod: 2000,
  });

  // Connexion réussie
  client.on("connect", () => {
    console.log(`✅ [MQTT Service] Connecté au broker: ${MQTT_BROKER}`);

    // S'abonner à TOUS les topics emissions
    // emissions/# = emissions/Zone-A/CO2, emissions/Zone-B/NOX, etc.
    client.subscribe("emissions/#", { qos: 1 }, (err) => {
      if (err) {
        console.error("❌ [MQTT] Erreur subscription:", err.message);
        return;
      }
      console.log("📡 [MQTT Service] Abonné au topic: emissions/#");
    });
  });

  // Message reçu
  client.on("message", async (topic, payload) => {
    await processMessage(topic, payload);
  });

  // Erreurs
  client.on("error", (err) => {
    console.error("❌ [MQTT Service] Erreur:", err.message);
  });

  client.on("reconnect", () => {
    console.log("🔄 [MQTT Service] Reconnexion...");
  });

  return client;
};

module.exports = { startMQTTService, getLatestEnvByZone: () => latestEnvByZone };

