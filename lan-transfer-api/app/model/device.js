"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  return app.model.define("t_transfer_device", require("../schema/device")(app), {
    indexes: [{ fields: ["subnet_key", "last_seen_time"], name: "idx_device_subnet_seen" }],
  });
};
