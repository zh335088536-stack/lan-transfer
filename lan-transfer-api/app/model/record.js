"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  return app.model.define("t_transfer_record", require("../schema/record")(app), {
    indexes: [
      { fields: ["sender_device_id", "create_time"], name: "idx_record_sender_create" },
      { fields: ["receiver_device_id", "create_time"], name: "idx_record_receiver_create" },
      { fields: ["create_time"], name: "idx_record_create" },
    ],
  });
};
