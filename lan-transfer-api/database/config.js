"use strict";

const { database } = require("../config/environment");

const dbConfig = database();

module.exports = {
  development: dbConfig,
  production: dbConfig,
};
