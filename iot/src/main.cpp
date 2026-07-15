/**
 * @file main.cpp
 * @brief Point d'entrée firmware — station de surveillance de pollution (ESP32).
 *
 * Rôle du programme :
 *   1. Initialiser les capteurs (sensorsBegin).
 *   2. Se connecter au WiFi puis au broker MQTT (Mosquitto).
 *   3. Publier périodiquement des mesures JSON en QoS 1 sur topics
 *      emissions/<zone>/<type>.
 *
 * Bibliothèque MQTT : AsyncMqttClient (marvinroger/AsyncMqttClient)
 *   Remplace PubSubClient dont la publication est limitée au QoS 0.
 *   AsyncMqttClient supporte QoS 0 / 1 / 2 et gère les PUBACK nativement.
 *
 * Flux aligné sur le backend Node.js :
 *   ESP32 → MQTT QoS 1 → Mosquitto → mqttService.js → ReadingService → MongoDB
 *
 * Capteurs actifs :
 *   - MH-Z19B  : CO₂ NDIR (UART Serial2)
 *   - MQ-136   : SO₂ MOS (ADC GPIO33 via pont diviseur)
 *   - MQ-131   : NOx MOS (ADC GPIO34 via pont diviseur)
 *   - SGP30    : COV / TVOC (I²C)
 *   - SDS011   : PM2.5 / PM10 laser (UART Serial1)
 *   - DHT22    : Température / Humidité (1-wire GPIO4)
 *
 * Alimentation :
 *   Bloc 5V/3A → fusible 1A → diode 1N4007 → MB102 + LM2596 → 3,3V / 5V bus
 */

#include <Arduino.h>
#include <WiFi.h>
#include <AsyncMqttClient.h>
#include <ArduinoJson.h>

#include "config.h"
#include "sensors.h"

// ── Client MQTT asynchrone ────────────────────────────────────────────────────
static AsyncMqttClient mqttClient;
static bool            mqttConnected = false;

// Timers reconnexion (non bloquants)
static TimerHandle_t wifiReconnectTimer  = nullptr;
static TimerHandle_t mqttReconnectTimer  = nullptr;

// Horodatage de la dernière publication par famille de capteurs (non bloquant).
static unsigned long lastCo2Ms = 0;
static unsigned long lastPmMs  = 0;
static unsigned long lastGasMs = 0;
static unsigned long lastEnvMs = 0;

// ─────────────────────────────────────────────────────────────────────────────
// Utilitaires
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Déduit le niveau d'alerte indicatif à partir des seuils locaux.
 * @return "normal" | "warning" | "high" | "critical"
 */
static const char *levelFromValue(float value, const ThresholdBand &t) {
  if (value >= t.criticalMin) return "critical";
  if (value >= t.highMin)     return "high";
  if (value >= t.warningMin)  return "warning";
  return "normal";
}

/**
 * Horodatage ISO 8601 UTC pour le champ "timestamp" du backend.
 * Nécessite configTime() + synchronisation NTP dans setup().
 */
static String isoTimestamp() {
  struct tm timeinfo;
  if (!getLocalTime(&timeinfo)) return "";
  char buf[32];
  strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &timeinfo);
  return String(buf);
}

// ─────────────────────────────────────────────────────────────────────────────
// Connexions WiFi + MQTT (callbacks asynchrones)
// ─────────────────────────────────────────────────────────────────────────────

static void connectMqtt() {
  Serial.printf("[MQTT] Connexion %s:%d...\n", MQTT_BROKER, MQTT_PORT);
  mqttClient.connect();
}

static void connectWiFi() {
  Serial.printf("[WiFi] Connexion à %s...\n", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

// Callback WiFi — événements réseau
static void onWifiEvent(WiFiEvent_t event) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      Serial.printf("[WiFi] Connecté — IP: %s\n", WiFi.localIP().toString().c_str());
      connectMqtt();
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      Serial.println("[WiFi] Déconnecté — reconnexion dans 5 s");
      mqttConnected = false;
      xTimerStart(wifiReconnectTimer, 0);
      break;
    default:
      break;
  }
}

// Callback MQTT — connexion établie
static void onMqttConnect(bool sessionPresent) {
  mqttConnected = true;
  Serial.printf("[MQTT] Connecté (session présente: %s)\n",
                sessionPresent ? "oui" : "non");
}

// Callback MQTT — déconnexion
static void onMqttDisconnect(AsyncMqttClientDisconnectReason reason) {
  mqttConnected = false;
  Serial.println("[MQTT] Déconnecté — reconnexion dans 3 s");
  if (WiFi.isConnected()) {
    xTimerStart(mqttReconnectTimer, 0);
  }
}

// Callback MQTT — PUBACK reçu (confirmation QoS 1)
static void onMqttPublish(uint16_t packetId) {
  Serial.printf("[MQTT] PUBACK reçu — packetId: %u\n", packetId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Publication MQTT — QoS 1
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Publie une mesure en QoS 1 sur le topic MQTT attendu par le projet.
 *
 * Topic   : emissions/<NODE_ZONE>/<sensorType>
 * Exemple : emissions/Zone-A/SO2
 * QoS     : 1 — livraison garantie au moins une fois, PUBACK attendu du broker.
 *
 * @param sensorType Code polluant (SO2, NOX, CO2, PM25, …) — doit exister en BDD.
 * @param model      Référence hardware (MQ-136, MQ-131, MH-Z19B, …).
 * @param unit       Unité physique (ppm, µg/m³, mg/Nm³, °C, %RH).
 * @param value      Valeur traitée.
 * @param rawValue   Valeur brute (tension ADC en V pour MQ, ppb pour SGP30).
 * @param level      Niveau indicatif calculé localement.
 * @param isValid    false si capteur en défaut.
 */
static void publishReading(const char *sensorType, const char *model,
                           const char *unit, float value, float rawValue,
                           const char *level, bool isValid) {
  if (!mqttConnected) {
    Serial.printf("[MQTT] Non connecté — mesure %s ignorée\n", sensorType);
    return;
  }

  const String topic = String("emissions/") + NODE_ZONE + "/" + sensorType;

  JsonDocument doc;
  doc["sensorType"] = sensorType;
  doc["model"]      = model;
  doc["zone"]       = NODE_ZONE;
  doc["nodeName"]   = NODE_NAME;
  doc["value"]      = value;
  doc["rawValue"]   = rawValue;
  doc["unit"]       = unit;
  doc["level"]      = level;
  doc["timestamp"]  = isoTimestamp();
  doc["isValid"]    = isValid;
  doc["rssi"]       = WiFi.RSSI();
  doc["battery"]    = nullptr;  // Station sur secteur

  char payload[384];
  serializeJson(doc, payload, sizeof(payload));

  // publish() retourne le packetId (≠ 0 si mise en file QoS 1)
  uint16_t packetId = mqttClient.publish(
    topic.c_str(),
    1,       // QoS 1 — broker doit acquitter avec PUBACK
    false,   // retain = false
    payload
  );

  if (packetId > 0) {
    Serial.printf("[MQTT QoS1] %s → %.3f %s [%s] pid=%u\n",
                  sensorType, value, unit, level, packetId);
  } else {
    Serial.printf("[MQTT] Échec mise en file %s\n", sensorType);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Fonctions de publication par famille de capteurs
// ─────────────────────────────────────────────────────────────────────────────

static void publishCo2() {
  int ppm = 0;
  if (!readCo2(ppm)) return;
  const ThresholdBand t = {640.0f, 800.0f, 960.0f};
  publishReading("CO2", "MH-Z19B", "ppm",
                 static_cast<float>(ppm), static_cast<float>(ppm),
                 levelFromValue(static_cast<float>(ppm), t), true);
}

static void publishParticulates() {
  const PmReading pm = readParticulates();
  if (!pm.valid) return;
  const ThresholdBand tPm25 = {12.0f, 25.0f, 50.0f};
  publishReading("PM25", "SDS011", "µg/m³", pm.pm25, pm.pm25,
                 levelFromValue(pm.pm25, tPm25), true);
  const ThresholdBand tPm10 = {36.0f, 75.0f, 150.0f};
  publishReading("PM10", "SDS011", "µg/m³", pm.pm10, pm.pm10,
                 levelFromValue(pm.pm10, tPm10), true);
}

static void publishEnvironment() {
  const EnvReading env = readEnvironment();
  if (!env.valid) return;
  const ThresholdBand tTemp = {28.0f, 35.0f, 42.0f};
  const ThresholdBand tHum  = {48.0f, 60.0f, 72.0f};
  publishReading("TEMPERATURE", "DHT22", "°C",
                 env.temperature, env.temperature,
                 levelFromValue(env.temperature, tTemp), true);
  publishReading("HUMIDITY", "DHT22", "%RH",
                 env.humidity, env.humidity,
                 levelFromValue(env.humidity, tHum), true);
}

static void publishGases() {
  const GasReading so2 = readSo2();
  if (so2.valid) {
    const ThresholdBand tSo2 = {240.0f, 300.0f, 360.0f};
    publishReading("SO2", "MQ-136", "mg/Nm³",
                   so2.value, so2.rawValue,
                   levelFromValue(so2.value, tSo2), true);
  }
  const GasReading nox = readNox();
  if (nox.valid) {
    const ThresholdBand tNox = {400.0f, 500.0f, 600.0f};
    publishReading("NOX", "MQ-131", "mg/Nm³",
                   nox.value, nox.rawValue,
                   levelFromValue(nox.value, tNox), true);
  }
  const GasReading cov = readCov();
  if (cov.valid) {
    const ThresholdBand tCov = {88.0f, 110.0f, 132.0f};
    publishReading("COV", "SGP30", "mg/Nm³",
                   cov.value, cov.rawValue,
                   levelFromValue(cov.value, tCov), true);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Setup & Loop
// ─────────────────────────────────────────────────────────────────────────────

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println();
  Serial.println("=== Station surveillance pollution — ESP32 ===");
  Serial.printf("Nœud: %s | Zone: %s\n", NODE_NAME, NODE_ZONE);

  // Synchronisation horloge NTP pour timestamps MQTT ISO 8601 UTC.
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");

  // Timers FreeRTOS non bloquants pour reconnexion WiFi et MQTT
  wifiReconnectTimer = xTimerCreate(
    "wifiReconnect", pdMS_TO_TICKS(5000), pdFALSE, nullptr,
    [](TimerHandle_t) { connectWiFi(); }
  );
  mqttReconnectTimer = xTimerCreate(
    "mqttReconnect", pdMS_TO_TICKS(3000), pdFALSE, nullptr,
    [](TimerHandle_t) { connectMqtt(); }
  );

  // Configuration AsyncMqttClient
  mqttClient.onConnect(onMqttConnect);
  mqttClient.onDisconnect(onMqttDisconnect);
  mqttClient.onPublish(onMqttPublish);   // Confirmation PUBACK QoS 1
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  mqttClient.setClientId(MQTT_CLIENT_ID);
  mqttClient.setKeepAlive(60);

  // Événements WiFi
  WiFi.onEvent(onWifiEvent);
  WiFi.mode(WIFI_STA);

  sensorsBegin();
  connectWiFi();  // Lance la connexion ; MQTT démarrera dans le callback onWifiEvent
}

void loop() {
  const unsigned long now = millis();

  // Planification non bloquante : chaque famille de capteurs à son propre rythme.
  if (now - lastCo2Ms >= INTERVAL_CO2_MS) {
    lastCo2Ms = now;
    publishCo2();
  }
  if (now - lastPmMs >= INTERVAL_PM_MS) {
    lastPmMs = now;
    publishParticulates();
  }
  if (now - lastGasMs >= INTERVAL_GAS_MS) {
    lastGasMs = now;
    publishGases();
  }
  if (now - lastEnvMs >= INTERVAL_ENV_MS) {
    lastEnvMs = now;
    publishEnvironment();
  }

  delay(50);  // Laisse du temps au watchdog et au stack WiFi/MQTT async
}
