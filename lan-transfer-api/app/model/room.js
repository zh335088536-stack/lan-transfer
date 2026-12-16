"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  return app.model.define("t_transfer_room", require("../schema/room")(app), {
    indexes: [
      { unique: true, fields: ["code"], name: "uk_room_code" },
      { fields: ["status", "expire_time"], name: "idx_room_status_expire" },
    ],
  });
};
