# Documentation IoT pour generation de rapport IA

## Objectif

Ce document sert de base de connaissance pour un autre modele IA charge de rediger un rapport de projet sur la station IoT de surveillance de pollution.

Source de verite : le firmware ESP32 dans `src/main.cpp`, `src/sensors.cpp` et les fichiers d'interface `include/config.h`, `include/pins.h`, `include/sensors.h`.

Regle d'utilisation pour le modele de redaction :
- n'inventer ni capteur, ni bus, ni topic, ni champ JSON absent du code;
- distinguer ce qui est observe dans le firmware et ce qui reste une hypothese d'integration;
- citer les limitations techniques quand elles existent;
- conserver le vocabulaire du projet quand il est explicite dans le code.

## Vue d'ensemble du systeme

Le projet IoT est une station ESP32 qui mesure plusieurs indicateurs de qualite de l'air et du contexte environnemental, puis publie les donnees via MQTT vers le backend Node.js.

Chaine fonctionnelle principale :

ESP32 -> capteurs -> acquisition locale -> JSON -> MQTT -> backend Node.js -> stockage MongoDB -> alertes / IA

Le firmware est concu pour fonctionner de maniere non bloquante : chaque famille de capteurs est relue selon un intervalle propre, et les resultats sont envoyes sur le broker MQTT sous forme de messages JSON.

## Objectifs techniques du firmware

- Initialiser les interfaces capteurs au demarrage.
- Se connecter au WiFi en mode station.
- Se connecter au broker MQTT Mosquitto.
- Publier les mesures sur des topics du type `emissions/<zone>/<sensorType>`.
- Fournir des niveaux indicatifs `normal`, `warning`, `high`, `critical` calcules localement pour le debug et l'affichage.
- Garder la compatibilite de format avec le simulateur de donnees du projet.

## Architecture logicielle

### Fichiers principaux

- `src/main.cpp` : orchestration generale, WiFi, MQTT, temporisation, construction JSON.
- `src/sensors.cpp` : acquisition bas niveau des capteurs, conversion des valeurs et validation.
- `include/config.h` : configuration logique du noud, WiFi, MQTT, intervalles et seuils.
- `include/pins.h` : affectation GPIO et details de cablage.
- `include/sensors.h` : structures de retour et prototypes.

### Separation des responsabilites

- `sensors.cpp` lit les capteurs et renvoie des structures typpees avec un indicateur `valid`.
- `main.cpp` transforme ces lectures en messages MQTT et gere le cycle d'envoi.
- Le backend reste responsable de la validation metier finale, du stockage et des alertes officielles.

## Materiel embarque

### Carte de calcul

- ESP32 DevKit V1.

### Capteurs et roles

- MH-Z19B : CO2 en ppm, liaison UART.
- SDS011 : PM2.5 et PM10 en ug/m3, liaison UART.
- SGP30 : COV / TVOC via I2C, utilise si `USE_SGP30_FOR_COV = 1`.
- DHT22 : temperature et humidite relative.
- MQ-7 : CO, entree ADC avec cycle de chauffe specifique.
- MQ-136 : SO2, entree ADC.
- MQ-131 : NOx / ozone, entree ADC.
- MQ-135 : COV de secours si `USE_SGP30_FOR_COV = 0`.

### Alimentation et contraintes hardware

- Alimentation principale annoncee : bloc 5 V / 3 A.
- Protection mentionnee : fusible 1 A et diode 1N4007.
- Conversion d'alimentation : MB102 + LM2596 pour distribuer le 5 V et le 3,3 V.
- Les capteurs 5 V sont relies a l'ESP32 via un cablage adapte, avec conversion de niveau recommandee pour les signaux UART si necessaire.
- Les entrees ADC de l'ESP32 restent limitees a 3,3 V.

## Affectation des broches

### I2C

- SDA : GPIO 21
- SCL : GPIO 22
- Utilisation principale : SGP30

### DHT22

- GPIO 4

### UART MH-Z19B

- RX ESP32 : GPIO 16
- TX ESP32 : GPIO 17
- Vitesse : 9600 bauds

### UART SDS011

- RX ESP32 : GPIO 18
- TX ESP32 : GPIO 19
- Vitesse : 9600 bauds
- Mode d'acquisition : query mode

### ADC MQ

- MQ-7 CO : GPIO 32
- MQ-136 SO2 : GPIO 33
- MQ-131 NOx : GPIO 34
- MQ-135 COV : GPIO 35

### Chauffage MQ

- MQ-7 heater : GPIO 25
- MQ-136 heater : GPIO 26
- MQ-131 heater : GPIO 27

## Configuration logique

### Identification du noud

- `NODE_NAME` : `Station-Sfax-01`
- `NODE_ZONE` : `Zone-A`

Ces valeurs servent a construire les topics MQTT et a identifier la station dans le backend.

### WiFi et MQTT

- SSID et mot de passe WiFi definis dans `secrets.h` si le fichier existe.
- Broker MQTT par defaut : `192.168.1.100`
- Port MQTT : `1883`
- Client ID : `pollution-esp32-01`

### Choix du capteur COV

- `USE_SGP30_FOR_COV = 1` : COV mesure via SGP30 sur I2C.
- `USE_SGP30_FOR_COV = 0` : COV mesure via MQ-135 sur ADC.

## Frequences de publication

Les intervalles sont en millisecondes et la boucle principale les verifie avec `millis()`.

- CO2 : 10000 ms
- PM2.5 / PM10 : 15000 ms
- Gaz MQ / COV : 30000 ms
- Temperature / humidite : 10000 ms

Ces rythmes sont presents pour rester coherents avec le simulateur du projet et eviter des lectures trop rapides pour les capteurs lents.

## Format des messages MQTT

### Topic

Le topic suit la structure :

`emissions/<NODE_ZONE>/<sensorType>`

Exemples :
- `emissions/Zone-A/CO2`
- `emissions/Zone-A/PM25`
- `emissions/Zone-A/TEMPERATURE`

### Structure JSON

Chaque message publie contient les champs suivants :

- `sensorType` : type de mesure publiee.
- `model` : reference materielle du capteur.
- `zone` : zone logique de la station.
- `nodeName` : nom du noud.
- `value` : valeur traitee principale.
- `rawValue` : valeur brute ou intermediaire.
- `unit` : unite physique.
- `level` : `normal`, `warning`, `high` ou `critical`.
- `timestamp` : horodatage ISO 8601 UTC.
- `isValid` : booleen de validite de la lecture.
- `rssi` : puissance du signal WiFi.
- `battery` : `null` car la station est alimentee sur secteur.

### Exemple conceptuel de message

```json
{
  "sensorType": "CO2",
  "model": "MH-Z19B",
  "zone": "Zone-A",
  "nodeName": "Station-Sfax-01",
  "value": 650,
  "rawValue": 650,
  "unit": "ppm",
  "level": "warning",
  "timestamp": "2026-06-03T12:00:00Z",
  "isValid": true,
  "rssi": -58,
  "battery": null
}
```

## Mappage des capteurs et des mesures

### CO2

- Capteur : MH-Z19B
- Unite : ppm
- Fonction de lecture : `readCo2()`
- Publication : `CO2`
- Niveau : calcule a partir de seuils locaux

### Particules fines

- Capteur : SDS011
- Unite : ug/m3
- Fonction de lecture : `readParticulates()`
- Publication : `PM25` et `PM10`
- Un seul cycle de lecture produit deux messages MQTT

### Environnement local

- Capteur : DHT22
- Unite temperature : degC
- Unite humidite : %RH
- Fonction de lecture : `readEnvironment()`
- Publication : `TEMPERATURE` et `HUMIDITY`

### Gaz MQ

- CO : MQ-7
- SO2 : MQ-136
- NOx / ozone : MQ-131
- COV : MQ-135 ou SGP30 selon configuration

## Logique de calcul locale

### Calcul des niveaux

Le firmware calcule un niveau indicatif a partir de seuils fixes definis dans `config.h`.

Ordre de severite :
- `normal`
- `warning`
- `high`
- `critical`

Ces seuils sont utilises pour enrichir le JSON et faciliter le debug. Le backend conserve la responsabilite de l'evaluation metier et des alertes officielles.

### Conversion des capteurs MQ

Les capteurs MQ utilisent une approche basee sur :
- mesure ADC moyennee sur plusieurs echantillons;
- calcul de Rs a partir de la tension;
- conversion Rs / R0 vers concentration via une approximation log-lineaire.

Limite importante : les valeurs des MQ sont fortement dependantes de l'etalonnage, du temps de chauffe et des conditions de site. Elles doivent etre presentes dans le rapport comme des mesures approximatives ou semi-quantitatives, sauf calibration de laboratoire documentee.

### MQ-7

- Le MQ-7 utilise un cycle de chauffe specifique.
- La lecture CO n'est consideree fiable que pendant la phase basse temperature.
- Sans GPIO de chauffage, le capteur est considere chauffe en permanence et le comportement est simplifie.

### SGP30

- Le SGP30 fournit du TVOC en ppb.
- Le firmware applique une conversion approximative vers mg/Nm3 pour uniformiser la sortie avec le backend.
- Cette conversion ne doit pas etre presentee comme une mesure reglementaire.

## Validation et robustesse

### Validite des lectures

Chaque structure de retour contient un flag `valid`.

Une lecture peut etre marque invalide si :
- un capteur ne repond pas;
- une valeur ADC est physiquement incoherente;
- la trame UART n'est pas exploitable;
- le DHT22 renvoie NaN;
- le MQ-7 n'est pas dans la bonne phase de chauffe.

### Reconnexion reseau

Le firmware tente de reconnecter :
- le WiFi si la connexion tombe;
- le broker MQTT si la session est perdue.

### Tolerance d'execution

La boucle principale reste non bloquante et laisse du temps au watchdog et au stack WiFi via un court delai final.

## Integration backend

Le backend Node.js attend des messages MQTT compatibles avec le simulateur et avec le service d'ingestion.

Points importants pour le rapport :
- le format JSON doit permettre la resolution du capteur par `sensorType` et `model`;
- les topics sont structures pour isoler les zones;
- l'architecture prend en charge l'ingestion, la persistence MongoDB et les alertes;
- la couche IA s'appuie sur les readings deja normalises par le backend.

## Limites techniques a mentionner dans le rapport

- Les capteurs MQ exigent un etalonnage terrain et une longue periode de chauffe.
- Les valeurs des MQ ne doivent pas etre presentées comme des mesures certifiees sans validation supplementaire.
- Le MQTT configure dans le firmware est non TLS en environnement de developpement.
- Le timestamp depend d'une synchronisation NTP reussie.
- Le systeme suppose une alimentation stable et un cablage adapte des modules 5 V et 3,3 V.
- Les mesures COV peuvent venir de deux technologies differentes selon la configuration.

## Points forts du systeme

- Architecture modulaire.
- Acquisition multi-capteurs heterogene.
- Publication normalisee par MQTT.
- Compatibilite avec un backend temps reel.
- Separation claire entre acquisition, transport et traitement.
- Donnees exploitables pour tableaux de bord et modeles IA.

## Structure de rapport suggeree pour un autre modele IA

Le rapport final peut suivre cette logique :

1. Contexte du projet et problemes de pollution surveilles.
2. Architecture globale IoT -> MQTT -> backend -> IA.
3. Description materielle de la station ESP32.
4. Details des capteurs et justifications de choix.
5. Protocole de communication et schema des donnees.
6. Strategie de calcul local, seuils et niveaux d'alerte.
7. Contraintes d'alimentation, cablage et fiabilite.
8. Limites, calibrations et perspectives d'amelioration.
9. Integration avec la chaine logicielle du projet.

## Resume court pour generation automatique

Station ESP32 de surveillance de pollution avec capteurs MH-Z19B, SDS011, DHT22, MQ-7, MQ-136, MQ-131 et SGP30 ou MQ-135. Le firmware publie des messages JSON via MQTT sur des topics `emissions/<zone>/<sensorType>`. Chaque message contient la valeur, l'unite, la zone, le modele du capteur, un niveau indicatif et un horodatage UTC. Le backend Node.js consomme ces messages pour stockage MongoDB, alertes et traitement IA. Les capteurs MQ necessitent etalonnage et chauffe; leurs valeurs doivent etre presentees comme approximatives si aucune calibration terrain n'est documentee.
