"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { router, controller } = app;

  router.post("/relay/:session_id/:file_index/upload", controller.relay.upload);
  router.get("/relay/:session_id/:file_index/download", controller.relay.download);
};
