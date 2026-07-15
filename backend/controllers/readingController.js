/**
 * CONTROLLER : READING
 * Gère toutes les opérations HTTP pour les mesures de capteurs
 * Logique métier (moteur d'alertes) déléguée à ReadingService
 */

const readingService = require("../services/ReadingService");
const Reading = require("../models/Reading");
const mongoose = require("mongoose");

// ── POST /api/readings/ingest ────────────────────────────
const ingestReading = async (req, res, next) => {
  try {
    const result = await readingService.ingestReading(req.body);
    res.status(201).json({
      success: true,
      message: "Mesure ingérée avec succès",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/readings/history ────────────────────────────
// Historique agrégé pour les graphiques.
// Regroupe les mesures en buckets temporels côté DB et retourne
// la moyenne par bucket — indépendamment du nombre de nœuds.
// Paramètres : polluantId, from, to, buckets (défaut 300)
const getHistory = async (req, res, next) => {
  try {
    const { polluantId, from, to, zoneId } = req.query;
    const targetBuckets = Math.min(parseInt(req.query.buckets) || 300, 500);

    if (!polluantId || !from || !to) {
      return res.status(400).json({
        error: "polluantId, from et to sont requis",
      });
    }

    const fromDate = new Date(from);
    const toDate = new Date(to);
    const rangeMs = toDate.getTime() - fromDate.getTime();

    if (rangeMs <= 0) {
      return res.status(400).json({ error: "from doit être antérieur à to" });
    }

    // Bucket size in ms — divide the range into targetBuckets slots
    const bucketMs = Math.ceil(rangeMs / targetBuckets);

    const match = {
      PolluantId: new mongoose.Types.ObjectId(polluantId),
      timestamp: { $gte: fromDate, $lte: toDate },
      isValid: true,
    };

    // Resolve zoneId → nodeIds if provided
    if (zoneId) {
      const SensorNode = require("../models/SensorNode");
      const nodeIds = await SensorNode.find({ zoneId }).select("_id").lean();
      if (nodeIds.length > 0) {
        match.nodeId = { $in: nodeIds.map((n) => n._id) };
      }
    }

    const pipeline = [
      { $match: match },
      {
        $addFields: {
          bucket: {
            $toDate: {
              $multiply: [
                { $floor: { $divide: [{ $toLong: "$timestamp" }, bucketMs] } },
                bucketMs,
              ],
            },
          },
        },
      },
      {
        $group: {
          _id: "$bucket",
          avg: { $avg: "$value" },
          min: { $min: "$value" },
          max: { $max: "$value" },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          timestamp: "$_id",
          avg: { $round: ["$avg", 2] },
          min: { $round: ["$min", 2] },
          max: { $round: ["$max", 2] },
          count: 1,
        },
      },
    ];

    const points = await Reading.aggregate(pipeline);

    res.json({
      success: true,
      count: points.length,
      bucketMs,
      data: points,
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/readings ────────────────────────────────────
const getAllReadings = async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.sensorId) filter.sensorId = req.query.sensorId;
    if (req.query.polluantId) filter.PolluantId = req.query.polluantId;
    if (req.query.PolluantId) filter.PolluantId = req.query.PolluantId;
    if (req.query.nodeId) filter.nodeId = req.query.nodeId;
    if (req.query.isValid !== undefined)
      filter.isValid = req.query.isValid === "true";

    // ── Issue #1 FIX: filter on `timestamp` (device time), not `createdAt` (insert time)
    // Using createdAt causes a time window mismatch vs the /history endpoint which filters on timestamp.
    if (req.query.from || req.query.to) {
      filter.timestamp = {};
      if (req.query.from) filter.timestamp.$gte = new Date(req.query.from);
      if (req.query.to) filter.timestamp.$lte = new Date(req.query.to);
    }

    if (req.query.zoneId) {
      const SensorNode = require("../models/SensorNode");
      const nodes = await SensorNode.find({ zoneId: req.query.zoneId })
        .select("_id")
        .lean();
      if (nodes.length > 0) {
        filter.nodeId = { $in: nodes.map((n) => n._id) };
      }
    }

    const limit = parseInt(req.query.limit) || 500;
    const readings = await readingService.getAllReadings(filter, limit);

    res.status(200).json({
      success: true,
      count: readings.length,
      data: readings,
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/readings/latest ────────────────────────────
// Returns the most recent reading PER POLLUTANT for the requested scope.
// This is the source for Overview cards — must match what History shows.
const getLatestReadings = async (req, res, next) => {
  try {
    const { zoneId, siteId, nodeId, polluantId, limit } = req.query;
    const SensorNode = require("../models/SensorNode");
    const mongoose = require("mongoose");

    // ── Build nodeId filter from zone/site ────────────────
    let nodeFilter = null;
    if (zoneId) {
      const nodes = await SensorNode.find({ zoneId }).select("_id").lean();
      nodeFilter = nodes.map((n) => n._id);
    } else if (siteId) {
      const Zone = require("../models/Zone");
      const zones = await Zone.find({ siteId }).select("_id").lean();
      const nodes = await SensorNode.find({ zoneId: { $in: zones.map((z) => z._id) } })
        .select("_id").lean();
      nodeFilter = nodes.map((n) => n._id);
    } else if (nodeId) {
      nodeFilter = [new mongoose.Types.ObjectId(nodeId)];
    }

    // ── Aggregate: last reading PER POLLUTANT in scope ────
    // Groups by PolluantId (not sensorId) so we get one value per pollutant
    // regardless of how many sensors/nodes measure it.
    const match = {};
    if (nodeFilter && nodeFilter.length > 0) {
      match.nodeId = { $in: nodeFilter };
    }
    if (polluantId) {
      match.PolluantId = new mongoose.Types.ObjectId(polluantId);
    }

    const pipeline = [
      { $match: match },
      { $sort: { timestamp: -1 } },
      {
        $group: {
          _id: "$PolluantId",
          latestDoc: { $first: "$$ROOT" },
        },
      },
      {
        $replaceRoot: { newRoot: "$latestDoc" },
      },
      {
        $lookup: {
          from: "polluants",
          localField: "PolluantId",
          foreignField: "_id",
          as: "PolluantId",
        },
      },
      {
        $addFields: {
          PolluantId: { $arrayElemAt: ["$PolluantId", 0] },
        },
      },
      {
        $lookup: {
          from: "sensors",
          localField: "sensorId",
          foreignField: "_id",
          as: "sensorId",
        },
      },
      {
        $addFields: {
          sensorId: { $arrayElemAt: ["$sensorId", 0] },
        },
      },
      { $limit: parseInt(limit) || 200 },
    ];

    const readings = await Reading.aggregate(pipeline);

    res.status(200).json({
      success: true,
      count: readings.length,
      data: readings,
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/readings/:id ────────────────────────────────
const getReadingById = async (req, res, next) => {
  try {
    const result = await readingService.getReadingById(req.params.id);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  ingestReading,
  getHistory,
  getAllReadings,
  getLatestReadings,
  getReadingById,
};
