const functions = require("firebase-functions/v1");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const express = require("express");
const cors = require("cors");

const logger = functions.logger;

initializeApp();

const app = express();
const dev = express();

// Apply the express.json middleware. Receipts can be PDFs, which are much larger
// than the resized photos, so the default 100kb limit is raised.
app.use(express.json({ limit: "10mb" }));
dev.use(express.json());

// Apply the CORS middleware to both app and dev
app.use(cors({ origin: true }));
dev.use(cors({ origin: true }));

const db = getFirestore();

module.exports = { app, dev, functions, logger, db, Timestamp };
